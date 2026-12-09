import assert from 'assert';
import { createDatabase } from '../db/schema';
import { startApiServer } from '../api/server';
import { Database } from 'sql.js';
import { Server } from 'http';
import { v4 as uuidv4 } from 'uuid';
import type { LookupAddress } from 'dns';
import type { ScanDeps } from '../apps/scan';
import { createTestToken, fetchWithoutAuth, TEST_CLERK_USER_ID, TEST_LOCAL_USER_ID } from './setup';

/**
 * NOC-479: Connect Application REST contract.
 *
 * Pins the surface the Connect Application wizard depends on (see the
 * frontend sibling branch feat/noc-478-connect-application-v2):
 *   GET  /api/apps                  token-scoped list with latest health
 *   POST /api/apps                  reviewed create contract, tenant from auth
 *   POST /api/apps/:id/test-check   real scan, cooldown-bounded
 */

const PUBLIC_LOOKUP = async (): Promise<LookupAddress[]> => [
  { address: '93.184.216.34', family: 4 },
];

function scanStubs(): ScanDeps {
  return {
    lookup: PUBLIC_LOOKUP,
    fetchFn: (async () => ({
      status: 200,
      headers: { get: () => null },
      text: async () => 'ok',
      arrayBuffer: async () => new TextEncoder().encode('ok').buffer as ArrayBuffer,
    })) as any,
  };
}

const VALID_CREATE = {
  name: 'Production app',
  url: 'https://app.example.com',
  platform: 'custom',
  checkType: 'http',
  checkTarget: 'https://app.example.com/health',
  checkIntervalSec: 60,
  checkTimeoutSec: 10,
  keyword: undefined,
  enabled: true,
  alertChannelId: '',
};

