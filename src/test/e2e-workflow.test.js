const http = require('http');

const WS = 'D:/paperclip-data/instances/default/workspaces/db225962-9ac2-4851-ac9b-0b88b50c7ae0/nightlamp';

async function main() {
  process.env.PG_CONNECTION_STRING =
    process.env.PG_TEST_CONNECTION_STRING || 'postgres://testuser@127.0.0.1:5433/nightlamp_test';
  process.env.STORAGE_MODE = 'postgresql';

  const { createPgStore } = require(WS + '/dist/db/index.js');
  const { runHttpMonitorCheck } = require(WS + '/dist/engine/pg-http-check.js');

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

  // ── Start a local HTTP test server for monitor execution ──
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
  const upUrl = `http://127.0.0.1:${testPort}/up`;
  const downUrl = `http://127.0.0.1:${testPort}/down`;
  const missingUrl = `http://127.0.0.1:${testPort}/missing`;

  // ── Monitor creation ──
  const monId = 'e2e-mon-up';
  const mon = await store.createCheck(monId, 'e2e-tenant-t1', 'http', 'E2E UP Monitor', { url: upUrl }, true);
  check('createCheck returns monitor', !!mon && mon.id === monId, `(got ${JSON.stringify(mon)})`);
  check('monitor tenant_id correct', mon.tenant_id === 'e2e-tenant-t1');

  const monId2 = 'e2e-mon-down';
  await store.createCheck(monId2, 'e2e-tenant-t1', 'http', 'E2E DOWN Monitor', { url: downUrl }, true);

  const monIdT2 = 'e2e-mon-t2';
  await store.createCheck(monIdT2, 'e2e-tenant-t2', 'http', 'Tenant 2 Monitor', { url: upUrl }, true);

  // ── Monitor execution (UP) ──
  {
    const result = await runHttpMonitorCheck(store, 'e2e-tenant-t1', monId);
    check('runHttpMonitorCheck UP returns checkResult', !!result.checkResult);
    check('checkResult status is up', result.checkResult.status === 'up', `(got ${result.checkResult.status})`);
    check('checkResult tenant_id correct', result.checkResult.tenant_id === 'e2e-tenant-t1');
    check('failureEvents empty for UP monitor', result.failureEvents.length === 0, `(got ${result.failureEvents.length})`);
  }

  // ── Monitor execution (DOWN) ──
  {
    const result = await runHttpMonitorCheck(store, 'e2e-tenant-t1', monId2);
    check('runHttpMonitorCheck DOWN returns checkResult', !!result.checkResult);
    check('checkResult status is down', result.checkResult.status === 'down', `(got ${result.checkResult.status})`);
    check('failure events created for DOWN monitor', result.failureEvents.length > 0, `(got ${result.failureEvents.length})`);
    if (result.failureEvents.length > 0) {
      const ev = result.failureEvents[0];
      check('failure event has correct tenant_id', ev.tenant_id === 'e2e-tenant-t1');
      check('failure event linked to check', ev.check_id === monId2);
    }
  }

  // ── Cross-tenant monitor execution denied ──
  {
    let threw = false;
    try {
      await runHttpMonitorCheck(store, 'e2e-tenant-t2', monId);
    } catch (e) {
      threw = true;
    }
    check('cross-tenant monitor execution denied', threw);
  }

  // ── Check results persisted ──
  {
    const results = await store.listCheckResults('e2e-tenant-t1', 50, 0);
    const upResult = results.find(r => r.check_id === monId && r.status === 'up');
    const downResult = results.find(r => r.check_id === monId2 && r.status === 'down');
    check('UP check result persisted', !!upResult);
    check('DOWN check result persisted', !!downResult);
  }

  // ── Failure events / incidents persisted ──
  {
    const events = await store.listFailureEvents('e2e-tenant-t1', 50, 0);
    const downEv = events.find(e => e.check_id === monId2);
    check('failure event persisted for DOWN monitor', !!downEv);
    if (downEv) {
      check('failure event severity', downEv.severity === 'critical' || downEv.severity === 'warning', `(got ${downEv.severity})`);
      check('failure event not acknowledged initially', downEv.acknowledged === false || downEv.acknowledged === 0);
    }
  }

  // ── Cross-tenant failure event read denied ──
  {
    const evT2 = await store.getFailureEvent('e2e-tenant-t2', 'e2e-incident-does-not-exist');
    check('cross-tenant getFailureEvent returns null', evT2 === null);

    const eventsT2 = await store.listFailureEvents('e2e-tenant-t2', 50, 0);
    check('tenant-t2 has no failure events from tenant-t1', eventsT2.length === 0, `(got ${eventsT2.length})`);
  }

  // ── Incident acknowledgment ──
  {
    const events = await store.listFailureEvents('e2e-tenant-t1', 50, 0);
    const downEv = events.find(e => e.check_id === monId2);
    if (downEv) {
      await store.acknowledgeFailureEvent('e2e-tenant-t1', downEv.id);
      const updated = await store.getFailureEvent('e2e-tenant-t1', downEv.id);
      check('failure event acknowledged', updated.acknowledged === true || updated.acknowledged === 1, `(got ${updated.acknowledged})`);
    } else {
      check('failure event acknowledged', false, 'no failure event found');
    }
  }

  // ── Cross-tenant incident acknowledgment denied ──
  {
    const events = await store.listFailureEvents('e2e-tenant-t1', 50, 0);
    const downEv = events.find(e => e.check_id === monId2);
    if (downEv) {
      await store.unacknowledgeFailureEvent('e2e-tenant-t1', downEv.id);
      // Try to acknowledge from tenant-t2 - should not find it
      const evT2 = await store.getFailureEvent('e2e-tenant-t2', downEv.id);
      check('cross-tenant getFailureEvent returns null', evT2 === null);
    }
  }

  // ── Persistence after simulated app restart ──
  {
    await store.initSchema(); // Re-initialize schema (simulates restart)
    const monAfter = await store.getCheck('e2e-tenant-t1', monId);
    check('monitor persists after restart', !!monAfter, 'monitor not found after initSchema');

    const resultsAfter = await store.listCheckResults('e2e-tenant-t1', 50, 0);
    check('check results persist after restart', resultsAfter.length > 0, `got ${resultsAfter.length}`);

    const eventsAfter = await store.listFailureEvents('e2e-tenant-t1', 50, 0);
    check('failure events persist after restart', eventsAfter.length > 0, `got ${eventsAfter.length}`);
  }

  // ── Health counts ──
  {
    const counts = await store.healthCounts('e2e-tenant-t1');
    check('healthCounts returns object', typeof counts === 'object');
    check('healthCounts has checks count', typeof counts.checks === 'number');
    check('healthCounts has failureEvents count', typeof counts.failureEvents === 'number');
    check('healthCounts has checkResults count', typeof counts.checkResults === 'number');
  }

  testServer.close();
  await store.pool.end();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
