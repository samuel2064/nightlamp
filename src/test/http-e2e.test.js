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

  await store.pool.query("DELETE FROM pg_memberships WHERE id LIKE 'e2e-%'");
  await store.pool.query("DELETE FROM pg_users WHERE id LIKE 'e2e-%'");

  await store.createUser('e2e-u1', 'clerk_e2e_u1', 'e2e1@x.dev', 'E2E User 1');
  await store.addMembership('e2e-m1', 'e2e-u1', 'e2e-tenant-t1', 'owner');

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

  // ── Dev-login (HMAC, non-Clerk) — tests PG membership validation ──
  {
    const r = await req('POST', '/api/auth/dev-login', JSON.stringify({ userId: 'e2e-u1', tenantId: 'e2e-tenant-t1' }));
    check('dev-login issues HMAC token for member', r.status === 200, `(got ${r.status}: ${r.body})`);
    let token = null;
    if (r.status === 200) {
      token = JSON.parse(r.body).token;
      check('token has HMAC structure (payload.signature)', token.includes('.') && token.split('.').length === 2);
    }

    const r2 = await req('POST', '/api/auth/dev-login', JSON.stringify({ userId: 'e2e-u1', tenantId: 'e2e-tenant-nonexistent' }));
    check('dev-login rejects non-member', r2.status === 403, `(got ${r2.status})`);

    const r3 = await req('POST', '/api/auth/dev-login', JSON.stringify({ tenantId: 'e2e-tenant-t1' }));
    check('dev-login rejects missing userId', r3.status === 400, `(got ${r3.status})`);
  }

  // ── Protected routes require Clerk verifyToken (needs CLERK_SECRET_KEY) ──
  {
    const r = await req('GET', '/api/health');
    check('missing Clerk auth returns 401', r.status === 401, `(got ${r.status})`);
  }

  {
    const r = await req('GET', '/api/health', undefined, { authorization: 'Bearer invalid.clerk.token' });
    check('invalid Clerk JWT returns 401', r.status === 401, `(got ${r.status})`);
  }

  // ── Non-PG / legacy routes return 503 ──
  {
    const r = await req('GET', '/api/nonexistent');
    check('non-PG route returns 503', r.status === 503, `(got ${r.status})`);
  }

  // ── Dev-login unavailable in production ──
  {
    const origEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const r = await req('POST', '/api/auth/dev-login', JSON.stringify({ userId: 'e2e-u1', tenantId: 'e2e-tenant-t1' }));
    check('dev-login returns 404 in production', r.status === 404, `(got ${r.status})`);
    process.env.NODE_ENV = origEnv;
  }

  await store.pool.end();
  server.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
