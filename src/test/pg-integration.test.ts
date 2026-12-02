import assert from 'assert';
import { PgStore } from '../db/pg-store';
import { issueToken, verifyRequest } from '../auth/dev-auth';

// TEST-ONLY FIXTURE: development identity simulation is opt-in per process.
// These env vars are set only inside this test file — never in production.
process.env.NIGHTLAMP_DEV_AUTH_ENABLED = 'true';
process.env.NIGHTLAMP_DEV_AUTH_SECRET = 'test-secret-do-not-use-in-production';

// Automated PostgreSQL integration + authentication tests.
// These run against the disposable local PostgreSQL instance
// (PG_TEST_CONNECTION_STRING or default localhost nightlamp_test).
// They are SKIPPED automatically when no PostgreSQL is reachable,
// so the default SQLite suite never blocks on them.

const CONN =
  process.env.PG_TEST_CONNECTION_STRING ||
  'postgres://testuser@127.0.0.1:5433/nightlamp_test';

async function pgReachable(): Promise<boolean> {
  try {
    const { Client } = require('pg');
    const c = new Client({ connectionString: CONN, connectionTimeoutMillis: 1500 });
    await c.connect();
    await c.query('SELECT 1');
    await c.end();
    return true;
  } catch {
    return false;
  }
}

describe('PostgreSQL integration + tenant auth (disposable local PG)', function () {
  this.timeout(15000);
  let store: PgStore;
  let available = false;

  before(async function () {
    available = await pgReachable();
    if (!available) this.skip();
    store = new PgStore({ connectionString: CONN });
    await store.initSchema();
    // Clean up leftover test fixtures from previous runs
    await store.pool.query('DELETE FROM pg_check_results WHERE check_id = $1', ['pg-mon-1']);
    await store.pool.query('DELETE FROM pg_failure_events WHERE check_id = $1', ['pg-mon-1']);
    await store.pool.query('DELETE FROM pg_checks WHERE id = $1', ['pg-mon-1']);
    await store.pool.query('DELETE FROM pg_memberships WHERE id IN ($1, $2)', ['m-t1', 'm-t2']);
    await store.pool.query('DELETE FROM pg_users WHERE id IN ($1, $2)', ['u-t1', 'u-t2']);
  });

  after(async () => {
    if (store) await store.close();
  });

  it('connects and runs a real SELECT', async () => {
    const sum = await store.ping();
    assert.strictEqual(sum, '2', 'ping should return "2"');
  });

  it('issues a signed token only for a real server-side membership', async () => {
    await store.createUser('u-t1', 'clerk_t1', 't1@x.dev', 'T1');
    await store.createUser('u-t2', 'clerk_t2', 't2@x.dev', 'T2');
    await store.addMembership('m-t1', 'u-t1', 'tenant-t1', 'owner');
    await store.addMembership('m-t2', 'u-t2', 'tenant-t2', 'owner');

    const m1 = await store.isMember('u-t1', 'tenant-t1');
    assert.ok(m1 && m1.role === 'owner');
    // cross-tenant membership must NOT exist
    const mX = await store.isMember('u-t1', 'tenant-t2');
    assert.strictEqual(mX, null);

    const token = issueToken('u-t1', 'tenant-t1');
    // verify the token via the real verifyRequest flow — supply minimal headers
    const minimalReq = {
      headers: { authorization: 'Bearer ' + token }
    } as unknown as IncomingMessage;
    const auth1 = await verifyRequest(minimalReq, store);
    assert.strictEqual(auth1.error, undefined, 'valid token should have no error');
    assert.ok(auth1.identity && auth1.identity.userId === 'u-t1' && auth1.identity.tenantId === 'tenant-t1');
  });

  it('rejects a tampered token (bad signature)', async () => {
    const token = issueToken('u-t1', 'tenant-t1');
    const tampered = token.slice(0, -4) + 'AAAA';
    const minimalReq = {
      headers: { authorization: 'Bearer ' + tampered }
    } as unknown as IncomingMessage;
    const auth = await verifyRequest(minimalReq, store);
    assert.strictEqual(auth.error, 'invalid token signature');
  });

  it('tenant-scoped CRUD: tenant-t1 writes, tenant-t2 cannot read', async () => {
    const mon = await store.createCheck('pg-mon-1', 'tenant-t1', 'http', 'PG monitor', { url: 'http://x' }, true);
    assert.strictEqual(mon.tenant_id, 'tenant-t1');

    const seenByT1 = await store.getCheck('tenant-t1', 'pg-mon-1');
    assert.ok(seenByT1);
    const seenByT2 = await store.getCheck('tenant-t2', 'pg-mon-1');
    assert.strictEqual(seenByT2, null); // cross-tenant read denied

    const r = await store.createCheckResult('pg-res-1', 'tenant-t1', 'pg-mon-1', 'down', 'HTTP 502', null);
    assert.strictEqual(r.status, 'down');
    const ev = await store.createFailureEvent('pg-ev-1', 'tenant-t1', 'pg-mon-1', 'broken_webhook', 'critical', 't', 'd');
    assert.strictEqual(ev.tenant_id, 'tenant-t1');

    const listT2 = await store.listChecks('tenant-t2', 50, 0);
    assert.ok(!listT2.find((m: any) => m.id === 'pg-mon-1'));
  });

  it('persists across a fresh store instance (simulated app restart)', async () => {
    const store2 = new PgStore({ connectionString: CONN });
    await store2.initSchema();
    const mon = await store2.getCheck('tenant-t1', 'pg-mon-1');
    assert.ok(mon, 'monitor must survive a new connection (app restart)');
    const evs = await store2.listFailureEvents('tenant-t1', 50, 0);
    assert.ok(evs.find((e: any) => e.id === 'pg-ev-1'));
    await store2.close();
  });
});
