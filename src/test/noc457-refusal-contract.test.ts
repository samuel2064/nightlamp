import assert from 'assert';
import * as crypto from 'crypto';
import * as http from 'http';
import { Database } from 'sql.js';
import { createDatabase } from '../db/schema';
import { startApiServer } from '../api/server';
import { initEngine, setDb } from '../remediation/engine';
import { v4 as uuidv4 } from 'uuid';

/**
 * NOC-457 - the refusal contract, end to end.
 *
 * This is the NOC-456 pinned classification matrix with the three defect
 * assertions replaced by the corrected behaviour, so the flip is the evidence:
 *
 * - F1: a 401 answer now carries a `WWW-Authenticate` challenge (RFC 9110
 *   section 15.5.2). The pinned case asserted the header was absent.
 * - F2: the team path scope now fails closed - a team the caller cannot reach
 *   answers exactly like an absent one, so the answer cannot be used to probe
 *   for the existence of ids the caller does not own. The pinned case
 *   asserted 403 for an existing team and 404 for an absent one.
 * - F5: the 404 answer now carries a `code`, like every other refusal. The
 *   pinned case asserted the body had no `code`.
 *
 * The harness boots the API in isolation with a seeded in-memory image and
 * records the status, the `code` field and the response headers of every
 * authentication and authorization refusal it can reach.
 *
 * The harness never imports `src/test/setup.ts`: that module patches
 * `globalThis.fetch` so every localhost request silently carries a bearer
 * token, which would make the anonymous cases answer 200 instead of 401. The
 * tokens here are minted locally with the probe secret, and every request is
 * issued over raw `http.request` with an explicit `Authorization` header.
 *
 * Run:
 *   npx mocha --require ts-node/register --timeout 20000 src/test/noc457-refusal-contract.test.ts
 * Print the measurement matrix:
 *   NOC457_REPORT=1 npx mocha --require ts-node/register --timeout 20000 src/test/noc457-refusal-contract.test.ts
 */

const PROBE_SECRET = 'noc457-probe-secret';
const OWNER_CLERK = 'noc457-owner';
const MEMBER_CLERK = 'noc457-member';
const OUTSIDER_CLERK = 'noc457-outsider';
const TEAMLESS_CLERK = 'noc457-teamless';
const NEWCOMER_CLERK = 'noc457-newcomer';

// The probe secret is installed inside the suite's own hooks, never at import
// time: `src/test/setup.ts` sets CLERK_JWT_SECRET once when the first test
// file imports it, and a module-level overwrite here would leave every later
// test file signing with the probe secret while the server verifies with the
// shared one (345 failures when it happened). The previous values are restored
// in `after`.
const SAVED_AUTH_ENV = new Map<string, string | undefined>();

function b64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function mint(claims: Record<string, unknown>, secret: string = PROBE_SECRET, alg: string = 'HS256'): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg, typ: 'JWT' };
  const payload = { sub: MEMBER_CLERK, email: 'probe@example.com', iat: now, exp: now + 3600, ...claims };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = crypto.createHmac('sha256', secret).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

interface ProbeResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: any;
}

interface ProbeCase {
  id: string;
  group: string;
  intent: string;
  method?: string;
  path: string;
  token?: string;
  rawAuthorization?: string;
  headers?: Record<string, string>;
  body?: unknown;
  expectStatus: number;
  expectCode?: string;
  expectError?: string;
}

interface Measurement {
  id: string;
  group: string;
  intent: string;
  method: string;
  path: string;
  status: number;
  code: string | null;
  error: string | null;
  wwwAuthenticate: string | null;
  contentType: string | null;
  bodyKeys: string[];
  leaksToken: boolean;
  expectedStatus: number;
  expectedCode: string | null;
  matchesExpectation: boolean;
}

