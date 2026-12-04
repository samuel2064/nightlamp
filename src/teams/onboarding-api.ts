import { Database } from 'sql.js';
import { IncomingMessage, ServerResponse } from 'http';
import { v4 as uuidv4 } from 'uuid';
import { AuthContext } from '../api/auth';
import { tenantFilter } from '../api/tenant';

type OnboardingStep = 'app-detection' | 'monitor-selection' | 'alert-config' | 'team-invite';

const STEP_ORDER: OnboardingStep[] = ['app-detection', 'monitor-selection', 'alert-config', 'team-invite'];

const VALID_STEPS = new Set<string>(STEP_ORDER);

// Public error codes returned to callers. Internal error details are logged
// server-side but never leaked in HTTP responses (NOC-422).
function publicError(code: string, message?: string): { error: string; code: string } {
  return { error: message ?? code, code };
}

export class OnboardingApi {
  constructor(private db: Database) {}

  handle(req: IncomingMessage, res: ServerResponse, auth: AuthContext | null = null): boolean {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host}`);
    const path = parsedUrl.pathname;
    const teamId = auth ? auth.teamId : null;
    // Onboarding sessions are personal rows keyed by the authenticated
    // principal; every read and write binds to that identity so one caller
    // can never reach another user's session (NOC-319).
    const userId = auth ? auth.userId : null;

    if (path === '/api/onboarding/start' || path === '/api/onboarding/start/') {
      if (req.method === 'POST') { this.handleStart(req, res, auth, teamId, userId); return true; }
      res.writeHead(405);
      res.end(JSON.stringify(publicError('METHOD_NOT_ALLOWED')));
      return true;
    }

    const sessionMatch = path.match(/^\/api\/onboarding\/([a-zA-Z0-9-]+)(\/.*)?$/);
    if (sessionMatch && !path.startsWith('/api/onboarding/recovery/')) {
      const sessionId = sessionMatch[1];
      const subPath = (sessionMatch[2] || '').replace(/\/+$/, '');

      if (!subPath) {
        res.writeHead(404);
        res.end(JSON.stringify(publicError('NOT_FOUND')));
        return true;
      }

      if (subPath === '/status') {
        if (req.method === 'GET') { this.handleStatus(sessionId, res, teamId, userId); return true; }
        res.writeHead(405);
        res.end(JSON.stringify(publicError('METHOD_NOT_ALLOWED')));
        return true;
      }

      if (subPath === '/step') {
        if (req.method === 'POST') { this.handleStep(req, sessionId, res, teamId, userId); return true; }
        res.writeHead(405);
        res.end(JSON.stringify(publicError('METHOD_NOT_ALLOWED')));
        return true;
      }

      if (subPath === '/complete') {
        if (req.method === 'POST') { this.handleComplete(sessionId, res, teamId, userId); return true; }
        res.writeHead(405);
        res.end(JSON.stringify(publicError('METHOD_NOT_ALLOWED')));
        return true;
      }

      res.writeHead(404);
      res.end(JSON.stringify(publicError('NOT_FOUND')));
      return true;
    }

    // Recovery endpoints for existing users who completed onboarding before
    // the membership fix was deployed (NOC-422).
    if (path === '/api/onboarding/recovery/orphaned-teams' || path === '/api/onboarding/recovery/orphaned-teams/') {
      if (req.method === 'GET') { this.handleRecoveryOrphanedTeams(res, userId); return true; }
      res.writeHead(405);
      res.end(JSON.stringify(publicError('METHOD_NOT_ALLOWED')));
      return true;
    }

    if (path === '/api/onboarding/recovery/claim-membership' || path === '/api/onboarding/recovery/claim-membership/') {
      if (req.method === 'POST') { this.handleRecoveryClaimMembership(req, res, userId); return true; }
      res.writeHead(405);
      res.end(JSON.stringify(publicError('METHOD_NOT_ALLOWED')));
      return true;
    }

    return false;
  }

  // ── Recovery: orphaned teams (users who own teams but have no membership) ──
  private handleRecoveryOrphanedTeams(res: ServerResponse, userId: string | null): void {
    if (!userId) {
      res.writeHead(403);
      res.end(JSON.stringify({ error: 'Authentication required', code: 'FORBIDDEN' }));
      return;
    }

    try {
      // Find teams owned by this user that have no membership row for that user
      const orphaned = this.db.exec(`
        SELECT t.id, t.name, t.slug, t.owner_id, t.created_at
        FROM teams t
        WHERE t.owner_id = ?
          AND NOT EXISTS (
            SELECT 1 FROM memberships m WHERE m.team_id = t.id AND m.user_id = t.owner_id
          )
        ORDER BY t.created_at DESC
      `, [userId]);

      const teams = orphaned.length > 0 ? orphaned[0].values.map((row: any) => ({
        teamId: row[0],
        name: row[1],
        slug: row[2],
        ownerId: row[3],
        createdAt: row[4],
      })) : [];

      res.end(JSON.stringify({
        success: true,
        userId,
        orphanedTeamCount: teams.length,
        teams,
      }));
    } catch (err: any) {
      // Internal diagnostic kept out of the HTTP response (NOC-422).
      res.writeHead(500);
      res.end(JSON.stringify(publicError('INTERNAL_ERROR')));
    }
  }

  // ── Recovery: claim membership for a verified team owner ──
  private handleRecoveryClaimMembership(req: IncomingMessage, res: ServerResponse, userId: string | null): void {
    if (!userId) {
      res.writeHead(403);
      res.end(JSON.stringify({ error: 'Authentication required', code: 'FORBIDDEN' }));
      return;
    }

    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const { teamId } = JSON.parse(body);
        if (!teamId || typeof teamId !== 'string') {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'teamId is required' }));
          return;
        }

        this.db.run('BEGIN IMMEDIATE');

        try {
          // Verify ownership: the team must exist and be owned by this exact user
          const team = this.db.exec(
            'SELECT id, owner_id FROM teams WHERE id = ? AND owner_id = ?',
            [teamId, userId]
          );
          if (team.length === 0 || team[0].values.length === 0) {
            this.db.run('ROLLBACK');
            res.writeHead(403);
            res.end(JSON.stringify({ error: 'Team not found or not owned by you', code: 'FORBIDDEN' }));
            return;
          }

          // Check no membership already exists
          const existing = this.db.exec(
            'SELECT id FROM memberships WHERE team_id = ? AND user_id = ?',
            [teamId, userId]
          );
          if (existing.length > 0 && existing[0].values.length > 0) {
            this.db.run('ROLLBACK');
            res.writeHead(409);
            res.end(JSON.stringify({ error: 'Membership already exists', code: 'ALREADY_MEMBER' }));
            return;
          }

          // Create the membership (auditable recovery operation)
          const membershipId = uuidv4();
          this.db.run(
            'INSERT INTO memberships (id, team_id, user_id, role, invited_at) VALUES (?, ?, ?, ? , datetime(\'now\'))',
            [membershipId, teamId, userId, 'owner']
          );

          // Write the audit record inside the same transaction so a failed
          // audit write rolls back the entire recovery (NOC-422).
          const auditId = uuidv4();
          this.db.run(
            `INSERT INTO audit_events (id, actor_user_id, actor_team_id, action, target_team_id, result, details)
             VALUES (?, ?, NULL, 'recovery_claim_membership', ?, 'success', ?)`,
            [auditId, userId, teamId, JSON.stringify({ membershipId, role: 'owner' })]
          );

          // Verify the insert succeeded
          const verify = this.db.exec(
            'SELECT id, user_id, role FROM memberships WHERE id = ?',
            [membershipId]
          );
          if (verify.length === 0 || verify[0].values.length === 0) {
            this.db.run('ROLLBACK');
            res.writeHead(500);
            res.end(JSON.stringify({ error: 'Membership could not be created', code: 'MEMBERSHIP_CREATE_FAILED' }));
            return;
          }

          this.db.run('COMMIT');

          res.end(JSON.stringify({
            success: true,
            membershipId,
            teamId,
            userId,
            role: 'owner',
            recoveredAt: new Date().toISOString(),
          }));
        } catch (err: any) {
              try { this.db.run('ROLLBACK'); } catch { /* rollback may already be in progress */ }
              // Internal diagnostic kept out of the HTTP response (NOC-422).
              res.writeHead(500);
              res.end(JSON.stringify(publicError('RECOVERY_FAILED')));
            }
          } catch (err: any) {
            if (err.message && err.message.includes('UNIQUE')) {
              res.writeHead(409);
              res.end(JSON.stringify(publicError('ALREADY_MEMBER', 'Membership already exists')));
              return;
            }
            // Internal diagnostic kept out of the HTTP response (NOC-422).
            res.writeHead(500);
            res.end(JSON.stringify(publicError('RECOVERY_FAILED')));
      }
    });
  }

  private handleStart(req: IncomingMessage, res: ServerResponse, auth: AuthContext | null, teamId: string | null, userId: string | null): void {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const { userId: requestedUserId } = JSON.parse(body);
        if (!requestedUserId) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'userId is required' }));
          return;
        }
        // The session identity comes from the verified token, never from the
        // request body: a body-supplied identity can only describe the caller.
        if (!userId || requestedUserId !== userId) {
          res.writeHead(403);
          res.end(JSON.stringify({ error: 'Onboarding identity is resolved from authentication', code: 'FORBIDDEN' }));
          return;
        }

        const scope = tenantFilter('team_id', teamId);
        const existing = this.db.exec(
          `SELECT id, current_step FROM onboarding_sessions WHERE user_id = ? AND ${scope.clause} AND completed_at IS NULL ORDER BY created_at DESC LIMIT 1`,
          [userId, ...scope.params]
        );
        if (existing.length > 0 && existing[0].values.length > 0) {
          const row = existing[0].values[0];
          res.end(JSON.stringify({
            success: true,
            sessionId: row[0],
            currentStep: row[1],
            resumed: true,
          }));
          return;
        }

        const id = uuidv4();
        this.db.run(
          `INSERT INTO onboarding_sessions (id, user_id, current_step, step_data, team_id) VALUES (?, ?, 'app-detection', '{}', ?)`,
          [id, userId, teamId]
        );

        res.end(JSON.stringify({
          success: true,
          sessionId: id,
          userId,
          currentStep: 'app-detection',
          resumed: false,
        }));
      } catch (err: any) {
          // Internal diagnostic kept out of the HTTP response (NOC-422).
          res.writeHead(400);
          res.end(JSON.stringify(publicError('START_FAILED')));
      }
    });
  }

  private handleStatus(sessionId: string, res: ServerResponse, teamId: string | null, userId: string | null): void {
    const scope = tenantFilter('team_id', teamId);
    const result = this.db.exec(
      `SELECT id, user_id, current_step, step_data, completed_at, created_team_id, created_at, updated_at FROM onboarding_sessions WHERE id = ? AND user_id = ? AND ${scope.clause}`,
      [sessionId, userId, ...scope.params]
    );

    if (result.length === 0 || result[0].values.length === 0) {
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'Session not found' }));
      return;
    }

    const row = result[0].values[0];
    const completedAt = row[4] as string | null;

    res.end(JSON.stringify({
      session: {
        id: row[0],
        userId: row[1],
        currentStep: row[2],
        stepData: JSON.parse(row[3] as string),
        completed: completedAt !== null,
        completedAt: completedAt,
        createdTeamId: row[5],
        createdAt: row[6],
        updatedAt: row[7],
      },
    }));
  }

  private handleStep(req: IncomingMessage, sessionId: string, res: ServerResponse, teamId: string | null, userId: string | null): void {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const scope = tenantFilter('team_id', teamId);
        const sessionResult = this.db.exec(
          `SELECT id, current_step, completed_at FROM onboarding_sessions WHERE id = ? AND user_id = ? AND ${scope.clause}`,
          [sessionId, userId, ...scope.params]
        );

        if (sessionResult.length === 0 || sessionResult[0].values.length === 0) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'Session not found' }));
          return;
        }

        const row = sessionResult[0].values[0];
        const currentStep = row[1] as OnboardingStep;
        const completedAt = row[2] as string | null;

        if (completedAt !== null) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Session already completed' }));
          return;
        }

        const { step, data } = JSON.parse(body);
        if (!step) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'step is required' }));
          return;
        }

        if (!VALID_STEPS.has(step)) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: `Invalid step. Must be one of: ${STEP_ORDER.join(', ')}` }));
          return;
        }

        const currentIndex = STEP_ORDER.indexOf(currentStep);
        const targetIndex = STEP_ORDER.indexOf(step);

        if (targetIndex !== currentIndex + 1) {
          res.writeHead(400);
          res.end(JSON.stringify({
            error: `Step out of order. Current step is '${currentStep}', expected next step is '${STEP_ORDER[currentIndex + 1]}'`,
            currentStep,
            expectedNextStep: STEP_ORDER[currentIndex + 1],
          }));
          return;
        }

        const existingData = this.db.exec(
          `SELECT step_data FROM onboarding_sessions WHERE id = ? AND ${scope.clause}`,
          [sessionId, ...scope.params]
        );
        const currentData = existingData.length > 0 && existingData[0].values.length > 0
          ? JSON.parse(existingData[0].values[0][0] as string)
          : {};

        currentData[step] = data || {};

        this.db.run(
          `UPDATE onboarding_sessions SET current_step = ?, step_data = ?, updated_at = datetime('now') WHERE id = ? AND ${scope.clause}`,
          [step, JSON.stringify(currentData), sessionId, ...scope.params]
        );

        res.end(JSON.stringify({
          success: true,
          sessionId,
          previousStep: currentStep,
          currentStep: step,
          isLastStep: step === 'team-invite',
        }));
      } catch (err: any) {
          // Internal diagnostic kept out of the HTTP response (NOC-422).
          res.writeHead(400);
          res.end(JSON.stringify(publicError('STEP_FAILED')));
      }
    });
  }

  private handleComplete(sessionId: string, res: ServerResponse, teamId: string | null, userId: string | null): void {
    try {
      const scope = tenantFilter('team_id', teamId);

      // Acquire a write lock up front so concurrent completion requests for the
      // same session are serialized, not interleaved (NOC-422).
      this.db.run('BEGIN IMMEDIATE');

      try {
        // Re-read inside the transaction: another completion may have landed
        // while we waited for the lock.
        const sessionResult = this.db.exec(
          `SELECT id, current_step, completed_at FROM onboarding_sessions WHERE id = ? AND user_id = ? AND ${scope.clause}`,
          [sessionId, userId, ...scope.params]
        );

        if (sessionResult.length === 0 || sessionResult[0].values.length === 0) {
          this.db.run('ROLLBACK');
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'Session not found' }));
          return;
        }

        const row = sessionResult[0].values[0];
        const currentStep = row[1] as OnboardingStep;
        const completedAt = row[2] as string | null;

        if (completedAt !== null) {
          this.db.run('ROLLBACK');
          res.writeHead(409);
          res.end(JSON.stringify({ error: 'Session already completed', code: 'ALREADY_COMPLETED' }));
          return;
        }

        if (currentStep !== 'team-invite') {
          this.db.run('ROLLBACK');
          res.writeHead(400);
          res.end(JSON.stringify({
            error: `Cannot complete session at step '${currentStep}'. Must be at 'team-invite' step first.`,
            currentStep,
          }));
          return;
        }

        const newTeamId = uuidv4();
        const workspaceId = uuidv4();
        const membershipId = uuidv4();

        // The completed session creates a team owned by the authenticated principal.
        // INSERT OR IGNORE on slug prevents duplicate teams from concurrent completions.
        const slug = `team-${sessionId.slice(0, 8)}`;
        this.db.run(
          `INSERT OR IGNORE INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, 'free')`,
          [newTeamId, `Team-${slug.slice(5)}`, slug, userId]
        );

        // Verify the team was actually inserted (not ignored due to slug conflict).
        const teamCheck = this.db.exec(`SELECT id FROM teams WHERE id = ?`, [newTeamId]);
        if (teamCheck.length === 0 || teamCheck[0].values.length === 0) {
          this.db.run('ROLLBACK');
          res.writeHead(409);
          res.end(JSON.stringify({ error: 'Team slug conflict, please restart onboarding' }));
          return;
        }

        this.db.run(
          'INSERT INTO team_workspaces (id, team_id) VALUES (?, ?)',
          [workspaceId, newTeamId]
        );

        // The membership row is what the tenant scope helpers and the role gates
        // read: without it a fresh customer owns nothing usable (NOC-320).
        this.db.run(
          `INSERT OR IGNORE INTO memberships (id, team_id, user_id, role, invited_at) VALUES (?, ?, ?, 'owner', datetime('now'))`,
          [membershipId, newTeamId, userId]
        );

        // Verify the membership was actually inserted for this exact user + team.
        const membershipCheck = this.db.exec(
          `SELECT id, user_id, role FROM memberships WHERE team_id = ? AND user_id = ?`,
          [newTeamId, userId]
        );
        if (membershipCheck.length === 0 || membershipCheck[0].values.length === 0) {
          this.db.run('ROLLBACK');
          res.writeHead(500);
          res.end(JSON.stringify({ error: 'Membership could not be created', code: 'MEMBERSHIP_CREATE_FAILED' }));
          return;
        }

        const membershipRow = membershipCheck[0].values[0];
        if (membershipRow[1] !== userId || membershipRow[2] !== 'owner') {
          this.db.run('ROLLBACK');
          res.writeHead(500);
          res.end(JSON.stringify({ error: 'Membership identity mismatch', code: 'MEMBERSHIP_IDENTITY_MISMATCH' }));
          return;
        }

        // Write the audit record inside the same transaction (NOC-422).
        const auditId = uuidv4();
        this.db.run(
          `INSERT INTO audit_events (id, actor_user_id, actor_team_id, action, target_team_id, result, details)
           VALUES (?, ?, NULL, 'onboarding_complete', ?, 'success', ?)`,
          [auditId, userId, newTeamId, JSON.stringify({ teamId: newTeamId, workspaceId, role: 'owner' })]
        );

        // Bind the session to the team it created and mark it complete.
        const updateResult = this.db.run(
          `UPDATE onboarding_sessions SET completed_at = datetime('now'), created_team_id = ?, team_id = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ? AND ${scope.clause}`,
          [newTeamId, newTeamId, sessionId, userId, ...scope.params]
        );

        const rowsChanged = this.db.getRowsModified();
        if (rowsChanged === 0) {
          this.db.run('ROLLBACK');
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'Session not found or already completed' }));
          return;
        }

        this.db.run('COMMIT');

        res.end(JSON.stringify({
          success: true,
          sessionId,
          teamId: newTeamId,
          workspaceId,
          completedAt: new Date().toISOString(),
        }));
      } catch (err: any) {
          try { this.db.run('ROLLBACK'); } catch { /* rollback may already be in progress */ }
          // Internal diagnostic kept out of the HTTP response (NOC-422).
          res.writeHead(500);
          res.end(JSON.stringify(publicError('COMPLETION_FAILED')));
        }
      } catch (err: any) {
        if (err.message && err.message.includes('UNIQUE')) {
          res.writeHead(409);
          res.end(JSON.stringify(publicError('TEAM_SLUG_CONFLICT', 'Team slug conflict, please restart onboarding')));
          return;
        }
        // Internal diagnostic kept out of the HTTP response (NOC-422).
        res.writeHead(500);
        res.end(JSON.stringify(publicError('COMPLETION_FAILED')));
    }
  }
}
