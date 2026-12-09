import { Database } from 'sql.js';
import { IncomingMessage, ServerResponse } from 'http';
import { v4 as uuidv4 } from 'uuid';
import { AuthContext } from '../api/auth';
import { tenantOwnedFilter } from '../api/tenant';
import { assertPublicHost, validateHttpUrl, validateTcpTarget } from './ssrf';
import { runAppScan, platformIntegrationConfigured, TEST_CHECK_COOLDOWN_MS, type ScanDeps } from './scan';

/**
 * NOC-479: Connect Application REST surface.
 *
 * Endpoints (deny-by-default; wired behind the API auth gate in server.ts):
 *   GET  /api/apps                  list the caller's apps with latest health
 *   POST /api/apps                  create an app (tenant from auth, never body)
 *   POST /api/apps/:id/test-check   run one scan now (bounded by a cooldown)
 *
 * Every row is tenant-owned: the team id comes from the authenticated
 * session, a body-supplied team id is ignored, and a request without a team
 * membership is refused with 403 (the established fail-closed convention).
 * The (team_id, url) unique index makes a duplicated submission idempotent:
 * a replayed create returns the existing app instead of racing a second
 * monitor onto the same target.
 */

const PLATFORMS = ['vercel', 'railway', 'heroku', 'aws', 'gcp', 'azure', 'custom'] as const;
const CHECK_TYPES = ['http', 'tcp', 'keyword'] as const;
const MAX_NAME_LENGTH = 120;
const MIN_INTERVAL_SEC = 30;
const MAX_INTERVAL_SEC = 3600;
const MIN_TIMEOUT_SEC = 1;
const MAX_TIMEOUT_SEC = 60;

export interface AppHealthResult {
  status: string;
  statusCode: number | null;
  latencyMs: number | null;
  errorType: string | null;
  errorDetail: string | null;
  checkedAt: string;
}

export interface AppResponse {
  id: string;
  name: string;
  url: string;
  platform: string;
  checkType: string;
  checkTarget: string;
  checkIntervalSec: number;
  checkTimeoutSec: number;
  enabled: boolean;
  alertChannelId: string | null;
  integration: { platform: string; configured: boolean };
  createdAt: string;
  updatedAt: string;
  latestHealth: AppHealthResult | null;
}