describe('NOC-457 backend refusal contract', () => {
  let db: Database;
  let server: http.Server;
  let port: number;
  let teamA: string;
  let teamB: string;
  let ownerSessionId: string;
  const measurements: Measurement[] = [];

  const call = (opts: {
    method?: string;
    path: string;
    token?: string;
    rawAuthorization?: string;
    headers?: Record<string, string>;
    body?: unknown;
  }): Promise<ProbeResponse> => new Promise((resolve, reject) => {
    const method = opts.method || 'GET';
    const headers: Record<string, string> = { ...(opts.headers || {}) };
    if (opts.rawAuthorization !== undefined) headers.Authorization = opts.rawAuthorization;
    else if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    let payload: string | undefined;
    if (opts.body !== undefined) {
      payload = JSON.stringify(opts.body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload));
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: opts.path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk as Buffer));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try { json = body ? JSON.parse(body) : null; } catch { json = null; }
        resolve({ status: res.statusCode || 0, headers: res.headers, body, json });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });

  const runCase = async (probe: ProbeCase): Promise<ProbeResponse> => {
    const res = await call(probe);
    const trpcError = res.json && res.json.error && res.json.error.json ? res.json.error.json : null;
    const code = trpcError && trpcError.data && typeof trpcError.data.code === 'string'
      ? trpcError.data.code
      : trpcError && typeof trpcError.code === 'string'
        ? trpcError.code
        : res.json && typeof res.json.code === 'string' ? res.json.code : null;
    const error = trpcError && typeof trpcError.message === 'string'
      ? trpcError.message
      : res.json && typeof res.json.error === 'string' ? res.json.error : null;
    const wwwAuthenticate = typeof res.headers['www-authenticate'] === 'string' ? res.headers['www-authenticate'] : null;
    const contentType = typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : null;
    const bodyKeys = res.json && typeof res.json === 'object' ? Object.keys(res.json).sort() : [];
    const leaksToken = probe.token ? res.body.includes(probe.token) : false;
    const matches = res.status === probe.expectStatus
      && (probe.expectCode === undefined || code === probe.expectCode)
      && (probe.expectError === undefined || error === probe.expectError);
    measurements.push({
      id: probe.id,
      group: probe.group,
      intent: probe.intent,
      method: probe.method || 'GET',
      path: probe.path,
      status: res.status,
      code,
      error,
      wwwAuthenticate,
      contentType,
      bodyKeys,
      leaksToken,
      expectedStatus: probe.expectStatus,
      expectedCode: probe.expectCode ?? null,
      matchesExpectation: matches,
    });
    return res;
  };

  before(async () => {
    for (const key of ['CLERK_JWT_SECRET', 'CLERK_JWT_ISSUER', 'CLERK_JWT_AUDIENCE', 'CLERK_JWT_PUBLIC_KEY']) {
      SAVED_AUTH_ENV.set(key, process.env[key]);
    }
    process.env.CLERK_JWT_SECRET = PROBE_SECRET;
    delete process.env.CLERK_JWT_ISSUER;
    delete process.env.CLERK_JWT_AUDIENCE;
    delete process.env.CLERK_JWT_PUBLIC_KEY;

    db = await createDatabase();
    setDb(db);
    initEngine();

    db.run('INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)',
      ['probe-owner', OWNER_CLERK, 'owner@example.com', 'Owner']);
    db.run('INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)',
      ['probe-member', MEMBER_CLERK, 'member@example.com', 'Member']);
    db.run('INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)',
      ['probe-outsider', OUTSIDER_CLERK, 'outsider@example.com', 'Outsider']);
    db.run('INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)',
      ['probe-teamless', TEAMLESS_CLERK, 'teamless@example.com', 'Teamless']);

    teamA = uuidv4();
    db.run('INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, ?)',
      [teamA, 'Probe Team A', 'probe-team-a', 'probe-owner', 'free']);
    db.run('INSERT INTO memberships (id, team_id, user_id, role) VALUES (?, ?, ?, ?)',
      [uuidv4(), teamA, 'probe-owner', 'owner']);
    db.run('INSERT INTO memberships (id, team_id, user_id, role) VALUES (?, ?, ?, ?)',
      [uuidv4(), teamA, 'probe-member', 'member']);

    teamB = uuidv4();
    db.run('INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, ?)',
      [teamB, 'Probe Team B', 'probe-team-b', 'probe-outsider', 'free']);
    db.run('INSERT INTO memberships (id, team_id, user_id, role) VALUES (?, ?, ?, ?)',
      [uuidv4(), teamB, 'probe-outsider', 'owner']);

    db.run('INSERT INTO custom_playbooks (id, team_id, name, description, status, version) VALUES (?, ?, ?, ?, ?, ?)',
      ['probe-playbook-b', teamB, 'Probe Playbook B', 'Owned by probe team B', 'published', 1]);
    db.run('INSERT INTO playbook_executions (id, playbook_id, status, context, step_results) VALUES (?, ?, ?, ?, ?)',
      ['probe-execution-b', 'probe-playbook-b', 'completed', '{}', '{}']);

    server = startApiServer(db, { port: 0 });
    port = (server.address() as any).port;

    const start = await call({
      method: 'POST',
      path: '/api/onboarding/start',
      token: mint({ sub: OWNER_CLERK }),
      body: { userId: 'probe-owner' },
    });
    ownerSessionId = start.json && start.json.sessionId;
  });

  after(() => {
    if (server) server.close();
    if (db) db.close();
    for (const [key, value] of SAVED_AUTH_ENV) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    SAVED_AUTH_ENV.clear();
    if (process.env.NOC457_REPORT === '1') {
      process.stdout.write(`NOC457_REPORT_JSON=${JSON.stringify(measurements)}\n`);
    }
  });

  describe('A. 401 - credential failures', () => {
    it('A1 no Authorization header on a protected route answers 401 UNAUTHORIZED', async () => {
      const res = await runCase({
        id: 'A1-missing-token', group: 'A-401', intent: 'no bearer token on a protected route',
        path: '/api/events', expectStatus: 401, expectCode: 'UNAUTHORIZED', expectError: 'Authentication required',
      });
      assert.strictEqual(res.status, 401);
      assert.strictEqual(res.json.code, 'UNAUTHORIZED');
    });

    it('A2 malformed token answers 401 UNAUTHORIZED', async () => {
      const res = await runCase({
        id: 'A2-malformed-token', group: 'A-401', intent: 'token that is not a JWT',
        path: '/api/events', token: 'not-a-jwt', expectStatus: 401, expectCode: 'UNAUTHORIZED',
      });
      assert.strictEqual(res.status, 401);
      assert.strictEqual(res.json.code, 'UNAUTHORIZED');
    });

    it('A3 token signed with a wrong secret answers 401', async () => {
      const res = await runCase({
        id: 'A3-wrong-secret', group: 'A-401', intent: 'valid shape, wrong signing secret',
        path: '/api/events', token: mint({ sub: MEMBER_CLERK }, 'wrong-secret'),
        expectStatus: 401, expectCode: 'UNAUTHORIZED',
      });
      assert.strictEqual(res.status, 401);
    });

    it('A4 expired token answers 401 with the expiry message', async () => {
      const res = await runCase({
        id: 'A4-expired-token', group: 'A-401', intent: 'exp older than the clock-skew allowance',
        path: '/api/events', token: mint({ sub: MEMBER_CLERK, exp: Math.floor(Date.now() / 1000) - 120 }),
        expectStatus: 401, expectCode: 'UNAUTHORIZED', expectError: 'Authentication token has expired',
      });
      assert.strictEqual(res.status, 401);
    });

    it('A5 token expired inside the 30s clock-skew allowance is still accepted', async () => {
      const res = await runCase({
        id: 'A5-expired-within-skew', group: 'A-401', intent: 'exp 10s in the past, inside the 30s skew grace',
        path: '/api/events', token: mint({ sub: MEMBER_CLERK, exp: Math.floor(Date.now() / 1000) - 10 }),
        headers: { 'x-nightlamp-team-id': teamA }, expectStatus: 200,
      });
      assert.strictEqual(res.status, 200);
    });

    it('A6 future nbf answers 401', async () => {
      const res = await runCase({
        id: 'A6-future-nbf', group: 'A-401', intent: 'nbf 300s in the future',
        path: '/api/events', token: mint({ sub: MEMBER_CLERK, nbf: Math.floor(Date.now() / 1000) + 300 }),
        expectStatus: 401, expectCode: 'UNAUTHORIZED',
      });
      assert.strictEqual(res.status, 401);
    });

    it('A7 future iat answers 401', async () => {
      const res = await runCase({
        id: 'A7-future-iat', group: 'A-401', intent: 'iat 300s in the future',
        path: '/api/events', token: mint({ sub: MEMBER_CLERK, iat: Math.floor(Date.now() / 1000) + 300 }),
        expectStatus: 401, expectCode: 'UNAUTHORIZED',
      });
      assert.strictEqual(res.status, 401);
    });

    it('A8 non-string subject answers 401', async () => {
      const res = await runCase({
        id: 'A8-non-string-sub', group: 'A-401', intent: 'sub is a number',
        path: '/api/events', token: mint({ sub: 42 }), expectStatus: 401, expectCode: 'UNAUTHORIZED',
      });
      assert.strictEqual(res.status, 401);
    });

    it('A9 empty subject answers 401', async () => {
      const res = await runCase({
        id: 'A9-empty-sub', group: 'A-401', intent: 'sub is an empty string',
        path: '/api/events', token: mint({ sub: '' }), expectStatus: 401, expectCode: 'UNAUTHORIZED',
      });
      assert.strictEqual(res.status, 401);
    });

    it('A10 issuer mismatch answers 401', async () => {
      const previous = process.env.CLERK_JWT_ISSUER;
      process.env.CLERK_JWT_ISSUER = 'https://issuer.example';
      try {
        const res = await runCase({
          id: 'A10-issuer-mismatch', group: 'A-401', intent: 'iss does not match the configured issuer',
          path: '/api/events', token: mint({ sub: MEMBER_CLERK, iss: 'https://other.example' }),
          expectStatus: 401, expectCode: 'UNAUTHORIZED',
        });
        assert.strictEqual(res.status, 401);
      } finally {
        if (previous === undefined) delete process.env.CLERK_JWT_ISSUER;
        else process.env.CLERK_JWT_ISSUER = previous;
      }
    });

    it('A11 audience mismatch answers 401', async () => {
      const previous = process.env.CLERK_JWT_AUDIENCE;
      process.env.CLERK_JWT_AUDIENCE = 'probe-audience';
      try {
        const res = await runCase({
          id: 'A11-audience-mismatch', group: 'A-401', intent: 'aud does not match the configured audience',
          path: '/api/events', token: mint({ sub: MEMBER_CLERK, aud: 'other-audience' }),
          expectStatus: 401, expectCode: 'UNAUTHORIZED',
        });
        assert.strictEqual(res.status, 401);
      } finally {
        if (previous === undefined) delete process.env.CLERK_JWT_AUDIENCE;
        else process.env.CLERK_JWT_AUDIENCE = previous;
      }
    });

    it('A12 unsigned alg=none token answers 401', async () => {
      const header = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
      const payload = b64url(JSON.stringify({ sub: MEMBER_CLERK, exp: Math.floor(Date.now() / 1000) + 3600 }));
      const res = await runCase({
        id: 'A12-alg-none', group: 'A-401', intent: 'alg=none with an empty signature',
        path: '/api/events', token: `${header}.${payload}.`, expectStatus: 401, expectCode: 'UNAUTHORIZED',
      });
      assert.strictEqual(res.status, 401);
    });

    it('A13 non-bearer authorization scheme answers 401', async () => {
      const res = await runCase({
        id: 'A13-non-bearer-scheme', group: 'A-401', intent: 'Authorization: Basic ...',
        path: '/api/events', rawAuthorization: 'Basic YWxpY2U6c2VjcmV0',
        expectStatus: 401, expectCode: 'UNAUTHORIZED', expectError: 'Authentication required',
      });
      assert.strictEqual(res.status, 401);
    });

    it('A14 empty bearer value answers 401', async () => {
      const res = await runCase({
        id: 'A14-empty-bearer', group: 'A-401', intent: 'Authorization: Bearer with no token',
        path: '/api/events', rawAuthorization: 'Bearer ', expectStatus: 401, expectCode: 'UNAUTHORIZED',
      });
      assert.strictEqual(res.status, 401);
    });

    it('A15 two-segment token answers 401', async () => {
      const res = await runCase({
        id: 'A15-two-segment-token', group: 'A-401', intent: 'JWT with a missing signature segment',
        path: '/api/events', token: 'aaa.bbb', expectStatus: 401, expectCode: 'UNAUTHORIZED',
      });
      assert.strictEqual(res.status, 401);
    });

    it('A16 a public endpoint ignores an invalid token and answers 200', async () => {
      const res = await runCase({
        id: 'A16-public-endpoint-invalid-token', group: 'A-401', intent: 'GET /api/health with a forged token',
        path: '/api/health', token: mint({ sub: MEMBER_CLERK }, 'wrong-secret'), expectStatus: 200,
      });
      assert.strictEqual(res.status, 200);
    });

    it('A17 a valid token with an unknown subject is accepted and auto-provisions a user', async () => {
      const res = await runCase({
        id: 'A17-unknown-sub-autoprovision', group: 'A-401', intent: 'correctly signed token for a subject the image has never seen',
        path: '/api/events', token: mint({ sub: NEWCOMER_CLERK }), expectStatus: 403, expectCode: 'FORBIDDEN',
      });
      assert.strictEqual(res.status, 403);
      const created = db.exec('SELECT id FROM users WHERE clerk_user_id = ?', [NEWCOMER_CLERK]);
      assert.strictEqual(created.length > 0 && created[0].values.length, 1);
    });
  });

  describe('B. 403 - authorization refusals', () => {
    it('B1 a non-member asking for another existing team by path is refused like an absent one', async () => {
      const res = await runCase({
        id: 'B1-non-member-team-path', group: 'B-403', intent: 'GET /api/teams/<existing other team>',
        path: `/api/teams/${teamB}`, token: mint({ sub: MEMBER_CLERK }),
        expectStatus: 404, expectCode: 'NOT_FOUND', expectError: 'Team not found',
      });
      assert.strictEqual(res.status, 404);
      assert.strictEqual(res.json.code, 'NOT_FOUND');
    });

    it('B2 the same caller asking for a team id that does not exist answers the same 404', async () => {
      const res = await runCase({
        id: 'B2-unknown-team-path', group: 'B-403', intent: 'GET /api/teams/<unknown id>',
        path: `/api/teams/${uuidv4()}`, token: mint({ sub: MEMBER_CLERK }),
        expectStatus: 404, expectCode: 'NOT_FOUND', expectError: 'Team not found',
      });
      assert.strictEqual(res.status, 404);
    });

    it('B2b the answer for a foreign team and for an absent team are indistinguishable', async () => {
      const foreign = measurements.find((m) => m.id === 'B1-non-member-team-path');
      const absent = measurements.find((m) => m.id === 'B2-unknown-team-path');
      assert.ok(foreign && absent);
      assert.strictEqual(foreign.status, absent.status);
      assert.strictEqual(foreign.code, absent.code);
      assert.strictEqual(foreign.error, absent.error);
      assert.deepStrictEqual(foreign.bodyKeys, absent.bodyKeys);
    });

    it('B3 the header scope answers 403 for an existing team and for an absent one alike', async () => {
      const existing = await runCase({
        id: 'B3-header-scope-existing-team', group: 'B-403', intent: 'x-nightlamp-team-id pointing at an existing team',
        path: '/api/events', token: mint({ sub: MEMBER_CLERK }), headers: { 'x-nightlamp-team-id': teamB },
        expectStatus: 403, expectCode: 'FORBIDDEN',
      });
      assert.strictEqual(existing.status, 403);
      const absent = await runCase({
        id: 'B3b-header-scope-absent-team', group: 'B-403', intent: 'x-nightlamp-team-id pointing at an absent team',
        path: '/api/events', token: mint({ sub: MEMBER_CLERK }), headers: { 'x-nightlamp-team-id': uuidv4() },
        expectStatus: 403, expectCode: 'FORBIDDEN',
      });
      assert.strictEqual(absent.status, 403);
    });

    it('B4 a member asking for a team-admin operation answers 403', async () => {
      const res = await runCase({
        id: 'B4-role-escalation-team-admin', group: 'B-403', intent: 'POST /api/teams/<own team>/members as a member',
        path: `/api/teams/${teamA}/members`, method: 'POST', token: mint({ sub: MEMBER_CLERK }),
        headers: { 'x-nightlamp-team-id': teamA }, body: { email: 'new@example.com', role: 'admin' },
        expectStatus: 403, expectCode: 'FORBIDDEN', expectError: 'This operation requires elevated permissions',
      });
      assert.strictEqual(res.status, 403);
    });

    it('B5 a member asking for an admin endpoint answers 403', async () => {
      const res = await runCase({
        id: 'B5-admin-endpoint-role', group: 'B-403', intent: 'POST /api/remediation/approve as a member',
        path: '/api/remediation/approve', method: 'POST', token: mint({ sub: MEMBER_CLERK }),
        headers: { 'x-nightlamp-team-id': teamA }, body: { id: 'run-1' },
        expectStatus: 403, expectCode: 'FORBIDDEN', expectError: 'This operation requires elevated permissions',
      });
      assert.strictEqual(res.status, 403);
    });

    it('B6 a signed-in caller without a membership answers 403 on a tenant-owned route', async () => {
      const res = await runCase({
        id: 'B6-teamless-tenant-owned-route', group: 'B-403', intent: 'GET /api/events with no membership',
        path: '/api/events', token: mint({ sub: TEAMLESS_CLERK }),
        expectStatus: 403, expectCode: 'FORBIDDEN',
        expectError: 'A team membership is required to access this resource',
      });
      assert.strictEqual(res.status, 403);
    });

    it('B7 an onboarding start whose body identity differs from the token answers 403', async () => {
      const res = await runCase({
        id: 'B7-onboarding-identity-mismatch', group: 'B-403', intent: 'POST /api/onboarding/start with a foreign userId',
        path: '/api/onboarding/start', method: 'POST', token: mint({ sub: OWNER_CLERK }),
        headers: { 'x-nightlamp-team-id': teamA }, body: { userId: 'probe-outsider' },
        expectStatus: 403, expectCode: 'FORBIDDEN',
        expectError: 'Onboarding identity is resolved from authentication',
      });
      assert.strictEqual(res.status, 403);
    });

    it('B8 another user onboarding session answers 404, not 403', async () => {
      const res = await runCase({
        id: 'B8-foreign-onboarding-session', group: 'B-403', intent: 'GET /api/onboarding/<other user session>/status',
        path: `/api/onboarding/${ownerSessionId}/status`, token: mint({ sub: OUTSIDER_CLERK }),
        headers: { 'x-nightlamp-team-id': teamB }, expectStatus: 404, expectCode: 'NOT_FOUND', expectError: 'Session not found',
      });
      assert.strictEqual(res.status, 404);
    });

    it('B9 the owner reads their own onboarding session with 200', async () => {
      const res = await runCase({
        id: 'B9-own-onboarding-session', group: 'B-403', intent: 'GET /api/onboarding/<own session>/status',
        path: `/api/onboarding/${ownerSessionId}/status`, token: mint({ sub: OWNER_CLERK }),
        headers: { 'x-nightlamp-team-id': teamA }, expectStatus: 200,
      });
      assert.strictEqual(res.status, 200);
    });

    it('B10 a member still reads their own team by path with 200', async () => {
      const res = await runCase({
        id: 'B10-own-team-path', group: 'B-403', intent: 'GET /api/teams/<own team>',
        path: `/api/teams/${teamA}`, token: mint({ sub: MEMBER_CLERK }),
        headers: { 'x-nightlamp-team-id': teamA }, expectStatus: 200,
      });
      assert.strictEqual(res.status, 200);
    });
  });

  describe('D. the backend tRPC surface on the same release bytes', () => {
    it('D1 the backend tRPC surface answers 401 without a token', async () => {
      const res = await runCase({
        id: 'D1-trpc-no-token', group: 'D-backend-trpc', intent: 'GET /api/trpc/playbook.listExecutions without a token',
        path: '/api/trpc/playbook.listExecutions', expectStatus: 401, expectCode: 'UNAUTHORIZED',
      });
      assert.strictEqual(res.status, 401);
      assert.strictEqual(res.json.code, 'UNAUTHORIZED');
    });

    it('D2 the backend tRPC surface answers 401 for an invalid token', async () => {
      const res = await runCase({
        id: 'D2-trpc-invalid-token', group: 'D-backend-trpc', intent: 'GET /api/trpc/playbook.listExecutions with a forged token',
        path: '/api/trpc/playbook.listExecutions', token: mint({ sub: MEMBER_CLERK }, 'wrong-secret'),
        expectStatus: 401, expectCode: 'UNAUTHORIZED',
      });
      assert.strictEqual(res.status, 401);
      assert.strictEqual(res.json.code, 'UNAUTHORIZED');
    });

    it('D3 the backend tRPC surface answers 200 for an authenticated caller', async () => {
      const res = await runCase({
        id: 'D3-trpc-authenticated', group: 'D-backend-trpc', intent: 'GET /api/trpc/playbook.listExecutions with a valid token',
        path: '/api/trpc/playbook.listExecutions', token: mint({ sub: MEMBER_CLERK }), expectStatus: 200,
      });
      assert.strictEqual(res.status, 200);
    });

    it('D4 the backend tRPC surface answers 403 for another team execution', async () => {
      const input = encodeURIComponent(JSON.stringify({ json: { id: 'probe-execution-b' } }));
      const res = await runCase({
        id: 'D4-trpc-cross-team-execution', group: 'D-backend-trpc',
        intent: 'GET /api/trpc/playbook.getExecution for an execution owned by another team',
        path: `/api/trpc/playbook.getExecution?input=${input}`, token: mint({ sub: MEMBER_CLERK }),
        expectStatus: 403, expectCode: 'FORBIDDEN',
      });
      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.json.error.json.data.code, 'FORBIDDEN');
      assert.strictEqual(res.json.error.json.data.httpStatus, 403);
    });

    it('D5 the owning team reads its own execution with 200', async () => {
      const input = encodeURIComponent(JSON.stringify({ json: { id: 'probe-execution-b' } }));
      const res = await runCase({
        id: 'D5-trpc-own-team-execution', group: 'D-backend-trpc',
        intent: 'GET /api/trpc/playbook.getExecution as a member of the owning team',
        path: `/api/trpc/playbook.getExecution?input=${input}`, token: mint({ sub: OUTSIDER_CLERK }),
        expectStatus: 200,
      });
      assert.strictEqual(res.status, 200);
    });
  });

  describe('C. conformance of the refusal answers', () => {
    it('C1 a 401 answer carries a WWW-Authenticate challenge', async () => {
      const res = await runCase({
        id: 'C1-www-authenticate', group: 'C-conformance', intent: 'WWW-Authenticate header on a 401 answer',
        path: '/api/events', expectStatus: 401, expectCode: 'UNAUTHORIZED',
      });
      assert.strictEqual(res.status, 401);
      const challenge = res.headers['www-authenticate'];
      assert.ok(typeof challenge === 'string' && challenge.length > 0, 'the 401 answer carries no challenge');
      assert.ok(challenge.startsWith('Bearer'), `the challenge does not name the bearer scheme: ${challenge}`);
    });

    it('C1b every measured 401 carries the challenge', async () => {
      const credentialFailures = measurements.filter((m) => m.status === 401);
      assert.ok(credentialFailures.length > 0);
      for (const m of credentialFailures) {
        assert.ok(m.wwwAuthenticate && m.wwwAuthenticate.startsWith('Bearer'), `${m.id} carries no challenge`);
      }
    });

    it('C2 a 403 answer carries no WWW-Authenticate header', async () => {
      const res = await runCase({
        id: 'C2-403-no-www-authenticate', group: 'C-conformance', intent: 'WWW-Authenticate header on a 403 answer',
        path: '/api/events', token: mint({ sub: TEAMLESS_CLERK }), expectStatus: 403, expectCode: 'FORBIDDEN',
      });
      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.headers['www-authenticate'], undefined);
    });

    it('C3 a 401 body is exactly { error, code } and is JSON', async () => {
      const res = await runCase({
        id: 'C3-401-body-shape', group: 'C-conformance', intent: 'body shape and content type of a 401',
        path: '/api/events', expectStatus: 401, expectCode: 'UNAUTHORIZED',
      });
      assert.deepStrictEqual(Object.keys(res.json).sort(), ['code', 'error']);
      assert.ok(String(res.headers['content-type']).includes('application/json'));
    });

    it('C4 a 403 body is exactly { error, code }', async () => {
      const res = await runCase({
        id: 'C4-403-body-shape', group: 'C-conformance', intent: 'body shape of a 403',
        path: '/api/events', token: mint({ sub: TEAMLESS_CLERK }), expectStatus: 403, expectCode: 'FORBIDDEN',
      });
      assert.deepStrictEqual(Object.keys(res.json).sort(), ['code', 'error']);
    });

    it('C5 the 404 answer for an absent team carries a code', async () => {
      const res = await runCase({
        id: 'C5-404-body-shape', group: 'C-conformance', intent: 'body shape of the 404 that answers an absent team',
        path: `/api/teams/${uuidv4()}`, token: mint({ sub: MEMBER_CLERK }), expectStatus: 404, expectCode: 'NOT_FOUND',
      });
      assert.deepStrictEqual(Object.keys(res.json).sort(), ['code', 'error']);
      assert.strictEqual(res.json.code, 'NOT_FOUND');
    });

    it('C5b the 404 answer for a foreign onboarding session carries a code', async () => {
      const res = await runCase({
        id: 'C5b-404-session-body-shape', group: 'C-conformance', intent: 'body shape of the 404 that answers a foreign session',
        path: `/api/onboarding/${ownerSessionId}/status`, token: mint({ sub: OUTSIDER_CLERK }),
        headers: { 'x-nightlamp-team-id': teamB }, expectStatus: 404, expectCode: 'NOT_FOUND',
      });
      assert.deepStrictEqual(Object.keys(res.json).sort(), ['code', 'error']);
      assert.strictEqual(res.json.code, 'NOT_FOUND');
    });

    it('C6 no refusal answer echoes the bearer token', async () => {
      const token = mint({ sub: MEMBER_CLERK }, 'wrong-secret');
      const res = await runCase({
        id: 'C6-no-token-echo', group: 'C-conformance', intent: 'bearer token reflected in the answer body',
        path: '/api/events', token, expectStatus: 401, expectCode: 'UNAUTHORIZED',
      });
      assert.ok(!res.body.includes(token));
    });

    it('C7 every authentication failure answers 401 and every authorization failure answers 403', async () => {
      const acceptedCases = [
        'A5-expired-within-skew',
        'A16-public-endpoint-invalid-token',
        'A17-unknown-sub-autoprovision',
      ];
      const authFailures = measurements.filter((m) => m.group === 'A-401' && !acceptedCases.includes(m.id));
      for (const m of authFailures) assert.strictEqual(m.status, 401, `${m.id} answered ${m.status}`);
      const authorizationFailures = measurements.filter((m) => m.group === 'B-403' && m.expectedStatus === 403);
      for (const m of authorizationFailures) assert.strictEqual(m.status, 403, `${m.id} answered ${m.status}`);
    });

    it('C8 every measured case matched its expectation', async () => {
      const mismatches = measurements.filter((m) => !m.matchesExpectation);
      assert.deepStrictEqual(mismatches.map((m) => m.id), []);
    });
  });
});
