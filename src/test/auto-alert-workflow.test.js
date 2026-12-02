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
  await store.pool.query("DELETE FROM pg_alert_deliveries WHERE failure_event_id LIKE 'auto-%'");
  await store.pool.query("DELETE FROM pg_check_results WHERE check_id LIKE 'auto-%'");
  await store.pool.query("DELETE FROM pg_failure_events WHERE check_id LIKE 'auto-%'");
  await store.pool.query("DELETE FROM pg_alert_rules WHERE id LIKE 'auto-%'");
  await store.pool.query("DELETE FROM pg_alert_channels WHERE id LIKE 'auto-%'");
  await store.pool.query("DELETE FROM pg_checks WHERE id LIKE 'auto-%'");
  await store.pool.query("DELETE FROM pg_memberships WHERE id LIKE 'auto-%'");
  await store.pool.query("DELETE FROM pg_users WHERE id LIKE 'auto-%'");

  await store.createUser('auto-u1', 'clerk_auto_u1', 'auto1@x.dev', 'Auto User 1');
  await store.createUser('auto-u2', 'clerk_auto_u2', 'auto2@x.dev', 'Auto User 2');
  await store.addMembership('auto-m1', 'auto-u1', 'auto-tenant-t1', 'owner');
  await store.addMembership('auto-m2', 'auto-u2', 'auto-tenant-t2', 'owner');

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

  async function devLogin(userId, tenantId) {
    const r = await req('POST', '/api/auth/dev-login', JSON.stringify({ userId, tenantId }));
    if (r.status !== 200) throw new Error(`dev-login returned ${r.status}: ${r.body}`);
    return JSON.parse(r.body).token;
  }

  const tokenT1 = await devLogin('auto-u1', 'auto-tenant-t1');
  const tokenT2 = await devLogin('auto-u2', 'auto-tenant-t2');
  const authT1 = { authorization: `Bearer ${tokenT1}` };
  const authT2 = { authorization: `Bearer ${tokenT2}` };

  // ── Step 1: Create a local test receiver ──
  let receivedNotifications = [];
  const receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      try { receivedNotifications.push(JSON.parse(body)); } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ received: true }));
    });
  });
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  const receiverPort = receiver.address().port;
  const receiverUrl = `http://127.0.0.1:${receiverPort}/notify`;
  check('Step 1: Local test receiver listening', receiverPort > 0);

  // ── Step 2: Create alert channel (tenant-t1) ──
  const channelRes = await req(
    'POST',
    '/api/alerting/channels',
    JSON.stringify({
      name: 'Auto Test Webhook',
      type: 'in-app-websocket',
      config: { url: receiverUrl, reconnect: false },
    }),
    authT1
  );
  check('Step 2: Alert channel created (200)', channelRes.status === 200, `(got ${channelRes.status})`);
  let channelId = null;
  if (channelRes.status === 200) {
    channelId = JSON.parse(channelRes.body).id;
    check('Step 2: Channel has ID', !!channelId);
  }

  // ── Step 3: Tenant-t2 cannot see tenant-t1's channel ──
  const chanListT2 = await req('GET', '/api/alerting/channels', undefined, authT2);
  check('Step 3: Tenant-t2 channel list returns 200', chanListT2.status === 200, `(got ${chanListT2.status})`);
  if (chanListT2.status === 200) {
    const chansT2 = JSON.parse(chanListT2.body).channels;
    check('Step 3: Tenant-t2 does NOT see tenant-t1 channel', !chansT2.some(c => c.id === channelId), 'cross-tenant leak');
  }

  // ── Step 4: Create alert rule (tenant-t1) ──
  const ruleRes = await req(
    'POST',
    '/api/alerting/rules',
    JSON.stringify({
      name: 'Critical Failure Rule',
      channelId,
      failureTypes: ['broken_webhook'],
      minSeverity: 'critical',
    }),
    authT1
  );
  check('Step 4: Alert rule created (200)', ruleRes.status === 200, `(got ${ruleRes.status})`);
  let ruleId = null;
  if (ruleRes.status === 200) {
    ruleId = JSON.parse(ruleRes.body).id;
    check('Step 4: Rule has ID', !!ruleId);
  }

  // ── Step 5: Tenant-t2 cannot see tenant-t1's rules ──
  const rulesListT2 = await req('GET', '/api/alerting/rules', undefined, authT2);
  check('Step 5: Tenant-t2 rules list returns 200', rulesListT2.status === 200, `(got ${rulesListT2.status})`);
  if (rulesListT2.status === 200) {
    const rulesT2 = JSON.parse(rulesListT2.body).rules;
    check('Step 5: Tenant-t2 does NOT see tenant-t1 rules', !rulesT2.some(r => r.id === ruleId), 'cross-tenant leak');
  }

  // ── Step 6: Create monitor that will fail ──
  const testServer = http.createServer((req, res) => {
    if (req.url === '/down') { res.writeHead(500); res.end('error'); }
    else { res.writeHead(404); res.end('not found'); }
  });
  await new Promise(resolve => testServer.listen(0, '127.0.0.1', resolve));
  const testPort = testServer.address().port;

  const monRes = await req(
    'POST',
    '/api/monitors',
    JSON.stringify({
      id: 'auto-mon-1',
      source: 'http',
      name: 'Auto Alert Monitor',
      config: { url: `http://127.0.0.1:${testPort}/down` },
      enabled: true,
    }),
    authT1
  );
  check('Step 6: Monitor created (200)', monRes.status === 200, `(got ${monRes.status})`);

  let runBody = null;

  // ── Step 7: Run monitor → triggers automatic alert evaluation ──
  const runRes = await req('POST', '/api/monitors/auto-mon-1/run', undefined, authT1);
  check('Step 7: Monitor run returns 200', runRes.status === 200, `(got ${runRes.status})`);
  if (runRes.status === 200) {
    runBody = JSON.parse(runRes.body);
    check('Step 7: Check result status is down', runBody.checkResult.status === 'down');
    check('Step 7: Failure events created', runBody.failureEvents.length > 0, `(got ${runBody.failureEvents.length})`);
    check('Step 7: Alert deliveries attempted', runBody.alertDeliveries.length > 0, `(got ${runBody.alertDeliveries.length})`);
  }

  // ── Step 8: Verify notification delivered to local receiver ──
  await new Promise(resolve => setTimeout(resolve, 500));
  check('Step 8: Receiver got notification', receivedNotifications.length > 0, `got ${receivedNotifications.length}`);
  if (receivedNotifications.length > 0) {
    const n = receivedNotifications[0];
    check('Step 8: Notification has correct severity', n.data.severity === 'critical');
    check('Step 8: Notification linked to check', n.data.checkId === 'auto-mon-1');
    check('Step 8: Notification linked to event', !!n.data.eventId);
  }
  const logRes = await req('GET', '/api/alerting/log', undefined, authT1);
  check('Step 9: Alert log returns 200', logRes.status === 200, `(got ${logRes.status})`);
  if (logRes.status === 200) {
    const logs = JSON.parse(logRes.body).logs;
    check('Step 9: Delivery log has entries', logs.length > 0, `got ${logs.length}`);
    if (logs.length > 0) {
      const sentLog = logs.find(l => l.status === 'sent');
      check('Step 9: At least one delivery marked sent', !!sentLog);
      check('Step 9: Log entry has correct channel type', logs.some(l => l.channel_type === 'in-app-websocket'));
    }
  }

  // ── Step 10: Tenant-t2 cannot see tenant-t1's delivery log ──
  const logResT2 = await req('GET', '/api/alerting/log', undefined, authT2);
  check('Step 10: Tenant-t2 log returns 200', logResT2.status === 200, `(got ${logResT2.status})`);
  if (logResT2.status === 200) {
    const logsT2 = JSON.parse(logResT2.body).logs;
    check('Step 10: Tenant-t2 has no deliveries from t1', logsT2.length === 0, `got ${logsT2.length}`);
  }

  // ── Step 11: Acknowledge the incident ──
  const failureEventId = runBody && runBody.failureEvents && runBody.failureEvents[0] ? runBody.failureEvents[0].id : null;
  if (failureEventId) {
    const ackRes = await req('POST', '/api/incidents/acknowledge', JSON.stringify({ id: failureEventId }), authT1);
    check('Step 11: Incident acknowledged (200)', ackRes.status === 200, `(got ${ackRes.status})`);

    // Verify persisted acknowledgment
    const ev = await store.getFailureEvent('auto-tenant-t1', failureEventId);
    check('Step 11: Acknowledgment persisted in PG', ev && (ev.acknowledged === true || ev.acknowledged === 1));
  }

  testServer.close();
  receiver.close();
  await store.pool.end();
  server.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