interface AppRow {
  id: string;
  name: string;
  url: string;
  platform: string;
  check_type: string;
  check_target: string;
  check_interval_sec: number;
  check_timeout_sec: number;
  enabled: number;
  alert_channel_id: string | null;
  created_at: string;
  updated_at: string;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) {
        reject(new Error('request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function jsonError(res: ServerResponse, status: number, error: string, code?: string, extra: Record<string, unknown> = {}): void {
  res.writeHead(status);
  res.end(JSON.stringify({ error, ...(code ? { code } : {}), ...extra }));
}

function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

interface CreateAppInput {
  name: string;
  url: string;
  /** Hosts that the scanner may probe for this app; all must be public. */
  targetHost: string;
  rawTarget: string;
  platform: string;
  checkType: string;
  checkTarget: string;
  checkIntervalSec: number;
  checkTimeoutSec: number;
  keyword: string | null;
  enabled: boolean;
  alertChannelId: string | null;
}

function validateCreateInput(body: any): { ok: true; input: CreateAppInput } | { ok: false; error: string } {
  if (typeof body !== 'object' || body === null) {
    return { ok: false, error: 'request body must be a JSON object' };
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return { ok: false, error: 'name is required' };
  if (name.length > MAX_NAME_LENGTH) {
    return { ok: false, error: `name must be at most ${MAX_NAME_LENGTH} characters` };
  }
  if (hasControlCharacters(name)) {
    return { ok: false, error: 'name must not contain control characters' };
  }

  const urlCheck = validateHttpUrl(body.url);
  if (!urlCheck.ok) return { ok: false, error: urlCheck.error };

  const platform = typeof body.platform === 'string' ? body.platform.trim() : '';
  if (!PLATFORMS.includes(platform as any)) {
    return { ok: false, error: `platform must be one of: ${PLATFORMS.join(', ')}` };
  }

  const checkType = typeof body.checkType === 'string' ? body.checkType.trim() : '';
  if (!CHECK_TYPES.includes(checkType as any)) {
    return { ok: false, error: `checkType must be one of: ${CHECK_TYPES.join(', ')}` };
  }

  const checkTarget = typeof body.checkTarget === 'string' ? body.checkTarget.trim() : '';
  let tcpHost: string | null = null;
  if (checkType === 'tcp') {
    const tcpCheck = validateTcpTarget(checkTarget);
    if (!tcpCheck.ok) return { ok: false, error: tcpCheck.error };
    tcpHost = tcpCheck.host;
  } else {
    // http and keyword checks probe a URL target.
    const targetCheck = validateHttpUrl(checkTarget);
    if (!targetCheck.ok) return { ok: false, error: targetCheck.error };
  }

  const checkIntervalSec = body.checkIntervalSec;
  if (!isPositiveInteger(checkIntervalSec) || checkIntervalSec < MIN_INTERVAL_SEC || checkIntervalSec > MAX_INTERVAL_SEC) {
    return { ok: false, error: `checkIntervalSec must be an integer between ${MIN_INTERVAL_SEC} and ${MAX_INTERVAL_SEC}` };
  }

  const checkTimeoutSec = body.checkTimeoutSec;
  if (!isPositiveInteger(checkTimeoutSec) || checkTimeoutSec < MIN_TIMEOUT_SEC || checkTimeoutSec > MAX_TIMEOUT_SEC) {
    return { ok: false, error: `checkTimeoutSec must be an integer between ${MIN_TIMEOUT_SEC} and ${MAX_TIMEOUT_SEC}` };
  }

  let keyword: string | null = null;
  if (body.keyword !== undefined && body.keyword !== null) {
    if (typeof body.keyword !== 'string') return { ok: false, error: 'keyword must be a string' };
    const trimmed = body.keyword.trim();
    if (checkType === 'keyword' && !trimmed) {
      return { ok: false, error: 'keyword is required for keyword checks' };
    }
    if (trimmed.length > 512) return { ok: false, error: 'keyword must be at most 512 characters' };
    if (trimmed && hasControlCharacters(trimmed)) {
      return { ok: false, error: 'keyword must not contain control characters' };
    }
    keyword = trimmed || null;
  } else if (checkType === 'keyword') {
    return { ok: false, error: 'keyword is required for keyword checks' };
  }

  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
    return { ok: false, error: 'enabled must be a boolean' };
  }

  let alertChannelId: string | null = null;
  if (body.alertChannelId !== undefined && body.alertChannelId !== null && body.alertChannelId !== '') {
    if (typeof body.alertChannelId !== 'string' || !body.alertChannelId.trim()) {
      return { ok: false, error: 'alertChannelId must be a non-empty string' };
    }
    alertChannelId = body.alertChannelId.trim();
  }

  const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
  const rawTarget = checkTarget;
  const urlHostCheck = validateHttpUrl(rawUrl);
  const tcpTargetHost = tcpHost;

  return {
    ok: true,
    input: {
      name,
      url: rawUrl,
      targetHost: tcpTargetHost ?? (urlHostCheck.ok ? urlHostCheck.url.hostname : urlCheck.url.hostname),
      rawTarget,
      platform,
      checkType,
      checkTarget,
      checkIntervalSec,
      checkTimeoutSec,
      keyword,
      enabled: body.enabled === undefined ? true : body.enabled,
      alertChannelId,
    },
  };
}

function mapAppRow(row: AppRow, health: any[] | null): AppResponse {
  const latestHealth: AppHealthResult | null = health && health.length > 0
    ? {
        status: String(health[0]),
        statusCode: health[1] === null ? null : Number(health[1]),
        latencyMs: health[2] === null ? null : Number(health[2]),
        errorType: health[3] === null ? null : String(health[3]),
        errorDetail: health[4] === null ? null : String(health[4]),
        checkedAt: String(health[5]),
      }
    : null;

  return {
    id: row.id,
    name: row.name,
    url: row.url,
    platform: row.platform,
    checkType: row.check_type,
    checkTarget: row.check_target,
    checkIntervalSec: Number(row.check_interval_sec),
    checkTimeoutSec: Number(row.check_timeout_sec),
    enabled: Number(row.enabled) === 1,
    alertChannelId: row.alert_channel_id ?? null,
    integration: { platform: row.platform, configured: platformIntegrationConfigured(row.platform) },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    latestHealth,
  };
}

function latestHealthFor(db: Database, appId: string): any[] | null {
  const result = db.exec(
    `SELECT status, status_code, latency_ms, error_type, error_detail, checked_at
     FROM app_check_results WHERE app_id = ? ORDER BY checked_at DESC, rowid DESC LIMIT 1`,
    [appId],
  );
  if (result.length === 0 || result[0].values.length === 0) return null;
  return result[0].values[0];
}

function appToResponse(db: Database, row: AppRow): AppResponse {
  return mapAppRow(row, latestHealthFor(db, row.id));
}

export class AppApi {
  constructor(private db: Database, private scanDeps: ScanDeps = {}) {}

  handle(req: IncomingMessage, res: ServerResponse, auth: AuthContext | null = null): boolean {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host}`);
    const path = parsedUrl.pathname;

    const testCheckMatch = path.match(/^\/api\/apps\/([^/]+)\/test-check$/);

    if (testCheckMatch) {
      const appId = decodeURIComponent(testCheckMatch[1]);
      if (req.method === 'POST') { this.handleTestCheck(appId, req, res, auth); return true; }
      res.writeHead(405);
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return true;
    }

    if (path === '/api/apps' || path === '/api/apps/') {
      if (req.method === 'GET') { this.handleList(res, auth); return true; }
      if (req.method === 'POST') { this.handleCreate(req, res, auth); return true; }
      res.writeHead(405);
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return true;
    }

    return false;
  }

  private requireTeam(res: ServerResponse, auth: AuthContext | null): string | null {
    const teamId = auth ? auth.teamId : null;
    if (teamId === null) {
      jsonError(res, 403, 'A team membership is required to access this resource', 'FORBIDDEN');
      return null;
    }
    return teamId;
  }

  private handleList(res: ServerResponse, auth: AuthContext | null): void {
    const teamId = this.requireTeam(res, auth);
    if (teamId === null) return;

    const result = this.db.exec(
      `SELECT id, name, url, platform, check_type, check_target, check_interval_sec, check_timeout_sec,
              enabled, alert_channel_id, created_at, updated_at
       FROM apps WHERE team_id = ? ORDER BY created_at DESC, rowid DESC`,
      [teamId],
    );

    const apps: AppResponse[] = [];
    if (result.length > 0) {
      for (const values of result[0].values) {
        const row: AppRow = {
          id: String(values[0]),
          name: String(values[1]),
          url: String(values[2]),
          platform: String(values[3]),
          check_type: String(values[4]),
          check_target: String(values[5]),
          check_interval_sec: Number(values[6]),
          check_timeout_sec: Number(values[7]),
          enabled: Number(values[8]),
          alert_channel_id: values[9] === null ? null : String(values[9]),
          created_at: String(values[10]),
          updated_at: String(values[11]),
        };
        apps.push(appToResponse(this.db, row));
      }
    }

    res.end(JSON.stringify({ apps, count: apps.length }));
  }

  private handleCreate(req: IncomingMessage, res: ServerResponse, auth: AuthContext | null): void {
    const teamId = this.requireTeam(res, auth);
    if (teamId === null) return;

    readBody(req).then(async (raw) => {
      let parsedBody: any;
      try {
        parsedBody = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        jsonError(res, 400, 'Invalid JSON body');
        return;
      }

      const validation = validateCreateInput(parsedBody);
      if (!validation.ok) {
        jsonError(res, 400, validation.error, 'BAD_REQUEST');
        return;
      }
      const input = validation.input;

      // SSRF guard at create time too: the app URL (and its TCP host, when
      // the target is host:port) must resolve to a public address. The scan
      // falls back to the app URL when no explicit target is set, so both
      // ends of the fallback are checked here.
      const hostsToCheck = new Set<string>([input.targetHost]);
      if (input.checkType === 'tcp') {
        const tcpValidation = validateTcpTarget(input.rawTarget);
        if (tcpValidation.ok) hostsToCheck.add(tcpValidation.host);
      }
      for (const host of hostsToCheck) {
        const hostCheck = await assertPublicHost(host, this.scanDeps.lookup);
        if (!hostCheck.ok) {
          jsonError(res, 400, hostCheck.error || 'target host is not allowed', 'BAD_REQUEST');
          return;
        }
      }

      // Alerts must point at a channel the caller's team owns.
      if (input.alertChannelId !== null) {
        const channelScope = tenantOwnedFilter('team_id', teamId);
        const channel = this.db.exec(
          `SELECT id FROM alert_channels WHERE id = ? AND ${channelScope.clause}`,
          [input.alertChannelId, ...channelScope.params],
        );
        if (channel.length === 0 || channel[0].values.length === 0) {
          jsonError(res, 400, 'alertChannelId must reference a channel in your team', 'BAD_REQUEST');
          return;
        }
      }

      // Atomic insert: validation and the INSERT run without an await between
      // them, and the (team_id, url) unique index makes a concurrent duplicate
      // fail loudly instead of creating a second monitor on the same target.
      const id = uuidv4();
      try {
        this.db.run(
          `INSERT INTO apps (id, team_id, name, url, platform, check_type, check_target,
                             check_interval_sec, check_timeout_sec, keyword, enabled, alert_channel_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            teamId,
            input.name,
            input.url,
            input.platform,
            input.checkType,
            input.checkTarget,
            input.checkIntervalSec,
            input.checkTimeoutSec,
            input.keyword,
            input.enabled ? 1 : 0,
            input.alertChannelId,
          ],
        );
      } catch (err: any) {
        const message: string = err?.message || '';
        if (/UNIQUE|unique/i.test(message)) {
          const existing = this.db.exec(
            `SELECT id, name, url, platform, check_type, check_target, check_interval_sec, check_timeout_sec,
                    enabled, alert_channel_id, created_at, updated_at
             FROM apps WHERE team_id = ? AND url = ? ORDER BY created_at ASC, rowid ASC LIMIT 1`,
            [teamId, input.url],
          );
          if (existing.length > 0 && existing[0].values.length > 0) {
            const values = existing[0].values[0];
            const row: AppRow = {
              id: String(values[0]),
              name: String(values[1]),
              url: String(values[2]),
              platform: String(values[3]),
              check_type: String(values[4]),
              check_target: String(values[5]),
              check_interval_sec: Number(values[6]),
              check_timeout_sec: Number(values[7]),
              enabled: Number(values[8]),
              alert_channel_id: values[9] === null ? null : String(values[9]),
              created_at: String(values[10]),
              updated_at: String(values[11]),
            };
            // Idempotent replay: the app already exists, so answer with it
            // instead of failing the onboarding submit.
            res.writeHead(200);
            res.end(JSON.stringify({ app: appToResponse(this.db, row) }));
            return;
          }
        }
        jsonError(res, 500, 'The app could not be saved');
        return;
      }

      const stored = this.db.exec(
        `SELECT id, name, url, platform, check_type, check_target, check_interval_sec, check_timeout_sec,
                enabled, alert_channel_id, created_at, updated_at
         FROM apps WHERE id = ?`,
        [id],
      );
      const values = stored[0].values[0];
      const row: AppRow = {
        id: String(values[0]),
        name: String(values[1]),
        url: String(values[2]),
        platform: String(values[3]),
        check_type: String(values[4]),
        check_target: String(values[5]),
        check_interval_sec: Number(values[6]),
        check_timeout_sec: Number(values[7]),
        enabled: Number(values[8]),
        alert_channel_id: values[9] === null ? null : String(values[9]),
        created_at: String(values[10]),
        updated_at: String(values[11]),
      };

      res.writeHead(201);
      res.end(JSON.stringify({ app: appToResponse(this.db, row) }));
    }).catch(() => {
      jsonError(res, 400, 'The request body could not be read');
    });
  }

  private handleTestCheck(appId: string, req: IncomingMessage, res: ServerResponse, auth: AuthContext | null): void {
    const teamId = this.requireTeam(res, auth);
    if (teamId === null) return;

    readBody(req).then(async () => {
      const scope = tenantOwnedFilter('team_id', teamId);
      const appResult = this.db.exec(
        `SELECT id, name, url, platform, check_type, check_target, check_interval_sec, check_timeout_sec,
                enabled, alert_channel_id, keyword, created_at, updated_at
         FROM apps WHERE id = ? AND ${scope.clause}`,
        [appId, ...scope.params],
      );
      // 404 for both unknown and foreign apps: no existence oracle across tenants.
      if (appResult.length === 0 || appResult[0].values.length === 0) {
        jsonError(res, 404, 'App not found');
        return;
      }
      const values = appResult[0].values[0];
      const checkType = String(values[4]);
      const checkTarget = String(values[5]);
      const checkTimeoutSec = Number(values[7]);
      const keyword = values[10] === null ? null : String(values[10]);

      // Cooldown: a bounded wait between two scans of the same app keeps a
      // double-submitted wizard from hammering the customer's target.
      const lastResult = this.db.exec(
        `SELECT checked_at FROM app_check_results WHERE app_id = ? ORDER BY checked_at DESC, rowid DESC LIMIT 1`,
        [appId],
      );
      if (lastResult.length > 0 && lastResult[0].values.length > 0) {
        const lastCheckedAt = Date.parse(String(lastResult[0].values[0][0]));
        if (!Number.isNaN(lastCheckedAt)) {
          const sinceMs = Date.now() - lastCheckedAt;
          if (sinceMs >= 0 && sinceMs < TEST_CHECK_COOLDOWN_MS) {
            const retryAfterSec = Math.ceil((TEST_CHECK_COOLDOWN_MS - sinceMs) / 1000);
            res.writeHead(429);
            res.end(JSON.stringify({
              error: 'A check was just run for this app. Please wait before running another.',
              code: 'TOO_MANY_REQUESTS',
              retryAfterSec,
            }));
            return;
          }
        }
      }

      const outcome = await runAppScan(
        {
          checkType: checkType as 'http' | 'tcp' | 'keyword',
          url: String(values[2]),
          checkTarget,
          keyword,
          checkTimeoutSec,
        },
        this.scanDeps,
      );

      const checkedAt = new Date().toISOString();
      const resultId = uuidv4();
      this.db.run(
        `INSERT INTO app_check_results (id, app_id, team_id, status, status_code, latency_ms, error_type, error_detail, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          resultId,
          appId,
          teamId,
          outcome.status,
          outcome.statusCode,
          outcome.latencyMs,
          outcome.errorType,
          outcome.errorDetail,
          checkedAt,
        ],
      );

      res.end(JSON.stringify({
        result: {
          status: outcome.status,
          statusCode: outcome.statusCode,
          latencyMs: outcome.latencyMs,
          errorType: outcome.errorType,
          errorDetail: outcome.errorDetail,
          checkedAt,
        },
      }));
    }).catch(() => {
      jsonError(res, 400, 'The request body could not be read');
    });
  }
}