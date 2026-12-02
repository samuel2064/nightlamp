const http = require('http');

const WS = 'D:/paperclip-data/instances/default/workspaces/db225962-9ac2-4851-ac9b-0b88b50c7ae0/nightlamp';

let server1, server2;

function makeReq(port) {
  return (method, path, body, headers) => {
    return new Promise((resolve, reject) => {
      const opts = {
        hostname: '127.0.0.1',
        port,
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
  };
}

async function main() {
  process.env.PG_CONNECTION_STRING =
    process.env.PG_TEST_CONNECTION_STRING || 'postgres://testuser@127.0.0.1:5433/nightlamp_test';
  process.env.STORAGE_MODE = 'postgresql';
  process.env.NODE_ENV = 'development';
  process.env.NIGHTLAMP_DEV_AUTH_SECRET = 'test-secret-do-not-use-in-production';
  process.env.NIGHTLAMP_DEV_AUTH_ENABLED = 'true';

  const { createPgStore } = require(WS + '/dist/db/index.js');
  const { startApiServer } = require(WS + '/dist/api/server.js');
  const db = { exec: () => ({}), run: () => {} };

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

  // ── Create store and first server ──
  const store1 = await createPgStore();
  await store1.pool.query("DELETE FROM pg_check_results WHERE check_id LIKE 'restart-%'");
  await store1.pool.query("DELETE FROM pg_failure_events WHERE check_id LIKE 'restart-%'");
  await store1.pool.query("DELETE FROM pg_checks WHERE id LIKE 'restart-%'");
  await store1.pool.query("DELETE FROM pg_memberships WHERE id LIKE 'restart-%'");
  await store1.pool.query("DELETE FROM pg_users WHERE id LIKE 'restart-%'");

  await store1.createUser('r-u1', 'clerk_r_u1', 'r1@x.dev', 'Restart User 1');
  await store1.addMembership('r-m1', 'r-u1', 'restart-tenant-t1', 'owner');

  server1 = startApiServer(db, { port: 0, pgStore: store1 });
  await new Promise(resolve => server1.once('listening', resolve));
  const port1 = server1.address().port;
  const r1 = makeReq(port1);

  // ── Get auth token ──
  const loginResp = await r1('POST', '/api/auth/dev-login', JSON.stringify({ userId: 'r-u1', tenantId: 'restart-tenant-t1' }));
  const token = JSON.parse(loginResp.body).token;
  const auth = { authorization: `Bearer ${token}` };

  // ── Create data on server 1 ──
  const monId = 'restart-mon-1';
  const createResp = await r1('POST', '/api/monitors', JSON.stringify({
    id: monId, source: 'http', name: 'Restart Monitor',
    config: { url: 'http://127.0.0.1:1/down' }, enabled: true
  }), auth);
  check('Server 1: monitor created', createResp.status === 200);

  const incidentResp = await r1('POST', '/api/incidents', JSON.stringify({
    id: 'restart-incident-1', checkId: monId, failureType: 'broken_webhook',
    severity: 'critical', title: 'Restart test incident', description: 'Testing persistence'
  }), auth);
  check('Server 1: incident created', incidentResp.status === 200);

  const ackResp = await r1('POST', '/api/incidents/acknowledge', JSON.stringify({ id: 'restart-incident-1' }), auth);
  check('Server 1: incident acknowledged', ackResp.status === 200);

  // ── Stop server 1 ──
  await new Promise(resolve => server1.close(resolve));
  console.log('Server 1 stopped');

  // ── Start server 2 (simulated restart) ──
  const store2 = await createPgStore();
  server2 = startApiServer(db, { port: 0, pgStore: store2 });
  await new Promise(resolve => server2.once('listening', resolve));
  const port2 = server2.address().port;
  const r2 = makeReq(port2);
  console.log('Server 2 (restart) on 127.0.0.1:' + port2);

  // ── Re-authenticate on server 2 ──
  const loginResp2 = await r2('POST', '/api/auth/dev-login', JSON.stringify({ userId: 'r-u1', tenantId: 'restart-tenant-t1' }));
  const token2 = JSON.parse(loginResp2.body).token;
  const auth2 = { authorization: `Bearer ${token2}` };
  check('Server 2: dev-login works', loginResp2.status === 200);

  // ── Verify persistence ──
  const healthResp = await r2('GET', '/api/health', undefined, auth2);
  check('Server 2: health endpoint works', healthResp.status === 200, `(got ${healthResp.status})`);
  if (healthResp.status === 200) {
    const hb = JSON.parse(healthResp.body);
    check('Server 2: reports postgresql storage', hb.storage === 'postgresql');
    check('Server 2: tenant identity preserved', hb.tenant === 'restart-tenant-t1');
  }

  // Verify monitor persists
  const monitorsResp = await r2('GET', '/api/monitors', undefined, auth2);
  check('Server 2: monitors list works', monitorsResp.status === 200, `(got ${monitorsResp.status})`);
  if (monitorsResp.status === 200) {
    const mb = JSON.parse(monitorsResp.body);
    check('Server 2: monitor persists after restart', mb.monitors.some(m => m.id === monId), 'monitor not found');
  }

  // Verify incident persists
  const incidentsResp = await r2('GET', '/api/incidents', undefined, auth2);
  check('Server 2: incidents list works', incidentsResp.status === 200, `(got ${incidentsResp.status})`);
  if (incidentsResp.status === 200) {
    const ib = JSON.parse(incidentsResp.body);
    check('Server 2: incident persists after restart', ib.incidents.some(i => i.id === 'restart-incident-1'), 'incident not found');
  }

  // ── Verify acknowledgment state persisted ──
  const ackResp2 = await r2('POST', '/api/incidents/acknowledge', JSON.stringify({ id: 'restart-incident-1' }), auth2);
  check('Server 2: re-acknowledge returns 200 (idempotent)', ackResp2.status === 200, `(got ${ackResp2.status})`);

  // ── Stop server 2 ──
  await new Promise(resolve => server2.close(resolve));
  await store1.pool.end();
  await store2.pool.end();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
