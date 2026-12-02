const http = require('http');

const WS = 'D:/paperclip-data/instances/default/workspaces/db225962-9ac2-4851-ac9b-0b88b50c7ae0/nightlamp';
let server, testServer, receiverServer;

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
  process.env.PG_CONNECTION_STRING =
    process.env.PG_TEST_CONNECTION_STRING || 'postgres://testuser@127.0.0.1:5433/nightlamp_test';
  process.env.STORAGE_MODE = 'postgresql';
  process.env.NODE_ENV = 'development';
  process.env.NIGHTLAMP_DEV_AUTH_SECRET = 'test-secret-do-not-use-in-production';
  process.env.NIGHTLAMP_DEV_AUTH_ENABLED = 'true';

  const { createPgStore } = require(WS + '/dist/db/index.js');
  const { startApiServer } = require(WS + '/dist/api/server.js');
  const { runHttpMonitorCheck } = require(WS + '/dist/engine/pg-http-check.js');
  const { sendNotification } = require(WS + '/dist/alerting/channels.js');
  const db = { exec: () => ({}), run: () => {} };
  const store = await createPgStore();

  // Clean fixtures
  await store.pool.query("DELETE FROM pg_check_results WHERE check_id LIKE 'alert-%'");
  await store.pool.query("DELETE FROM pg_failure_events WHERE check_id LIKE 'alert-%'");
  await store.pool.query("DELETE FROM pg_checks WHERE id LIKE 'alert-%'");
  await store.pool.query("DELETE FROM pg_memberships WHERE id LIKE 'alert-%'");
  await store.pool.query("DELETE FROM pg_users WHERE id LIKE 'alert-%'");

  await store.createUser('alert-u1', 'clerk_alert_u1', 'alert1@x.dev', 'Alert User 1');
  await store.addMembership('alert-m1', 'alert-u1', 'alert-tenant-t1', 'owner');

  server = startApiServer(db, { port: 0, pgStore: store });
  await new Promise(resolve => server.once('listening', resolve));
  const addr = server.address();
  console.log(`Nightlamp API on 127.0.0.1:${addr.port}`);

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

  async function devLogin(userId, tenantId) {
    const r = await req('POST', '/api/auth/dev-login', JSON.stringify({ userId, tenantId }));
    if (r.status !== 200) throw new Error(`dev-login returned ${r.status}: ${r.body}`);
    return JSON.parse(r.body).token;
  }

  const token = await devLogin('alert-u1', 'alert-tenant-t1');
  const auth = { authorization: `Bearer ${token}` };

  // ── Step 1: Start local test server that returns 500 ──
  testServer = http.createServer((req, res) => {
    if (req.url === '/down') { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('Internal Server Error'); }
    else { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not Found'); }
  });
  await new Promise(resolve => testServer.listen(0, '127.0.0.1', resolve));
  const testPort = testServer.address().port;

  // ── Step 2: Create test monitor ──
  const monId = 'alert-mon-1';
  const r1 = await req(
    'POST',
    '/api/monitors',
    JSON.stringify({ id: monId, source: 'http', name: 'Alert Test Monitor', config: { url: `http://127.0.0.1:${testPort}/down` }, enabled: true }),
    auth
  );
  check('Step 1: Monitor created via HTTP', r1.status === 200, `(got ${r1.status})`);

  // ── Step 3: Configure local test receiver (in-app-websocket) ──
  let receivedNotification = null;
  receiverServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      try { receivedNotification = JSON.parse(body); } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ received: true }));
    });
  });
  await new Promise(resolve => receiverServer.listen(0, '127.0.0.1', resolve));
  const receiverPort = receiverServer.address().port;
  const receiverUrl = `http://127.0.0.1:${receiverPort}/notify`;

  check('Step 2: Local test receiver listening', receiverPort > 0);

  // ── Step 4: Trigger controlled failure ──
  const result = await runHttpMonitorCheck(store, 'alert-tenant-t1', monId);
  check('Step 3: Monitor execution returns checkResult', !!result.checkResult);
  check('Step 3: Check result status is down', result.checkResult.status === 'down', `(got ${result.checkResult.status})`);
  check('Step 3: Failure events created', result.failureEvents.length > 0, `(got ${result.failureEvents.length})`);

  const failureEvent = result.failureEvents[0];
  check('Step 3: Failure event has tenant_id', failureEvent.tenant_id === 'alert-tenant-t1');
  check('Step 3: Failure event linked to check', failureEvent.check_id === monId);
  check('Step 3: Failure event not acknowledged', failureEvent.acknowledged === false || failureEvent.acknowledged === 0);

  // ── Step 4: Deliver notification to local test receiver ──
  // Use in-app-websocket channel type (POSTs to local URL, no real customer notifications)
  try {
    await sendNotification('in-app-websocket', {
      url: receiverUrl,
      reconnect: false,
    }, {
      title: 'Alert Test: Monitor Down',
      description: `Monitor ${monId} returned HTTP 500`,
      failureType: 'broken_webhook',
      severity: 'critical',
      detectedAt: new Date().toISOString(),
      checkId: monId,
      eventId: failureEvent.id,
    });
    check('Step 4: Notification delivered to local receiver', true);
  } catch (e) {
    check('Step 4: Notification delivered to local receiver', false, `(error: ${e.message})`);
  }

  // ── Step 5: Verify received notification ──
  await new Promise(resolve => setTimeout(resolve, 500)); // allow async delivery
  check('Step 5: Local receiver got notification', !!receivedNotification);
  if (receivedNotification) {
    check('Step 5: Notification has correct title', receivedNotification.data.title === 'Alert Test: Monitor Down');
    check('Step 5: Notification has correct severity', receivedNotification.data.severity === 'critical');
    check('Step 5: Notification linked to check', receivedNotification.data.checkId === monId);
    check('Step 5: Notification linked to event', receivedNotification.data.eventId === failureEvent.id);
  }

  // ── Step 6: Acknowledge incident ──
  const r6 = await req('POST', '/api/incidents/acknowledge', JSON.stringify({ id: failureEvent.id }), auth);
  check('Step 6: Incident acknowledged via HTTP', r6.status === 200, `(got ${r6.status})`);

  // ── Step 7: Verify persisted acknowledgment state ──
  const ev = await store.getFailureEvent('alert-tenant-t1', failureEvent.id);
  check('Step 7: Failure event persists after acknowledgment', !!ev);
  if (ev) {
    check('Step 7: Failure event acknowledged in PG', ev.acknowledged === true || ev.acknowledged === 1, `(got ${ev.acknowledged})`);
  }

  receiverServer.close();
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
