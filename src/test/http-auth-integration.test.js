const http = require('http');

const WS = 'D:/paperclip-data/instances/default/workspaces/db225962-9ac2-4851-ac9b-0b88b50c7ae0/nightlamp';
let server;

function req(method, path, body, headers) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const opts = {
      hostname: '127.0.0.1',
      port: addr.port,
      path,
      method,
      headers: Object.assign(
        body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {},
        headers || {}
      ),
    };
    const r = http.request(opts, res => {
      let data = '';
      res.on('data', c => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

async function main() {
  // Development mode: dev-login is available with explicit secret
  process.env.PG_CONNECTION_STRING =
    process.env.PG_TEST_CONNECTION_STRING || 'postgres://testuser@127.0.0.1:5433/nightlamp_test';
  process.env.STORAGE_MODE = 'postgresql';
  process.env.NODE_ENV = 'development';
  process.env.NIGHTLAMP_DEV_AUTH_SECRET = 'test-secret-do-not-use-in-production';
  process.env.NIGHTLAMP_DEV_AUTH_ENABLED = 'true';

  const { createPgStore } = require(WS + '/dist/db/index.js');
  const { startApiServer } = require(WS + '/dist/api/server.js');
  const db = { exec: () => ({}), run: () => {} };
  const store = await createPgStore();

  // Clean fixtures
  await store.pool.query("DELETE FROM pg_check_results WHERE check_id LIKE 'e2e-%'");
  await store.pool.query("DELETE FROM pg_failure_events WHERE check_id LIKE 'e2e-%'");
  await store.pool.query("DELETE FROM pg_checks WHERE id LIKE 'e2e-%'");
  await store.pool.query("DELETE FROM pg_memberships WHERE id LIKE 'e2e-%'");
  await store.pool.query("DELETE FROM pg_users WHERE id LIKE 'e2e-%'");

  await store.createUser('e2e-u1', 'clerk_e2e_u1', 'e2e1@x.dev', 'E2E User 1');
  await store.createUser('e2e-u2', 'clerk_e2e_u2', 'e2e2@x.dev', 'E2E User 2');
  await store.addMembership('e2e-m1', 'e2e-u1', 'e2e-tenant-t1', 'owner');
  await store.addMembership('e2e-m2', 'e2e-u2', 'e2e-tenant-t2', 'owner');

  server = startApiServer(db, { port: 0, pgStore: store });

  await new Promise(resolve => server.once('listening', resolve));
  const addr = server.address();
  console.log(`Server listening on 127.0.0.1:${addr.port}`);

  let passed = 0;
  let failed = 0;

  function check(name, cond, detail = '') {
    if (cond) {
      console.log(`  PASS: ${name}`);
      passed++;
    } else {
      console.log(`  FAIL: ${name} ${detail}`);
      failed++;
    }
  }

  // ── Get dev-login tokens ──
  async function devLogin(userId, tenantId) {
    const r = await req('POST', '/api/auth/dev-login', JSON.stringify({ userId, tenantId }));
    if (r.status !== 200) throw new Error(`dev-login returned ${r.status}: ${r.body}`);
    return JSON.parse(r.body).token;
  }

  const tokenT1 = await devLogin('e2e-u1', 'e2e-tenant-t1');
  const tokenT2 = await devLogin('e2e-u2', 'e2e-tenant-t2');
  const authT1 = { authorization: `Bearer ${tokenT1}` };
  const authT2 = { authorization: `Bearer ${tokenT2}` };

  check('dev-login issues HMAC token for tenant-t1', !!tokenT1 && tokenT1.includes('.'));
  check('dev-login issues HMAC token for tenant-t2', !!tokenT2 && tokenT2.includes('.'));

  // ── Multiple-tenant selection: each tenant gets own token ──
  {
    const r1 = await req('GET', '/api/health', undefined, authT1);
    const b1 = JSON.parse(r1.body);
    check('tenant-t1 health returns own tenant', b1.tenant === 'e2e-tenant-t1', `(got ${b1.tenant})`);

    const r2 = await req('GET', '/api/health', undefined, authT2);
    const b2 = JSON.parse(r2.body);
    check('tenant-t2 health returns own tenant', b2.tenant === 'e2e-tenant-t2', `(got ${b2.tenant})`);
  }

  // ── Authenticated monitor creation ──
  const monId = 'e2e-mon-1';
  {
    const r = await req(
      'POST',
      '/api/monitors',
      JSON.stringify({
        id: monId,
        source: 'http',
        name: 'E2E HTTP Monitor',
        config: { url: 'http://127.0.0.1:1/missing' },
        enabled: true,
      }),
      authT1
    );
    check('POST /api/monitors creates monitor (200)', r.status === 200, `(got ${r.status}: ${r.body})`);
    if (r.status === 200) {
      const b = JSON.parse(r.body);
      check('created monitor has tenant-t1 tenant_id', b.monitor.tenant_id === 'e2e-tenant-t1');
      check('created monitor has correct id', b.monitor.id === monId);
    }
  }

  // ── Unauthorized writes (no token) ──
  {
    const r = await req('POST', '/api/monitors', JSON.stringify({
      id: 'e2e-mon-noauth',
      source: 'http',
      name: 'No Auth Monitor',
      config: { url: 'http://127.0.0.1:1/missing' },
    }));
    check('POST /api/monitors without token returns 401', r.status === 401, `(got ${r.status})`);
  }

  // ── Cross-tenant monitor read denied ──
  {
    const r = await req('GET', `/api/monitors/${monId}`, undefined, authT2);
    check('cross-tenant GET /api/monitors/{id} returns 404', r.status === 404, `(got ${r.status})`);
  }

  // ── List monitors: tenant-t1 sees own, tenant-t2 does not ──
  {
    const r1 = await req('GET', '/api/monitors', undefined, authT1);
    check('tenant-t1 GET /api/monitors returns 200', r1.status === 200, `(got ${r1.status})`);
    if (r1.status === 200) {
      const b1 = JSON.parse(r1.body);
      check('tenant-t1 sees own monitor', b1.monitors.some(m => m.id === monId), 'monitor not in t1 list');
    }

    const r2 = await req('GET', '/api/monitors', undefined, authT2);
    check('tenant-t2 GET /api/monitors returns 200', r2.status === 200, `(got ${r2.status})`);
    if (r2.status === 200) {
      const b2 = JSON.parse(r2.body);
      check('tenant-t2 does NOT see tenant-t1 monitor', !b2.monitors.some(m => m.id === monId), 'cross-tenant leak');
    }
  }

  // ── Monitor execution through the application ──
  // Use a local HTTP server for UP and DOWN responses
  const testServer = http.createServer((req, res) => {
    if (req.url === '/up') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
    } else if (req.url === '/down') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Internal Server Error');
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    }
  });
  await new Promise(resolve => testServer.listen(0, '127.0.0.1', resolve));
  const testPort = testServer.address().port;

  // Update monitor to point to local test server /up
  {
    const r = await req(
      'POST',
      '/api/monitors',
      JSON.stringify({
        id: 'e2e-mon-up',
        source: 'http',
        name: 'E2E UP Monitor',
        config: { url: `http://127.0.0.1:${testPort}/up` },
        enabled: true,
      }),
      authT1
    );
    check('created UP monitor', r.status === 200, `(got ${r.status})`);
  }

  {
    const r = await req(
      'POST',
      '/api/monitors',
      JSON.stringify({
        id: 'e2e-mon-down',
        source: 'http',
        name: 'E2E DOWN Monitor',
        config: { url: `http://127.0.0.1:${testPort}/down` },
        enabled: true,
      }),
      authT1
    );
    check('created DOWN monitor', r.status === 200, `(got ${r.status})`);
  }

  // Run UP monitor
  {
    const r = await req('POST', `/api/monitors/e2e-mon-up/run`, undefined, authT1);
    check('POST /api/monitors/{id}/run UP returns 200', r.status === 200, `(got ${r.status}: ${r.body})`);
    if (r.status === 200) {
      const b = JSON.parse(r.body);
      check('run returns checkResult with status up', b.checkResult.status === 'up', `(got ${b.checkResult.status})`);
      check('run checkResult tenant_id is t1', b.checkResult.tenant_id === 'e2e-tenant-t1');
    }
  }

  // Run DOWN monitor (creates failure event/incident)
  {
    const r = await req('POST', `/api/monitors/e2e-mon-down/run`, undefined, authT1);
    check('POST /api/monitors/{id}/run DOWN returns 200', r.status === 200, `(got ${r.status}: ${r.body})`);
    if (r.status === 200) {
      const b = JSON.parse(r.body);
      check('run returns checkResult with status down', b.checkResult.status === 'down', `(got ${b.checkResult.status})`);
      check('failure events created', b.failureEvents.length > 0, `(got ${b.failureEvents.length})`);
    }
  }

  // Cross-tenant monitor execution denied
  {
    const r = await req('POST', `/api/monitors/e2e-mon-up/run`, undefined, authT2);
    check('cross-tenant monitor run returns 404', r.status === 404, `(got ${r.status})`);
  }

  // ── Check-result retrieval ──
  {
    const r = await req('GET', '/api/check-results', undefined, authT1);
    check('GET /api/check-results returns 200', r.status === 200, `(got ${r.status})`);
    if (r.status === 200) {
      const b = JSON.parse(r.body);
      const hasUp = b.results.some(r => r.check_id === 'e2e-mon-up' && r.status === 'up');
      const hasDown = b.results.some(r => r.check_id === 'e2e-mon-down' && r.status === 'down');
      check('UP check result present', hasUp);
      check('DOWN check result present', hasDown);
    }

    const r2 = await req('GET', '/api/check-results', undefined, authT2);
    if (r2.status === 200) {
      const b2 = JSON.parse(r2.body);
      check('tenant-t2 does NOT see tenant-t1 results', !b2.results.some(r => r.check_id.startsWith('e2e-mon')), 'cross-tenant leak');
    }
  }

  // ── Incident creation and acknowledgment ──
  const incidentId = 'e2e-incident-1';
  {
    const r = await req(
      'POST',
      '/api/incidents',
      JSON.stringify({
        id: incidentId,
        checkId: 'e2e-mon-down',
        failureType: 'broken_webhook',
        severity: 'critical',
        title: 'E2E test incident',
        description: 'End-to-end test failure',
      }),
      authT1
    );
    check('POST /api/incidents creates incident (200)', r.status === 200, `(got ${r.status}: ${r.body})`);
  }

  // Unauthorized incident creation (no token)
  {
    const r = await req('POST', '/api/incidents', JSON.stringify({
      id: 'e2e-incident-noauth',
      checkId: 'e2e-mon-down',
      failureType: 'broken_webhook',
      severity: 'critical',
      title: 'No Auth Incident',
    }));
    check('POST /api/incidents without token returns 401', r.status === 401, `(got ${r.status})`);
  }

  // Cross-tenant incident read denied
  {
    const r = await req('GET', '/api/incidents', undefined, authT2);
    check('tenant-t2 GET /api/incidents returns 200', r.status === 200, `(got ${r.status})`);
    if (r.status === 200) {
      const b = JSON.parse(r.body);
      check('tenant-t2 does NOT see tenant-t1 incidents', !b.incidents.some(i => i.id === incidentId), 'cross-tenant leak');
    }
  }

  // Incident acknowledgment
  {
    const r = await req('POST', '/api/incidents/acknowledge', JSON.stringify({ id: incidentId }), authT1);
    check('POST /api/incidents/acknowledge returns 200', r.status === 200, `(got ${r.status}: ${r.body})`);
    if (r.status === 200) {
      const b = JSON.parse(r.body);
      check('acknowledge returns success', b.success === true);
    }
  }

  // Cross-tenant incident acknowledgment denied
  {
    const r = await req('POST', '/api/incidents/acknowledge', JSON.stringify({ id: incidentId }), authT2);
    check('cross-tenant acknowledge returns 404', r.status === 404, `(got ${r.status})`);
  }

  testServer.close();
  await store.pool.end();
  server.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
