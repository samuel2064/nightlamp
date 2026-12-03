import { createDatabase } from '../db/schema';
import { startApiServer } from '../api/server';
import { Database } from 'sql.js';
import { Server } from 'http';
import assert from 'assert';
import { v4 as uuidv4 } from 'uuid';
import { createTestToken, fetchWithoutAuth, TEST_CLERK_USER_ID, TEST_LOCAL_USER_ID } from './setup';

// Onboarding sessions bind to the authenticated principal, so every test runs
// as its own identity and the body userId must equal the caller (NOC-319).
const IDENTITIES = [
  'user-atomic', 'user-atomic-2', 'user-membership', 'user-concurrent', 'user-repeat',
  'user-cross', 'user-cross-other', 'user-recovery', 'user-recovery-2', 'user-invalid', 'user-required',
  'user-complete', 'user-premature', 'user-dupe',
  'user-rollback-inject', 'user-recovery-audit', 'user-recovery-audit-fail', 'user-migration-test',
];

describe('Onboarding API - Atomic Completion (release/noc-288-onboarding-tree)', () => {
  let db: Database;
  let server: Server;
  let port: number;

  function callAs(userId: string, path: string, init: any = {}): Promise<Response> {
    const headers = new Headers(init.headers || {});
    headers.set('authorization', 'Bearer ' + createTestToken({ sub: `${userId}-clerk`, email: `${userId}@example.com` }));
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
    return fetchWithoutAuth(`http://127.0.0.1:${port}${path}`, Object.assign({}, init, { headers }));
  }

  before(async () => {
    db = await createDatabase();
    db.run('INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)',
      [TEST_LOCAL_USER_ID, TEST_CLERK_USER_ID, 'owner@example.com', 'Owner']);
    for (const userId of IDENTITIES) {
      db.run('INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)',
        [userId, `${userId}-clerk`, `${userId}@example.com`, userId]);
    }
    server = startApiServer(db, { port: 0 });
    const addr = server.address() as any;
    port = addr.port;
  });

  after(() => {
    if (server) server.close();
    if (db) db.close();
  });

  // ── Requirement 1: Atomic transactions with rollback ──────────────────────

  it('completes onboarding atomically: team, workspace, membership, session all created together', async () => {
    const startRes = await callAs('user-atomic', '/api/onboarding/start', {
      method: 'POST',
      body: JSON.stringify({ userId: 'user-atomic' }),
    });
    assert.strictEqual(startRes.status, 200);
    const { sessionId } = await startRes.json() as any;

    await callAs('user-atomic', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'monitor-selection', data: { monitors: ['sentry'] } }),
    });
    await callAs('user-atomic', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'alert-config', data: { email: 'user@test.com' } }),
    });
    await callAs('user-atomic', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'team-invite', data: { members: [] } }),
    });

    const completeRes = await callAs('user-atomic', `/api/onboarding/${sessionId}/complete`, { method: 'POST' });
    assert.strictEqual(completeRes.status, 200);
    const completeData = await completeRes.json() as any;
    assert.strictEqual(completeData.success, true);
    assert.ok(completeData.teamId);
    assert.ok(completeData.workspaceId);

    // Team exists
    const team = db.exec('SELECT id, owner_id FROM teams WHERE id = ?', [completeData.teamId]);
    assert.strictEqual(team.length, 1);
    assert.strictEqual(team[0].values[0][1], 'user-atomic');

    // Workspace exists
    const workspace = db.exec('SELECT id FROM team_workspaces WHERE id = ? AND team_id = ?', [completeData.workspaceId, completeData.teamId]);
    assert.strictEqual(workspace.length, 1);

    // Membership exists for exact user + team
    const membership = db.exec('SELECT id, user_id, role FROM memberships WHERE team_id = ? AND user_id = ?', [completeData.teamId, 'user-atomic']);
    assert.strictEqual(membership.length, 1);
    assert.strictEqual(membership[0].values[0][1], 'user-atomic');
    assert.strictEqual(membership[0].values[0][2], 'owner');

    // Session is completed and bound to team
    const session = db.exec('SELECT completed_at, created_team_id, team_id FROM onboarding_sessions WHERE id = ?', [sessionId]);
    assert.ok(session[0].values[0][0] !== null, 'completed_at should be set');
    assert.strictEqual(session[0].values[0][1], completeData.teamId);
    assert.strictEqual(session[0].values[0][2], completeData.teamId);
  });

  it('completes onboarding atomically: all five writes succeed together or none at all', async () => {
    const startRes = await callAs('user-atomic-2', '/api/onboarding/start', {
      method: 'POST',
      body: JSON.stringify({ userId: 'user-atomic-2' }),
    });
    assert.strictEqual(startRes.status, 200);
    const { sessionId } = await startRes.json() as any;

    await callAs('user-atomic-2', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'monitor-selection', data: { monitors: ['sentry'] } }),
    });
    await callAs('user-atomic-2', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'alert-config', data: { email: 'user@test.com' } }),
    });
    await callAs('user-atomic-2', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'team-invite', data: { members: [] } }),
    });

    const completeRes = await callAs('user-atomic-2', `/api/onboarding/${sessionId}/complete`, { method: 'POST' });
    assert.strictEqual(completeRes.status, 200);
    const completeData = await completeRes.json() as any;
    assert.strictEqual(completeData.success, true);
    assert.ok(completeData.teamId);
    assert.ok(completeData.workspaceId);
    assert.ok(completeData.completedAt);

    // ── Verify all five artifacts exist together ──
    // 1. Team exists, owned by authenticated user
    const team = db.exec('SELECT id, owner_id FROM teams WHERE id = ?', [completeData.teamId]);
    assert.strictEqual(team.length, 1, 'team must exist');
    assert.strictEqual(team[0].values[0][1], 'user-atomic-2', 'team owner must be authenticated user');

    // 2. Workspace exists, bound to team
    const workspace = db.exec('SELECT id FROM team_workspaces WHERE id = ? AND team_id = ?', [completeData.workspaceId, completeData.teamId]);
    assert.strictEqual(workspace.length, 1, 'workspace must exist');

    // 3. Membership exists for exact authenticated user + team
    const membership = db.exec('SELECT id, user_id, role FROM memberships WHERE team_id = ? AND user_id = ?', [completeData.teamId, 'user-atomic-2']);
    assert.strictEqual(membership.length, 1, 'membership must exist');
    assert.strictEqual(membership[0].values[0][1], 'user-atomic-2', 'membership user_id must match authenticated user');
    assert.strictEqual(membership[0].values[0][2], 'owner', 'membership role must be owner');

    // 4. Session completed and bound to team
    const session = db.exec('SELECT completed_at, created_team_id, team_id FROM onboarding_sessions WHERE id = ?', [sessionId]);
    assert.strictEqual(session.length, 1, 'session must exist');
    assert.ok(session[0].values[0][0] !== null, 'completed_at must be set');
    assert.strictEqual(session[0].values[0][1], completeData.teamId, 'created_team_id must match');
    assert.strictEqual(session[0].values[0][2], completeData.teamId, 'team_id must match');

    // 5. Audit event recorded with correct actor
    const audit = db.exec(
      `SELECT actor_user_id, action, target_team_id, result FROM audit_events
       WHERE actor_user_id = ? AND action = 'onboarding_complete'`,
      ['user-atomic-2']
    );
    assert.strictEqual(audit.length, 1, 'audit event must exist');
    assert.strictEqual(audit[0].values[0][0], 'user-atomic-2', 'audit actor_user_id must match');
    assert.strictEqual(audit[0].values[0][1], 'onboarding_complete', 'audit action must be onboarding_complete');
    assert.strictEqual(audit[0].values[0][2], completeData.teamId, 'audit target_team_id must match');
    assert.strictEqual(audit[0].values[0][3], 'success', 'audit result must be success');
  });

  it('rolls back team-insert slug conflict through handleComplete', async () => {
    // Slug conflict forces INSERT OR IGNORE to skip the team insert.
    // handleComplete detects the missing team and rolls back the entire
    // transaction. Verifies no partial state persists (NOC-422).
    const startRes = await callAs('user-rollback-inject', '/api/onboarding/start', {
      method: 'POST',
      body: JSON.stringify({ userId: 'user-rollback-inject' }),
    });
    assert.strictEqual(startRes.status, 200);
    const { sessionId } = await startRes.json() as any;

    await callAs('user-rollback-inject', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'monitor-selection', data: {} }),
    });
    await callAs('user-rollback-inject', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'alert-config', data: {} }),
    });
    await callAs('user-rollback-inject', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'team-invite', data: { members: [] } }),
    });

    // Pre-insert a team with the slug handleComplete will generate
    const slug = `team-${sessionId.slice(0, 8)}`;
    db.run(
      `INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, 'free')`,
      ['conflict-team-id', 'Conflict Team', slug, 'someone-else']
    );

    const completeRes = await callAs('user-rollback-inject', `/api/onboarding/${sessionId}/complete`, { method: 'POST' });
    assert.strictEqual(completeRes.status, 409, 'slug conflict should return 409');
    const body = await completeRes.json() as any;
    assert.ok(body.error, 'should return error message');
    assert.strictEqual(body.error, 'Team slug conflict, please restart onboarding', 'should return sanitized error message');

    // Verify NO partial records exist - everything was rolled back
    const teams = db.exec('SELECT id FROM teams WHERE owner_id = ?', ['user-rollback-inject']);
    assert.strictEqual(teams.length, 0, 'no team should exist for this user after rollback');

    const workspaces = db.exec('SELECT id FROM team_workspaces WHERE team_id NOT IN (SELECT id FROM teams)');
    assert.strictEqual(workspaces.length, 0, 'no orphaned workspace should exist after rollback');

    const memberships = db.exec('SELECT id FROM memberships WHERE user_id = ?', ['user-rollback-inject']);
    assert.strictEqual(memberships.length, 0, 'no membership should exist after rollback');

    const sessions = db.exec('SELECT completed_at FROM onboarding_sessions WHERE id = ?', [sessionId]);
    assert.strictEqual(sessions[0].values[0][0], null, 'session should not be completed after rollback');

    const auditRows = db.exec('SELECT id FROM audit_events WHERE actor_user_id = ?', ['user-rollback-inject']);
    assert.strictEqual(auditRows.length, 0, 'no audit record should exist after rollback');

    // The conflicting pre-inserted team must be unchanged
    const conflictTeam = db.exec(
      `SELECT id, name, owner_id FROM teams WHERE id = 'conflict-team-id'`
    );
    assert.strictEqual(conflictTeam.length, 1, 'pre-inserted conflict team must still exist');
    assert.strictEqual(conflictTeam[0].values[0][1], 'Conflict Team', 'conflict team name must be unchanged');
    assert.strictEqual(conflictTeam[0].values[0][2], 'someone-else', 'conflict team owner must be unchanged');
  });

  it('database transaction rollback undoes team + workspace writes (direct DB level)', async () => {
    // Directly test that BEGIN IMMEDIATE / ROLLBACK undoes writes at the
    // database level, independent of the HTTP layer (NOC-422).
    const preTeamCount = db.exec('SELECT COUNT(*) FROM teams')[0].values[0][0];
    const preWorkspaceCount = db.exec('SELECT COUNT(*) FROM team_workspaces')[0].values[0][0];

    db.run('BEGIN IMMEDIATE');
    try {
      // Insert team and workspace as handleComplete would
      db.run(
        `INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, 'free')`,
        ['direct-rollback-team', 'Direct Rollback Team', 'direct-rollback-team', 'user-rollback-inject']
      );
      db.run(
        `INSERT INTO team_workspaces (id, team_id) VALUES (?, ?)`,
        ['direct-rollback-workspace', 'direct-rollback-team']
      );
      // Force a failure after team + workspace are inserted
      throw new Error('simulated failure after team + workspace');
    } catch {
      db.run('ROLLBACK');
    }

    // Verify rollback undid both writes
    const afterTeamCount = db.exec('SELECT COUNT(*) FROM teams')[0].values[0][0];
    const afterWorkspaceCount = db.exec('SELECT COUNT(*) FROM team_workspaces')[0].values[0][0];
    assert.strictEqual(afterTeamCount, preTeamCount, 'team count must be unchanged after rollback');
    assert.strictEqual(afterWorkspaceCount, preWorkspaceCount, 'workspace count must be unchanged after rollback');

    // Verify the specific test rows do not exist
    const teamCheck = db.exec("SELECT id FROM teams WHERE id = 'direct-rollback-team'");
    assert.strictEqual(teamCheck.length, 0, 'team must not exist after rollback');
    const workspaceCheck = db.exec("SELECT id FROM team_workspaces WHERE id = 'direct-rollback-workspace'");
    assert.strictEqual(workspaceCheck.length, 0, 'workspace must not exist after rollback');
  });

  // ── Requirement 2: Verify membership exists for exact user + team ────────

  it('verifies membership row matches authenticated user before returning success', async () => {
    const startRes = await callAs('user-membership', '/api/onboarding/start', {
      method: 'POST',
      body: JSON.stringify({ userId: 'user-membership' }),
    });
    const { sessionId } = await startRes.json() as any;

    await callAs('user-membership', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'monitor-selection', data: {} }),
    });
    await callAs('user-membership', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'alert-config', data: {} }),
    });
    await callAs('user-membership', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'team-invite', data: { members: [] } }),
    });

    const completeRes = await callAs('user-membership', `/api/onboarding/${sessionId}/complete`, { method: 'POST' });
    assert.strictEqual(completeRes.status, 200);
    const data = await completeRes.json() as any;

    // Direct DB verification: membership must belong to this exact user
    const membership = db.exec('SELECT user_id, role FROM memberships WHERE team_id = ?', [data.teamId]);
    assert.strictEqual(membership.length, 1);
    assert.strictEqual(membership[0].values[0][0], 'user-membership', 'membership user_id must match authenticated user');
    assert.strictEqual(membership[0].values[0][1], 'owner', 'membership role must be owner');

    // No other user should have a membership on this team
    const otherMemberships = db.exec('SELECT user_id FROM memberships WHERE team_id = ? AND user_id != ?', [data.teamId, 'user-membership']);
    assert.strictEqual(otherMemberships.length, 0, 'no other user memberships on this team');
  });

  // ── Requirement 3: Concurrent and repeated completion ────────────────────

  it('rejects repeated completion with 409 ALREADY_COMPLETED', async () => {
    const startRes = await callAs('user-repeat', '/api/onboarding/start', {
      method: 'POST',
      body: JSON.stringify({ userId: 'user-repeat' }),
    });
    const { sessionId } = await startRes.json() as any;

    await callAs('user-repeat', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'monitor-selection', data: {} }),
    });
    await callAs('user-repeat', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'alert-config', data: {} }),
    });
    await callAs('user-repeat', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'team-invite', data: { members: [] } }),
    });

    const res1 = await callAs('user-repeat', `/api/onboarding/${sessionId}/complete`, { method: 'POST' });
    assert.strictEqual(res1.status, 200);

    const res2 = await callAs('user-repeat', `/api/onboarding/${sessionId}/complete`, { method: 'POST' });
    assert.strictEqual(res2.status, 409, 'second completion should return 409');
    const body2 = await res2.json() as any;
    assert.strictEqual(body2.code, 'ALREADY_COMPLETED', 'retry response should carry ALREADY_COMPLETED code');

    // Exactly one team and one membership must exist
    const teams = db.exec('SELECT id FROM teams WHERE owner_id = ?', ['user-repeat']);
    assert.strictEqual(teams.length, 1, 'only one team should exist for this user');
    const memberships = db.exec('SELECT id FROM memberships WHERE user_id = ?', ['user-repeat']);
    assert.strictEqual(memberships.length, 1, 'only one membership should exist for this user');
  });

  it('serializes concurrent completion requests: only one succeeds', async () => {
    const startRes = await callAs('user-concurrent', '/api/onboarding/start', {
      method: 'POST',
      body: JSON.stringify({ userId: 'user-concurrent' }),
    });
    const { sessionId } = await startRes.json() as any;

    await callAs('user-concurrent', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'monitor-selection', data: {} }),
    });
    await callAs('user-concurrent', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'alert-config', data: {} }),
    });
    await callAs('user-concurrent', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'team-invite', data: { members: [] } }),
    });

    // Fire two completion requests back-to-back (simulating concurrent clients)
    const [res1, res2] = await Promise.all([
      callAs('user-concurrent', `/api/onboarding/${sessionId}/complete`, { method: 'POST' }),
      callAs('user-concurrent', `/api/onboarding/${sessionId}/complete`, { method: 'POST' }),
    ]);

    const statuses = [res1.status, res2.status].sort();
    assert.deepStrictEqual(statuses, [200, 409],
      'one completion must succeed (200), the other must be rejected (409 ALREADY_COMPLETED)');

    // Exactly one team and one membership
    const teams = db.exec('SELECT id FROM teams WHERE owner_id = ?', ['user-concurrent']);
    assert.strictEqual(teams.length, 1, 'only one team must exist after concurrent completion');
    const memberships = db.exec('SELECT id FROM memberships WHERE user_id = ?', ['user-concurrent']);
    assert.strictEqual(memberships.length, 1, 'only one membership must exist after concurrent completion');
  });

  // ── Requirement 4: Cross-user access prevention ─────────────────────────

  it('prevents user B from accessing user A session', async () => {
    const startRes = await callAs('user-cross', '/api/onboarding/start', {
      method: 'POST',
      body: JSON.stringify({ userId: 'user-cross' }),
    });
    const { sessionId } = await startRes.json() as any;

    // User B tries to access user A's session
    const res = await callAs('user-cross-other', `/api/onboarding/${sessionId}/status`);
    assert.strictEqual(res.status, 404, 'cross-user session access must return 404');

    // User B tries to complete user A's session
    const completeRes = await callAs('user-cross-other', `/api/onboarding/${sessionId}/complete`, { method: 'POST' });
    assert.strictEqual(completeRes.status, 404, 'cross-user completion must return 404');

    // Verify no team or membership was created for user-cross-other
    const teams = db.exec('SELECT id FROM teams WHERE owner_id = ?', ['user-cross-other']);
    assert.strictEqual(teams.length, 0, 'cross-user must not create a team');
    const memberships = db.exec('SELECT id FROM memberships WHERE user_id = ?', ['user-cross-other']);
    assert.strictEqual(memberships.length, 0, 'cross-user must not create a membership');
  });

  it('prevents user B from acquiring ownership of user A team', async () => {
    // User A completes onboarding and owns a team
    const startRes = await callAs('user-cross', '/api/onboarding/start', {
      method: 'POST',
      body: JSON.stringify({ userId: 'user-cross' }),
    });
    const { sessionId } = await startRes.json() as any;

    await callAs('user-cross', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'monitor-selection', data: {} }),
    });
    await callAs('user-cross', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'alert-config', data: {} }),
    });
    await callAs('user-cross', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'team-invite', data: { members: [] } }),
    });
    const completeRes = await callAs('user-cross', `/api/onboarding/${sessionId}/complete`, { method: 'POST' });
    assert.strictEqual(completeRes.status, 200);
    const teamId = (await completeRes.json() as any).teamId;

    // User B starts their own onboarding
    const startResB = await callAs('user-cross-other', '/api/onboarding/start', {
      method: 'POST',
      body: JSON.stringify({ userId: 'user-cross-other' }),
    });
    const { sessionId: sessionIdB } = await startResB.json() as any;

    await callAs('user-cross-other', `/api/onboarding/${sessionIdB}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'monitor-selection', data: {} }),
    });
    await callAs('user-cross-other', `/api/onboarding/${sessionIdB}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'alert-config', data: {} }),
    });
    await callAs('user-cross-other', `/api/onboarding/${sessionIdB}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'team-invite', data: { members: [] } }),
    });
    const completeResB = await callAs('user-cross-other', `/api/onboarding/${sessionIdB}/complete`, { method: 'POST' });
    assert.strictEqual(completeResB.status, 200);
    const teamIdB = (await completeResB.json() as any).teamId;

    // Verify teams are different and owned by different users
    assert.notStrictEqual(teamId, teamIdB, 'users must have different teams');
    const teamA = db.exec('SELECT owner_id FROM teams WHERE id = ?', [teamId]);
    const teamB = db.exec('SELECT owner_id FROM teams WHERE id = ?', [teamIdB]);
    assert.strictEqual(teamA[0].values[0][0], 'user-cross');
    assert.strictEqual(teamB[0].values[0][0], 'user-cross-other');

    // Verify memberships are separate
    const memA = db.exec('SELECT user_id FROM memberships WHERE team_id = ?', [teamId]);
    const memB = db.exec('SELECT user_id FROM memberships WHERE team_id = ?', [teamIdB]);
    assert.strictEqual(memA[0].values[0][0], 'user-cross');
    assert.strictEqual(memB[0].values[0][0], 'user-cross-other');
  });

  // ── Requirement 5: Recovery for existing users without membership ───────

  it('recovery: identifies users who own teams but have no membership', async () => {
    // Simulate a pre-fix user: has a team but no membership row
    db.run(`INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, 'free')`,
      ['recovery-team-1', 'Legacy Team', 'legacy-team-4', 'user-recovery']);
    db.run(`INSERT INTO team_workspaces (id, team_id) VALUES (?, ?)`,
      ['recovery-workspace-1', 'recovery-team-1']);
    // Deliberately NO membership row for user-recovery

    // Query: users with teams but no membership
    const orphaned = db.exec(`
      SELECT t.id, t.owner_id FROM teams t
      WHERE NOT EXISTS (SELECT 1 FROM memberships m WHERE m.team_id = t.id AND m.user_id = t.owner_id)
    `);
    assert.ok(orphaned.length > 0, 'should find orphaned teams without memberships');
    // Find recovery-team-1 in the results (may not be first due to other test data)
    const found = orphaned[0].values.some((row: any[]) => row[0] === 'recovery-team-1' && row[1] === 'user-recovery');
    assert.ok(found, 'recovery-team-1 owned by user-recovery must be in orphaned teams');
  });

  it('recovery: creates membership for verified team owner', async () => {
    // Recovery operation: require verified ownership (team.owner_id matches userId)
    // before creating membership. This is auditable — not blind membership creation.
    const userId = 'user-recovery';
    const teamId = 'recovery-team-1';

    // Verify ownership before creating membership
    const team = db.exec('SELECT id, owner_id FROM teams WHERE id = ? AND owner_id = ?', [teamId, userId]);
    assert.strictEqual(team.length, 1, 'team must exist and be owned by the requesting user');

    // Check no membership already exists
    const existing = db.exec('SELECT id FROM memberships WHERE team_id = ? AND user_id = ?', [teamId, userId]);
    assert.strictEqual(existing.length, 0, 'no existing membership for this user + team');

    // Create membership (recovery operation)
    db.run(
      'INSERT INTO memberships (id, team_id, user_id, role, invited_at) VALUES (?, ?, ?, ? , datetime(\'now\'))',
      ['recovery-membership-1', teamId, userId, 'owner']
    );

    // Verify membership now exists
    const membership = db.exec('SELECT id, user_id, role FROM memberships WHERE team_id = ? AND user_id = ?', [teamId, userId]);
    assert.strictEqual(membership.length, 1);
    assert.strictEqual(membership[0].values[0][1], userId);
    assert.strictEqual(membership[0].values[0][2], 'owner');
  });

  it('recovery: does not create duplicate membership if one already exists', async () => {
    const userId = 'user-recovery';
    const teamId = 'recovery-team-1';

    // Membership already exists from previous test
    const existing = db.exec('SELECT id FROM memberships WHERE team_id = ? AND user_id = ?', [teamId, userId]);
    assert.strictEqual(existing.length, 1);

    // INSERT OR IGNORE should not create a duplicate
    db.run(
      'INSERT OR IGNORE INTO memberships (id, team_id, user_id, role, invited_at) VALUES (?, ?, ?, ? , datetime(\'now\'))',
      ['recovery-membership-dupe', teamId, userId, 'owner']
    );

    const count = db.exec('SELECT COUNT(*) FROM memberships WHERE team_id = ? AND user_id = ?', [teamId, userId]);
    assert.strictEqual(count[0].values[0][0], 1, 'still exactly one membership after duplicate insert attempt');
  });

  // ── Requirement 6: Backward-compatible tests from release branch ────────

  it('POST /api/onboarding/:id/complete finalizes session and creates team', async () => {
    const startRes = await callAs('user-complete', '/api/onboarding/start', {
      method: 'POST',
      body: JSON.stringify({ userId: 'user-complete' }),
    });
    const { sessionId } = await startRes.json() as any;

    await callAs('user-complete', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'monitor-selection', data: { monitors: ['sentry'] } }),
    });
    await callAs('user-complete', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'alert-config', data: { email: 'user@test.com' } }),
    });
    await callAs('user-complete', `/api/onboarding/${sessionId}/step`, {
      method: 'POST',
      body: JSON.stringify({ step: 'team-invite', data: { members: [] } }),
    });

    const completeRes = await callAs('user-complete', `/api/onboarding/${sessionId}/complete`, { method: 'POST' });
    const completeData = await completeRes.json() as any;
    assert.strictEqual(completeData.success, true);
    assert.ok(completeData.teamId);
    assert.ok(completeData.workspaceId);
    assert.ok(completeData.completedAt);

    const statusRes = await callAs('user-complete', `/api/onboarding/${sessionId}/status`);
    const statusData = await statusRes.json() as any;
    assert.strictEqual(statusData.session.completed, true);
    assert.strictEqual(statusData.session.createdTeamId, completeData.teamId);

    const team = db.exec('SELECT owner_id FROM teams WHERE id = ?', [completeData.teamId]);
    assert.strictEqual(team[0].values[0][0], 'user-complete');
  });

  it('POST /api/onboarding/:id/complete rejects completion before team-invite step', async () => {
    const startRes = await callAs('user-premature', '/api/onboarding/start', {
      method: 'POST',
      body: JSON.stringify({ userId: 'user-premature' }),
    });
    const { sessionId } = await startRes.json() as any;

    const res = await callAs('user-premature', `/api/onboarding/${sessionId}/complete`, { method: 'POST' });
    assert.strictEqual(res.status, 400);
  });

  it('POST /api/onboarding/:id/complete rejects unknown session', async () => {
    const res = await callAs('user-dupe', '/api/onboarding/nonexistent-id/complete', { method: 'POST' });
    assert.strictEqual(res.status, 404);
  });

  it('POST /api/onboarding/start requires userId', async () => {
    const res = await callAs('user-required', '/api/onboarding/start', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.strictEqual(res.status, 400);
  });

  it('POST /api/onboarding/start refuses a body identity that is not the caller', async () => {
    const res = await callAs('user-required', '/api/onboarding/start', {
      method: 'POST',
      body: JSON.stringify({ userId: 'someone-else' }),
    });
    assert.strictEqual(res.status, 403);
    const rows = db.exec("SELECT COUNT(*) FROM onboarding_sessions WHERE user_id = 'someone-else'");
    assert.strictEqual(rows[0].values[0][0], 0);
  });

  // ── Recovery path tests ──
  it('GET /api/onboarding/recovery/orphaned-teams identifies teams without membership', async () => {
    // Create a team owned by user-recovery-2 but with no membership (simulating pre-fix user)
    db.run(`INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, 'free')`,
      ['recovery-team-5', 'Legacy Team', 'legacy-team-5', 'user-recovery-2']);
    db.run(`INSERT INTO team_workspaces (id, team_id) VALUES (?, ?)`,
      ['recovery-workspace-5', 'recovery-team-5']);
    // Deliberately NO membership row

    const res = await callAs('user-recovery-2', '/api/onboarding/recovery/orphaned-teams', { method: 'GET' });
    assert.strictEqual(res.status, 200);
    const data = await res.json() as any;
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.userId, 'user-recovery-2');
    assert.strictEqual(data.orphanedTeamCount, 1);
    assert.strictEqual(data.teams[0].teamId, 'recovery-team-5');
    assert.strictEqual(data.teams[0].ownerId, 'user-recovery-2');

    // Another user should not see this user's orphaned teams
    const res2 = await callAs('user-cross', '/api/onboarding/recovery/orphaned-teams', { method: 'GET' });
    assert.strictEqual(res2.status, 200);
    const data2 = await res2.json() as any;
    assert.strictEqual(data2.orphanedTeamCount, 0);
  });

  it('GET /api/onboarding/recovery/orphaned-teams requires authentication', async () => {
    const headers = new Headers();
    headers.set('content-type', 'application/json');
    const res = await fetchWithoutAuth(`http://127.0.0.1:${port}/api/onboarding/recovery/orphaned-teams`, {
      method: 'GET',
      headers,
    });
    // Auth middleware returns 401 before reaching the handler
    assert.strictEqual(res.status, 401);
  });

  it('POST /api/onboarding/recovery/claim-membership creates membership for verified owner', async () => {
    // Create a team owned by user-recovery with no membership
    db.run(`INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, 'free')`,
      ['recovery-team-2', 'Legacy Team 2', 'legacy-team-2', 'user-recovery']);
    db.run(`INSERT INTO team_workspaces (id, team_id) VALUES (?, ?)`,
      ['recovery-workspace-2', 'recovery-team-2']);

    const res = await callAs('user-recovery', '/api/onboarding/recovery/claim-membership', {
      method: 'POST',
      body: JSON.stringify({ teamId: 'recovery-team-2' }),
    });
    assert.strictEqual(res.status, 200);
    const data = await res.json() as any;
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.teamId, 'recovery-team-2');
    assert.strictEqual(data.userId, 'user-recovery');
    assert.strictEqual(data.role, 'owner');

    // Verify membership exists in DB
    const membership = db.exec('SELECT id, user_id, role FROM memberships WHERE team_id = ? AND user_id = ?',
      ['recovery-team-2', 'user-recovery']);
    assert.strictEqual(membership.length, 1);
    assert.strictEqual(membership[0].values[0][2], 'owner');
  });

  it('POST /api/onboarding/recovery/claim-membership rejects non-owner', async () => {
    // user-cross tries to claim membership on user-recovery's team
    const res = await callAs('user-cross', '/api/onboarding/recovery/claim-membership', {
      method: 'POST',
      body: JSON.stringify({ teamId: 'recovery-team-2' }),
    });
    assert.strictEqual(res.status, 403);
  });

  it('POST /api/onboarding/recovery/claim-membership rejects missing team', async () => {
    const res = await callAs('user-recovery', '/api/onboarding/recovery/claim-membership', {
      method: 'POST',
      body: JSON.stringify({ teamId: 'nonexistent-team' }),
    });
    assert.strictEqual(res.status, 403);
  });

  it('POST /api/onboarding/recovery/claim-membership does not create duplicate membership', async () => {
    // Membership already exists from previous test
    const res = await callAs('user-recovery', '/api/onboarding/recovery/claim-membership', {
      method: 'POST',
      body: JSON.stringify({ teamId: 'recovery-team-2' }),
    });
    assert.strictEqual(res.status, 409);

    const count = db.exec('SELECT COUNT(*) FROM memberships WHERE team_id = ? AND user_id = ?',
      ['recovery-team-2', 'user-recovery']);
    assert.strictEqual(count[0].values[0][0], 1);
  });

  // ── Recovery auditing tests ─────────────────────────────────────────────

  it('recovery: creates audit_events row with actor, team, action, timestamp', async () => {
    // Create a team owned by user-recovery-audit with no membership
    db.run(`INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, 'free')`,
      ['recovery-audit-team', 'Audit Legacy Team', 'legacy-audit-team', 'user-recovery-audit']);
    db.run(`INSERT INTO team_workspaces (id, team_id) VALUES (?, ?)`,
      ['recovery-audit-workspace', 'recovery-audit-team']);

    const res = await callAs('user-recovery-audit', '/api/onboarding/recovery/claim-membership', {
      method: 'POST',
      body: JSON.stringify({ teamId: 'recovery-audit-team' }),
    });
    assert.strictEqual(res.status, 200);

    // Verify audit_events row was created
    const auditRows = db.exec(
      `SELECT id, actor_user_id, actor_team_id, action, target_team_id, result, details, created_at
       FROM audit_events WHERE actor_user_id = ? AND action = 'recovery_claim_membership'`,
      ['user-recovery-audit']
    );
    assert.strictEqual(auditRows.length, 1, 'audit_events row must be created for recovery');
    const row = auditRows[0].values[0];
    assert.strictEqual(row[1], 'user-recovery-audit', 'actor_user_id must match authenticated user');
    assert.strictEqual(row[2], null, 'actor_team_id should be NULL for recovery');
    assert.strictEqual(row[3], 'recovery_claim_membership', 'action must be recovery_claim_membership');
    assert.strictEqual(row[4], 'recovery-audit-team', 'target_team_id must match the team');
    assert.strictEqual(row[5], 'success', 'result must be success');
    assert.ok(row[6], 'details must be present');
    assert.ok(row[7], 'created_at timestamp must be present');
  });

  it('recovery: forced audit insertion failure rolls back membership and reports failure', async () => {
    // Create a team owned by user-recovery-audit-fail with no membership
    db.run(`INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, 'free')`,
      ['recovery-audit-fail-team', 'Audit Fail Team', 'legacy-audit-fail-team', 'user-recovery-audit-fail']);
    db.run(`INSERT INTO team_workspaces (id, team_id) VALUES (?, ?)`,
      ['recovery-audit-fail-workspace', 'recovery-audit-fail-team']);

    // Inject an audit insertion failure into the isolated test database by
    // adding a trigger that rejects inserts into audit_events. This simulates
    // a disk write failure for the audit table.
    db.run(
      `CREATE TEMP TRIGGER reject_audit_insert
       BEFORE INSERT ON audit_events
       BEGIN
         SELECT RAISE(ABORT, 'audit insert blocked for test');
       END`
    );

    try {
      const res = await callAs('user-recovery-audit-fail', '/api/onboarding/recovery/claim-membership', {
        method: 'POST',
        body: JSON.stringify({ teamId: 'recovery-audit-fail-team' }),
      });
      // The API must report failure, not falsely report recovery success
      assert.strictEqual(res.status, 500, 'failed audit write should return 500');
      const body = await res.json() as any;
      assert.strictEqual(body.code, 'RECOVERY_FAILED', 'should return sanitized error code');

      // Membership must NOT have been created (rolled back due to audit failure)
      const membership = db.exec(
        'SELECT id FROM memberships WHERE team_id = ? AND user_id = ?',
        ['recovery-audit-fail-team', 'user-recovery-audit-fail']
      );
      assert.strictEqual(membership.length, 0, 'membership must not exist after audit failure rollback');

      // Original team must remain unchanged
      const team = db.exec('SELECT id, owner_id FROM teams WHERE id = ?', ['recovery-audit-fail-team']);
      assert.strictEqual(team.length, 1, 'team must still exist');
      assert.strictEqual(team[0].values[0][1], 'user-recovery-audit-fail', 'team owner must be unchanged');
    } finally {
      // Remove the trigger so subsequent tests are not affected
      db.run('DROP TRIGGER IF EXISTS reject_audit_insert');
    }

    // Now verify the real endpoint works on a clean database (no trigger)
    const res2 = await callAs('user-recovery-audit-fail', '/api/onboarding/recovery/claim-membership', {
      method: 'POST',
      body: JSON.stringify({ teamId: 'recovery-audit-fail-team' }),
    });
    assert.strictEqual(res2.status, 200, 'recovery should succeed on clean retry after rollback');

    // Verify membership now exists from the successful API call
    const membershipAfter = db.exec(
      'SELECT id FROM memberships WHERE team_id = ? AND user_id = ?',
      ['recovery-audit-fail-team', 'user-recovery-audit-fail']
    );
    assert.strictEqual(membershipAfter.length, 1, 'membership should exist after successful API recovery');

    // Verify the audit_events row from the successful API call exists
    const auditAfter = db.exec(
      `SELECT id FROM audit_events WHERE actor_user_id = ? AND action = 'recovery_claim_membership' AND target_team_id = ?`,
      ['user-recovery-audit-fail', 'recovery-audit-fail-team']
    );
    assert.ok(auditAfter.length >= 1, 'audit_events row must exist after successful recovery');
  });

  // ── Migration 016 test against existing populated database ──────────────

  it('migration 016 preserves existing rows, ledger, and indexes on populated pre-016 DB', async () => {
    // Import migration runner
    const { runMigrations } = await import('../db/migrations/runner');

    // Create a full database (runs all migrations including 016), then
    // strip out 016 to simulate a pre-016 database snapshot.
    const { createDatabase } = await import('../db/schema');
    const populatedDb = await createDatabase();

    // Insert existing data into tables that exist before migration 016
    populatedDb.run(`INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, 'free')`,
      ['mig-team-1', 'Migration Team', 'mig-team-1', 'user-migration-test']);
    populatedDb.run(`INSERT INTO team_workspaces (id, team_id) VALUES (?, ?)`,
      ['mig-workspace-1', 'mig-team-1']);
    populatedDb.run(`INSERT INTO memberships (id, team_id, user_id, role, invited_at) VALUES (?, ?, ?, 'owner', datetime('now'))`,
      ['mig-membership-1', 'mig-team-1', 'user-migration-test']);
    populatedDb.run(`INSERT INTO onboarding_sessions (id, user_id, current_step, step_data, completed_at, created_team_id, team_id, created_at, updated_at)
      VALUES (?, ?, 'team-invite', '{}', datetime('now'), ?, ?, datetime('now'), datetime('now'))`,
      ['mig-session-1', 'user-migration-test', 'mig-team-1', 'mig-team-1']);

    // Verify audit_events exists before we strip it (confirm we started from post-016 state)
    assert.ok(populatedDb.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='audit_events'").length > 0,
      'database must start with audit_events table');

    // Strip migration 016: drop table, indexes, and ledger entry to simulate pre-016 snapshot
    populatedDb.run('DROP TABLE IF EXISTS audit_events');
    populatedDb.run(`DELETE FROM schema_migrations WHERE migration_id = '016-audit-events'`);

    // Verify pre-016 state: audit_events is gone, ledger has no 016 entry
    assert.strictEqual(
      populatedDb.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='audit_events'").length,
      0,
      'audit_events table must be absent in pre-016 snapshot'
    );
    assert.strictEqual(
      populatedDb.exec("SELECT migration_id FROM schema_migrations WHERE migration_id = '016-audit-events'").length,
      0,
      '016-audit-events must be absent from migration ledger in pre-016 snapshot'
    );

    // Record row counts before migration
    const teamsBefore = populatedDb.exec('SELECT COUNT(*) FROM teams')[0].values[0][0];
    const workspacesBefore = populatedDb.exec('SELECT COUNT(*) FROM team_workspaces')[0].values[0][0];
    const membershipsBefore = populatedDb.exec('SELECT COUNT(*) FROM memberships')[0].values[0][0];
    const sessionsBefore = populatedDb.exec('SELECT COUNT(*) FROM onboarding_sessions')[0].values[0][0];

    // Run migration 016 via the runner (which also records the ledger entry)
    runMigrations(populatedDb);

    // Verify audit_events table was created
    assert.ok(populatedDb.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='audit_events'").length > 0,
      'audit_events table must exist after migration');

    // Verify indexes were created
    const indexes = populatedDb.exec("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='audit_events'");
    assert.ok(indexes[0].values.length >= 3, 'at least 3 indexes must be created on audit_events');

    // Verify migration ledger was updated
    const ledgerEntry = populatedDb.exec("SELECT migration_id FROM schema_migrations WHERE migration_id = '016-audit-events'");
    assert.strictEqual(ledgerEntry.length, 1, '016-audit-events must be recorded in migration ledger');

    // Verify previous rows are preserved
    assert.strictEqual(populatedDb.exec('SELECT COUNT(*) FROM teams')[0].values[0][0], teamsBefore,
      'teams rows must be preserved after migration');
    assert.strictEqual(populatedDb.exec('SELECT COUNT(*) FROM team_workspaces')[0].values[0][0], workspacesBefore,
      'team_workspaces rows must be preserved after migration');
    assert.strictEqual(populatedDb.exec('SELECT COUNT(*) FROM memberships')[0].values[0][0], membershipsBefore,
      'memberships rows must be preserved after migration');
    assert.strictEqual(populatedDb.exec('SELECT COUNT(*) FROM onboarding_sessions')[0].values[0][0], sessionsBefore,
      'onboarding_sessions rows must be preserved after migration');

    // Verify migration is idempotent (running again should be safe - tableExists check returns early)
    runMigrations(populatedDb);
    assert.strictEqual(populatedDb.exec('SELECT COUNT(*) FROM teams')[0].values[0][0], teamsBefore,
      'teams rows must be preserved after re-running migration');

    populatedDb.close();
  });

  // ── Recovery audit durability: persistent DB file, simulated restart ─────

  it('recovery: audit row persists across restart using on-disk database file', async () => {
    // Use Nightlamp's actual persistence mechanism: a file-based database
    const fs = await import('fs');
    const path = await import('path');
    const os = await import('os');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightlamp-durability-'));
    const dbFile = path.join(tempDir, 'nightlamp-test.sqlite');

    try {
      // Create a file-based database using Nightlamp's createDatabase
      const { createDatabase } = await import('../db/schema');
      const fileDb = await createDatabase(dbFile);

      // Insert a user row so the auth middleware can resolve the identity
      fileDb.run(`INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)`,
        ['user-durable', 'user-durable-clerk', 'durable@example.com', 'Durable User']);

      // Insert a team owned by user-durable with no membership (orphaned)
      fileDb.run(`INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, 'free')`,
        ['durable-team-1', 'Durable Team', 'legacy-durable-team-1', 'user-durable']);
      fileDb.run(`INSERT INTO team_workspaces (id, team_id) VALUES (?, ?)`,
        ['durable-workspace-1', 'durable-team-1']);

      // Start an API server against the file-based database
      const { startApiServer } = await import('../api/server');
      const fileServer = startApiServer(fileDb, { port: 0 });
      const addr = fileServer.address() as any;
      const filePort = addr.port;

      function callAsFile(userId: string, apiPath: string, init: any = {}): Promise<Response> {
        const headers = new Headers(init.headers || {});
        headers.set('authorization', 'Bearer ' + createTestToken({ sub: `${userId}-clerk`, email: `${userId}@example.com` }));
        if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
        return fetchWithoutAuth(`http://127.0.0.1:${filePort}${apiPath}`, Object.assign({}, init, { headers }));
      }

      // Write through the application: claim membership via recovery endpoint
      const res = await callAsFile('user-durable', '/api/onboarding/recovery/claim-membership', {
        method: 'POST',
        body: JSON.stringify({ teamId: 'durable-team-1' }),
      });
      assert.strictEqual(res.status, 200, 'recovery claim-membership should succeed');

      // Verify membership and audit records exist before close
      const membershipBefore = fileDb.exec(
        'SELECT id, user_id, role FROM memberships WHERE team_id = ? AND user_id = ?',
        ['durable-team-1', 'user-durable']
      );
      assert.strictEqual(membershipBefore.length, 1, 'membership must exist before close');

      const auditBefore = fileDb.exec(
        `SELECT id, actor_user_id, action, target_team_id, result FROM audit_events
         WHERE actor_user_id = ? AND action = 'recovery_claim_membership'`,
        ['user-durable']
      );
      assert.strictEqual(auditBefore.length, 1, 'audit_events row must exist before close');

      // Close the server and database (simulating process shutdown)
      // Persist to disk first so the data survives restart
      fs.writeFileSync(dbFile, Buffer.from(fileDb.export()));
      fileServer.close();
      fileDb.close();

      // Reopen from the file (simulating process restart / disk read-back)
      const reopenedDb = await createDatabase(dbFile);

      // Read back membership record from disk
      const membershipAfter = reopenedDb.exec(
        'SELECT id, user_id, role FROM memberships WHERE team_id = ? AND user_id = ?',
        ['durable-team-1', 'user-durable']
      );
      assert.strictEqual(membershipAfter.length, 1, 'membership must persist across restart');
      assert.strictEqual(membershipAfter[0].values[0][1], 'user-durable', 'membership user_id must persist');
      assert.strictEqual(membershipAfter[0].values[0][2], 'owner', 'membership role must persist');

      // Read back audit record from disk
      const auditAfter = reopenedDb.exec(
        `SELECT id, actor_user_id, actor_team_id, action, target_team_id, result, details, created_at
         FROM audit_events WHERE actor_user_id = ? AND action = 'recovery_claim_membership'`,
        ['user-durable']
      );
      assert.strictEqual(auditAfter.length, 1, 'audit_events row must persist across restart');
      const row = auditAfter[0].values[0];
      assert.strictEqual(row[1], 'user-durable', 'actor_user_id must persist');
      assert.strictEqual(row[2], null, 'actor_team_id must persist as NULL');
      assert.strictEqual(row[3], 'recovery_claim_membership', 'action must persist');
      assert.strictEqual(row[4], 'durable-team-1', 'target_team_id must persist');
      assert.strictEqual(row[5], 'success', 'result must persist');
      assert.ok(row[6], 'details must persist');
      assert.ok(row[7], 'created_at timestamp must persist');

      reopenedDb.close();
    } finally {
      // Clean up temp directory
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
