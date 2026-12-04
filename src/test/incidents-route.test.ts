import assert from 'assert';
import { v4 as uuidv4 } from 'uuid';
import type { Database } from 'sql.js';
import { createDatabase } from '../db/schema';
import { startApiServer } from '../api/server';
import { createTestToken, fetchWithoutAuth, TEST_CLERK_USER_ID, TEST_JWT_SECRET, TEST_LOCAL_USER_ID } from './setup';

const TEAM_A = 'incidents-team-a';
const TEAM_B = 'incidents-team-b';

describe('GET /api/incidents answers the tenant-scoped incident list', () => {
  let db: Database;
  let server: any;
  let base: string;

  async function get(path: string, headers: Record<string, string> = {}) {
    const res = await fetchWithoutAuth(base + path, { headers });
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text) };
  }

  before(async () => {
    db = await createDatabase();

    db.run('INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)',
      [TEST_LOCAL_USER_ID, TEST_CLERK_USER_ID, 'owner@example.com', 'Owner']);
    db.run('INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)',
      ['incidents-outsider', 'incidents-outsider-clerk', 'outsider@example.com', 'Outsider']);
    db.run('INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)',
      ['incidents-solo', 'incidents-solo-clerk', 'solo@example.com', 'Solo']);

    db.run('INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, ?)',
      [TEAM_A, 'Incidents Team A', 'incidents-team-a', TEST_LOCAL_USER_ID, 'free']);
    db.run('INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, ?)',
      [TEAM_B, 'Incidents Team B', 'incidents-team-b', 'incidents-outsider', 'free']);

    db.run('INSERT INTO memberships (id, team_id, user_id, role) VALUES (?, ?, ?, ?)',
      [uuidv4(), TEAM_A, TEST_LOCAL_USER_ID, 'owner']);
    db.run('INSERT INTO memberships (id, team_id, user_id, role) VALUES (?, ?, ?, ?)',
      [uuidv4(), TEAM_B, 'incidents-outsider', 'owner']);

    db.run('INSERT INTO checks (id, source, name, config, enabled, team_id) VALUES (?, ?, ?, ?, ?, ?)',
      ['incidents-app-a', 'https://a.example', 'Incidents App A', '{}', 1, TEAM_A]);
    db.run('INSERT INTO checks (id, source, name, config, enabled, team_id) VALUES (?, ?, ?, ?, ?, ?)',
      ['incidents-app-b', 'https://b.example', 'Incidents App B', '{}', 1, TEAM_B]);

    db.run(`INSERT INTO failure_events (id, check_id, failure_type, severity, title, description, raw_data, detected_at, acknowledged, team_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['incidents-event-a', 'incidents-app-a', 'http_5xx', 'critical', 'Incident A', 'A failed', '{"status":500}', '2026-12-03T20:05:00.000Z', 0, TEAM_A]);
    db.run(`INSERT INTO failure_events (id, check_id, failure_type, severity, title, description, raw_data, detected_at, acknowledged, team_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['incidents-event-b', 'incidents-app-b', 'http_5xx', 'critical', 'Incident B', 'B failed', '{"status":500}', '2026-12-03T20:05:00.000Z', 0, TEAM_B]);

    server = startApiServer(db, { port: 0 } as any);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });

  after(() => {
    if (server) server.close();
  });

  it('returns the caller tenant incidents and never another tenant', async () => {
    const res = await get('/api/incidents?limit=10', {
      Authorization: 'Bearer ' + createTestToken({ sub: TEST_CLERK_USER_ID }, TEST_JWT_SECRET),
    });

    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.count, 1);
    assert.strictEqual(res.body.incidents[0].id, 'incidents-event-a');
    assert.strictEqual(res.body.incidents[0].title, 'Incident A');
    assert.strictEqual(res.body.incidents[0].checkName, 'Incidents App A');
    assert.ok(!JSON.stringify(res.body).includes('Incident B'));
  });

  it('refuses an unauthenticated caller', async () => {
    const res = await get('/api/incidents');
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.code, 'UNAUTHORIZED');
  });

  it('refuses an identity without a team membership', async () => {
    const res = await get('/api/incidents', {
      Authorization: 'Bearer ' + createTestToken({ sub: 'incidents-solo-clerk' }, TEST_JWT_SECRET),
    });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.body.code, 'FORBIDDEN');
  });
});
