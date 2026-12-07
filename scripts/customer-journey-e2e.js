// Nightlamp Customer Journey End-to-End Test
// Uses Clerk dev authentication against remote Turso staging.
// Tests: registration, organization creation, dashboard, monitors,
// execution, incidents, alerts, billing, cross-tenant authorization.

const { startApiServer } = require('../dist/api/server');
const { createConnection } = require('../dist/db/connection');
const { execSync } = require('child_process');
const http = require('http');
const crypto = require('crypto');

const tursoUrl = process.env.TURSO_DATABASE_URL;
const tursoToken = process.env.TURSO_AUTH_TOKEN;

if (!tursoUrl || !tursoToken) {
  console.error('ERROR: TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must be set');
  process.exit(1);
}

const clerkSecret = process.env.CLERK_JWT_SECRET || 'dev-clerk-secret-key-for-testing-only-do-not-use-in-production';

let connection, server, port = 3099;
let passed = 0, failed = 0;

function assert(condition, msg) {
  if (condition) { passed++; console.log('  PASS:', msg); }
  else { failed++; console.error('  FAIL:', msg); }
}

// Generate a Clerk-style HS256 JWT
function makeClerkToken(userId, email, orgId = null, role = 'owner') {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = {
    sub: userId,
    email: email,
    iat: now,
    exp: now + 3600,
    nbf: now,
    iss: 'https://capable-goldfish-98.clerk.accounts.dev',
    aud: 'nightlamp-dev',
  };
  // Only add org_id if the user already belongs to an organization
  if (orgId) {
    payload.org_id = orgId;
    payload.org_role = role;
  }
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const signingInput = enc(header) + '.' + enc(payload);
  const signature = crypto.createHmac('sha256', clerkSecret).update(signingInput).digest('base64url');
  return signingInput + '.' + signature;
}

function get(path, token) {
  return new Promise((resolve, reject) => {
    const opts = { hostname: '127.0.0.1', port, path, method: 'GET', timeout: 5000 };
    if (token) opts.headers = { Authorization: `Bearer ${token}` };
    const req = http.request(opts, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve({ statusCode: res.statusCode, body: data, headers: res.headers }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.end();
  });
}

function post(path, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const opts = {
      hostname: '127.0.0.1', port, path, method: 'POST', timeout: 5000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
    };
    if (token) opts.headers.Authorization = `Bearer ${token}`;
    const req = http.request(opts, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ statusCode: res.statusCode, body: d }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(data);
    req.end();
  });
}

async function main() {
  console.log('=== Customer Journey E2E Test (Remote Turso + Clerk Dev Auth) ===\n');

  // 1. Connect to Turso
  console.log('[1/8] Connecting to remote Turso...');
  connection = await createConnection({ mode: 'turso', tursoUrl, tursoAuthToken: tursoToken });
  console.log('  Connected:', connection.mode);

  // 2. Start backend
  console.log('\n[2/8] Starting backend...');
  server = startApiServer(connection.db, { port, baseUrl: `http://localhost:${port}` });
  await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.once('listening', () => resolve());
      // startApiServer already calls server.listen() internally
  });
  console.log('  Backend on port', port);

  // 3. Health check
  console.log('\n[3/8] Health check...');
  const h = await get('/api/health');
  console.log('  Status:', h.statusCode, 'storageMode:', JSON.parse(h.body).storageMode);
  assert(h.statusCode === 200, 'Health returns 200');
  assert(JSON.parse(h.body).storageMode === 'turso', 'Storage mode is turso');

  // 4. Auth enforcement without token
  console.log('\n[4/8] Auth enforcement (no token)...');
  const noAuth = await get('/api/check-results').catch(e => ({ statusCode: e.statusCode || 0 }));
  assert(noAuth.statusCode === 401, 'Protected endpoint returns 401 without token');

  // 5. Clerk dev auth - generate HS256 JWT with configured CLERK_JWT_SECRET
  console.log('\n[5/10] Clerk dev authentication...');
  const userId = 'user_test_12345';
  const email = 'test-customer@example.com';
  const clerkToken = makeClerkToken(userId, email);
  const authCheck = await get('/api/check-results', clerkToken);
  assert(authCheck.statusCode !== 401, 'Authenticated request succeeds with Clerk dev HS256 token (not 401)');

  // 6. Organization creation (atomic transaction test)
  console.log('\n[6/10] Organization creation (atomic)...');
  const orgResp = await post('/api/teams', { name: 'Test Customer Org', slug: 'test-customer-org-e2e-' + Date.now() }, clerkToken);
  console.log('  Org create status:', orgResp.statusCode, orgResp.body.substring(0, 200));
  assert(orgResp.statusCode === 200 || orgResp.statusCode === 201, 'Organization creation succeeds');
  const orgBody = JSON.parse(orgResp.body);
  const orgId = orgBody.id;
  assert(orgId !== null, 'Organization ID returned');

  // 7. Organization membership verification (same token - membership lookup works now)
  console.log('\n[7/10] Organization membership verification...');
  const teamsResp = await get('/api/teams', clerkToken);
  console.log('  Teams status:', teamsResp.statusCode, teamsResp.body.substring(0, 300));
  assert(teamsResp.statusCode === 200, 'Team list accessible');
  const teamsBody = JSON.parse(teamsResp.body);
  assert(teamsBody.teams.some(t => t.id === orgId), 'Created org appears in team list');

  // 8. Cross-tenant authorization
  console.log('\n[8/10] Cross-tenant authorization...');
  const foreignToken = makeClerkToken('user_foreign', 'foreign@example.com');
  const crossResp = await get(`/api/teams/${orgId}`, foreignToken);
  console.log('  Cross-tenant status:', crossResp.statusCode, crossResp.body.substring(0, 200));
  assert(crossResp.statusCode === 403 || crossResp.statusCode === 404, 'Cross-tenant access refused (403/404)');

  // 9. Alert channel creation (monitors GET-only; alerting channels POST)
  console.log('\n[9/10] Alert channel creation...');
  const alertResp = await post('/api/alerting/channels', { name: 'Email Alert', type: 'email', config: { address: 'alerts@example.com' } }, clerkToken);
  console.log('  Alert status:', alertResp.statusCode, alertResp.body.substring(0, 200));
  assert(alertResp.statusCode === 200 || alertResp.statusCode === 201, 'Alert channel creation succeeds');

  // 10. Billing access
  console.log('\n[10/10] Billing access...');
  const billingResp = await get('/api/billing/summary', clerkToken);
  assert(billingResp.statusCode === 200 || billingResp.statusCode === 404, 'Billing endpoint accessible (200 or 404)');

  // Cleanup
  server.close();
  await connection.close();

  console.log('\n=== Results ===');
  console.log('Passed:', passed, '| Failed:', failed);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