describe('NOC-479 apps API contract', function () {
  let db: Database;
  let server: Server;
  let port: number;
  let teamId: string;
  let otherTeamId: string;

  before(async function () {
    db = await createDatabase();

    db.run('INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)',
      [TEST_LOCAL_USER_ID, TEST_CLERK_USER_ID, 'owner@example.com', 'Owner']);
    teamId = uuidv4();
    db.run('INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, ?)',
      [teamId, 'Primary Team', 'primary-team', TEST_LOCAL_USER_ID, 'free']);
    db.run('INSERT INTO memberships (id, team_id, user_id, role) VALUES (?, ?, ?, ?)',
      [uuidv4(), teamId, TEST_LOCAL_USER_ID, 'owner']);

    db.run('INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)',
      ['other-user', 'other-clerk-user', 'other@example.com', 'Other']);
    otherTeamId = uuidv4();
    db.run('INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, ?)',
      [otherTeamId, 'Other Team', 'other-team', 'other-user', 'free']);
    db.run('INSERT INTO memberships (id, team_id, user_id, role) VALUES (?, ?, ?, ?)',
      [uuidv4(), otherTeamId, 'other-user', 'owner']);

    // A signed-in identity with no team membership at all.
    db.run('INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)',
      ['teamless-user', 'teamless-clerk-user', 'teamless@example.com', 'Teamless']);

    server = startApiServer(db, { port: 0, appScanDeps: scanStubs() });
    port = (server.address() as any).port;
  });

  after(function () {
    server.close();
    db.close();
  });

  function ownerHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${createTestToken({ sub: TEST_CLERK_USER_ID })}`,
      'Content-Type': 'application/json',
    };
  }

  function otherTeamHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${createTestToken({ sub: 'other-clerk-user' })}`,
      'Content-Type': 'application/json',
    };
  }

  async function createApp(overrides: Record<string, unknown> = {}): Promise<any> {
    const res = await fetch(`http://127.0.0.1:${port}/api/apps`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ ...VALID_CREATE, ...overrides }),
    });
    return { status: res.status, body: await res.json() as any };
  }

  describe('deny-by-default auth gate', function () {
    it('answers 401 for anonymous reads', async function () {
      const res = await fetchWithoutAuth(`http://127.0.0.1:${port}/api/apps`);
      assert.strictEqual(res.status, 401);
    });

    it('answers 401 for anonymous creates', async function () {
      const res = await fetchWithoutAuth(`http://127.0.0.1:${port}/api/apps`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(VALID_CREATE),
      });
      assert.strictEqual(res.status, 401);
    });

    it('answers 403 for a signed-in caller without a team membership', async function () {
      const res = await fetch(`http://127.0.0.1:${port}/api/apps`, {
        headers: { Authorization: `Bearer ${createTestToken({ sub: 'teamless-clerk-user' })}` },
      });
      assert.strictEqual(res.status, 403);
    });
  });

  describe('create contract', function () {
    it('creates the app with the authenticated tenant, never a body tenant', async function () {
      const { status, body } = await createApp({
        name: 'Tenant check app',
        url: 'https://tenant-check.example.com',
        teamId: otherTeamId,
      });
      assert.strictEqual(status, 201);
      assert.strictEqual(body.app.id.length > 0, true);
      assert.strictEqual(body.app.teamId, undefined, 'the response must not carry a team id');
      assert.strictEqual(body.app.latestHealth, null, 'a fresh app has no scan yet');
      assert.strictEqual(body.app.checkType, 'http');
      assert.strictEqual(body.app.enabled, true);
      assert.strictEqual(body.app.integration.configured, true, 'custom URL monitoring needs no provider integration');

      const row = db.exec('SELECT team_id, url, name FROM apps WHERE id = ?', [body.app.id]);
      assert.strictEqual(row[0].values[0][0], teamId);
      assert.strictEqual(row[0].values[0][1], 'https://tenant-check.example.com');
    });

    it('marks a provider integration without credentials as not configured', async function () {
      const { status, body } = await createApp({
        name: 'Vercel app',
        url: 'https://provider-check.example.com',
        platform: 'vercel',
      });
      assert.strictEqual(status, 201);
      assert.strictEqual(body.app.integration.platform, 'vercel');
      assert.strictEqual(body.app.integration.configured, false,
        'a provider check with no configured credentials is not configured, not fabricated');
    });

    it('rejects a credential-bearing URL before any connection is made', async function () {
      const { status, body } = await createApp({
        url: 'https://user:secret@app.example.com',
        checkTarget: 'https://user:secret@app.example.com',
      });
      assert.strictEqual(status, 400);
      assert.match(body.error, /credential/);
    });

    it('rejects a private or non-http target', async function () {
      for (const bad of ['http://127.0.0.1:8080', 'http://169.254.169.254/latest', 'file:///etc/passwd', 'gopher://example.com']) {
        const { status, body } = await createApp({ url: bad, checkTarget: bad });
        assert.strictEqual(status, 400, `${bad} must be refused`);
        assert.ok(body.error.length > 0);
      }
    });

    it('rejects an out-of-range platform, check type, interval, timeout and missing name', async function () {
      const invalid: Record<string, unknown>[] = [
        { platform: 'flyby' },
        { checkType: 'grpc' },
        { checkIntervalSec: 5 },
        { checkIntervalSec: 99999 },
        { checkTimeoutSec: 0 },
        { checkTimeoutSec: 120 },
        { name: '' },
        { name: `x`.repeat(121) },
        { checkType: 'keyword', keyword: '' },
      ];
      for (const overrides of invalid) {
        const { status } = await createApp({ url: 'https://invalid-input.example.com', checkTarget: 'https://invalid-input.example.com', ...overrides });
        assert.strictEqual(status, 400, `${JSON.stringify(overrides)} must be refused`);
      }
    });

    it('rejects an alert channel that belongs to another team', async function () {
      const foreignChannelId = uuidv4();
      db.run(
        `INSERT INTO alert_channels (id, name, type, config, team_id) VALUES (?, ?, ?, ?, ?)`,
        [foreignChannelId, 'Foreign channel', 'in-app-websocket', JSON.stringify({}), otherTeamId],
      );
      const { status } = await createApp({ url: 'https://foreign-channel.example.com', alertChannelId: foreignChannelId });
      assert.strictEqual(status, 400);
    });

    it('is idempotent for a replayed submit on the same URL', async function () {
      const first = await createApp({ name: 'Idempotent app', url: 'https://idempotent.example.com' });
      assert.strictEqual(first.status, 201);
      const second = await createApp({
        name: 'Idempotent app (double submit)',
        url: 'https://idempotent.example.com',
      });
      assert.strictEqual(second.status, 200, 'a duplicate submit answers with the existing app');
      assert.strictEqual(second.body.app.id, first.body.app.id);
      const rows = db.exec('SELECT id FROM apps WHERE url = ?', ['https://idempotent.example.com']);
      assert.strictEqual(rows[0].values.length, 1, 'exactly one app per team+url');
    });
  });

  describe('list and tenant isolation', function () {
    it('returns only the caller team apps with latest health, and never another team app', async function () {
      const created = await createApp({ name: 'Listed app', url: 'https://listed.example.com' });
      assert.strictEqual(created.status, 201);

      const mine = await fetch(`http://127.0.0.1:${port}/api/apps`, { headers: ownerHeaders() });
      assert.strictEqual(mine.status, 200);
      const mineBody = await mine.json() as any;
      const listed = mineBody.apps.find((app: any) => app.id === created.body.app.id);
      assert.ok(listed, 'the caller team app is listed');
      assert.strictEqual(listed.latestHealth, null);
      assert.strictEqual(listed.url, 'https://listed.example.com');

      const theirs = await fetch(`http://127.0.0.1:${port}/api/apps`, { headers: otherTeamHeaders() });
      const theirsBody = await theirs.json() as any;
      assert.strictEqual(theirsBody.apps.some((app: any) => app.id === created.body.app.id), false,
        'another team never sees this app');
    });
  });

  describe('test-check', function () {
    it('runs a real scan, persists the result and refuses a second run inside the cooldown', async function () {
      const created = await createApp({ name: 'Scan app', url: 'https://scan.example.com', checkTarget: 'https://scan.example.com/health' });
      assert.strictEqual(created.status, 201);
      const appId = created.body.app.id;

      const res = await fetch(`http://127.0.0.1:${port}/api/apps/${appId}/test-check`, {
        method: 'POST',
        headers: ownerHeaders(),
        body: JSON.stringify({}),
      });
      assert.strictEqual(res.status, 200);
      const body = await res.json() as any;
      assert.strictEqual(body.result.status, 'pass');
      assert.strictEqual(body.result.statusCode, 200);
      assert.strictEqual(body.result.errorType, null);
      assert.strictEqual(body.result.checkedAt.length > 0, true);

      const persisted = db.exec('SELECT status, status_code, team_id FROM app_check_results WHERE app_id = ?', [appId]);
      assert.strictEqual(persisted[0].values.length, 1);
      assert.strictEqual(persisted[0].values[0][0], 'pass');
      assert.strictEqual(persisted[0].values[0][2], teamId, 'the result row carries the caller tenant');

      const cooldown = await fetch(`http://127.0.0.1:${port}/api/apps/${appId}/test-check`, {
        method: 'POST',
        headers: ownerHeaders(),
        body: JSON.stringify({}),
      });
      assert.strictEqual(cooldown.status, 429);

      // The stored result now surfaces as latestHealth on the list route.
      const listed = await fetch(`http://127.0.0.1:${port}/api/apps`, { headers: ownerHeaders() });
      const listedBody = await listed.json() as any;
      const app = listedBody.apps.find((entry: any) => entry.id === appId);
      assert.strictEqual(app.latestHealth.status, 'pass');
      assert.strictEqual(app.latestHealth.checkedAt, body.result.checkedAt);
    });

    it('answers 404 for an unknown or foreign app id', async function () {
      const unknown = await fetch(`http://127.0.0.1:${port}/api/apps/${uuidv4()}/test-check`, {
        method: 'POST',
        headers: ownerHeaders(),
        body: JSON.stringify({}),
      });
      assert.strictEqual(unknown.status, 404);

      const created = await createApp({ name: 'Foreign scan app', url: 'https://foreign-scan.example.com' });
      const foreign = await fetch(`http://127.0.0.1:${port}/api/apps/${created.body.app.id}/test-check`, {
        method: 'POST',
        headers: otherTeamHeaders(),
        body: JSON.stringify({}),
      });
      assert.strictEqual(foreign.status, 404, 'no cross-tenant scan, and no existence oracle');
    });

    it('answers 401 when the scan request is anonymous', async function () {
      const created = await createApp({ name: 'Anon scan app', url: 'https://anon-scan.example.com' });
      const res = await fetchWithoutAuth(`http://127.0.0.1:${port}/api/apps/${created.body.app.id}/test-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.strictEqual(res.status, 401);
    });
  });
});