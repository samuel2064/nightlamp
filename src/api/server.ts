import * as http from 'http';
import { ServerResponse } from 'http';
import { Database } from 'sql.js';
import { BillingApi } from '../billing/billing-api';
import { StripeClient } from '../billing/stripe-client';
import { runRemediation, getRemediationLogs, getRemediationRuns, approveRun, rejectRun, retryRun, listPolicies, updatePolicy } from '../remediation/engine';
import { getOrCreatePlaybookEntry } from '../playbook';
import { FailureType, classifyFailure } from '../classifier';
import { matchPlaybookEntries, getCorrelatedPatterns } from '../playbook/matcher';
import { PerfApi } from '../performance/perf-api';
import { ApiLatencyTracker, ApiCache, cacheKey } from '../performance/api-latency';
import { handleClerkWebhook } from '../webhooks/clerk';
import * as fs from 'fs';
import * as nodePath from 'path';
import { v4 as uuidv4 } from 'uuid';
import { buildAuthorizeUrl, exchangeCodeForToken, refreshAccessToken, postThread, verifyCredentials, parseLaunchThread, XConfig } from '../connectors/x';
import { TeamApi } from '../teams/team-api';
import { OnboardingApi } from '../teams/onboarding-api';
import { PlaybookBuilderApi } from '../playbook/playbook-builder-api';
import { NotificationApi } from '../notifications';
import { ReportsApi } from '../reports';
import { AppsApi, AppsApiDeps } from '../apps';
import { AnalyticsApi } from '../analytics';
import {
  assertTargetAllowed,
  runEndpointCheck,
  type EndpointCheckConfig,
  type EndpointCheckDeps,
  type EndpointCheckResult,
  type EndpointCheckType,
} from '../engine/endpoint-check';
import { defaultHostResolver, defaultTargetPolicy, HostResolver } from '../engine/outbound-safety';
import { getPolicyForSeverity, getOnCallAt, ESCALATION_POLICIES, buildSelfMonitorDashboard, computeErrorBudgetStatus, SELF_MONITOR_DEFAULTS, evaluateAndNotify } from '../alerting';
import { nodeHTTPRequestHandler } from '@trpc/server/adapters/node-http';
import { handleSSERequest } from './sse';
import { createPlaybookEngine } from '../playbook/engine';
import { appRouter, createTRPCContextFromNodeRequest } from './trpc';
import { ApiAuthError, AuthContext, TeamRole, assertTeamMembership, authenticateRequestAsync, requireRole, extractBearerToken } from './auth';
import { tenantFilter, tenantOwnedFilter, rowBelongsToTenant, rowBelongsToScope, scopedTenantFilter, requireChannelOwnership } from './tenant';
import { getBootId, describeActiveStorageMode, getDatabaseConfig, getSqliteDatabasePath, isPathOnPersistentMount, getPersistentMountPath, type PersistenceStatus } from '../db';
import { getPersistenceControllerForDatabase } from '../db/persistence';
import { resolveMountIdentity, resolveBuildIdentity, type MountIdentity } from '../db/mount-identity';
import { checkDurableFile, durableDatabasePath, InvalidMarkerError } from '../db/durable-check';

export interface ApiConfig {
  port: number;
  stripeClient?: StripeClient;
  stripeWebhookSecret?: string;
  baseUrl?: string;
  /**
   * Outbound dependencies for the monitored application check path.
   *
   * Provided by the tests to inject a resolver and a policy that permit the
   * local targets a closed suite uses, so the suite stays hermetic and never
   * reaches the network. Production leaves it unset and takes the real policy.
   */
  appsApiDeps?: AppsApiDeps;
  /**
   * Host resolver for outbound DNS validation. Tests inject a mock resolver
   * to avoid live DNS lookups and keep the suite hermetic.
   */
  hostResolver?: HostResolver;
  /**
   * Live status of the bounded persistence flush (NOC-416), reported on
   * `/api/health` so the operator can read the RPO instead of assuming it.
   * Absent when the process runs the API without a persistence controller.
   */
  getPersistenceStatus?: () => PersistenceStatus | undefined;
  /**
   * Strict durability (NOC-427) - an **override** of the flush the
   * acknowledgement gate calls before it lets a mutating request answer. It
   * writes the database image to the file and reports whether it landed, so an
   * HTTP 2xx means the write is in the file. When it answers false the
   * acknowledgement is refused with HTTP 500 `PERSISTENCE_FAILED` - an
   * acknowledged write that is not in the file is the failure this route
   * exists to prevent. Left unset in production: the gate then resolves the
   * controller this process created for the `db` it was started with
   * (`getPersistenceControllerForDatabase`), and when there is none the
   * acknowledgement is left as it was.
   */
  flushBeforeAck?: () => boolean;
}

interface EndpointRule {
  path: string;
  method?: string;
  exact?: boolean;
}

const PUBLIC_ENDPOINTS: EndpointRule[] = [
  { path: '/api/health', exact: true },
  // The durability probe a deploy gate reads (NOC-432). It is exact-matched like
  // the other health facts: without the flag the path would fall through to the
  // auth gate and answer 401, and a gate running without a credential has to be
  // able to reach it.
  { path: '/api/health/durability-check', method: 'GET', exact: true },
  { path: '/api/performance/latency', exact: true },
  { path: '/api/leads', method: 'POST', exact: true },
  { path: '/api/webhooks/clerk', method: 'POST', exact: true },
  { path: '/api/billing/webhook', method: 'POST', exact: true },
  { path: '/api/x/auth', exact: true },
  { path: '/api/x/callback', exact: true },
];

const PUBLIC_PATH_PATTERNS: RegExp[] = [
  /^\/api\/invitations\/[^/]+$/,
];

const ADMIN_ENDPOINTS: EndpointRule[] = [
  { path: '/api/remediation/approve', method: 'POST' },
  { path: '/api/remediation/reject', method: 'POST' },
  { path: '/api/remediation/retry', method: 'POST' },
  { path: '/api/remediation/policies', method: 'POST' },
  { path: '/api/alerting/channels', method: 'POST' },
  { path: '/api/alerting/channels', method: 'PUT' },
  { path: '/api/alerting/channels', method: 'DELETE' },
  { path: '/api/alerting/rules', method: 'POST' },
  { path: '/api/alerting/rules', method: 'PUT' },
  { path: '/api/alerting/rules', method: 'DELETE' },
  { path: '/api/x/post', method: 'POST' },
  { path: '/api/x/schedule', method: 'POST' },
  { path: '/api/x/schedule-thread', method: 'POST' },
  { path: '/api/playbook/remediate', method: 'POST' },
];

function normalizePath(path: string): string {
  const normalized = path.replace(/\/+$/, '');
  return normalized || '/';
}

/**
 * NOC-427: monotone count of every mutation executed against the shared sql.js
 * image. The API layer writes with `db.run` (all 97 measured request-serving
 * mutation sites, including the `PRAGMA` session-state toggles and the
 * variable-SQL updates) and reads with `db.exec`, so one observation point
 * covers the whole acknowledged surface - helper modules whose acknowledgement
 * is emitted by the caller included - without a per-route list.
 */
let imageMutationCount = 0;
const instrumentedDatabases = new WeakSet<object>();

function instrumentImageMutations(db: Database): void {
  if (instrumentedDatabases.has(db)) return;
  instrumentedDatabases.add(db);
  const delegated = db.run.bind(db);
  (db as any).run = (...args: any[]): any => {
    imageMutationCount += 1;
    return (delegated as any)(...args);
  };
}

/**
 * NOC-427: the flush the acknowledgement gate calls. The controller this
 * process created for `db` is preferred so the gate needs no wiring in
 * `src/index.ts`; an explicit `flushBeforeAck` override still wins (tests use
 * it), and a process with no controller leaves every acknowledgement as it was.
 */
function resolveFlushBeforeAck(db: Database, override?: () => boolean): (() => boolean) | undefined {
  if (override) return override;
  const controller = getPersistenceControllerForDatabase(db);
  if (!controller) return undefined;
  return () => controller.flush({ deriveFileFact: true });
}

/**
 * NOC-427: installs the acknowledgement gate on one response, in the shared
 * dispatcher and before routing, so a route that emits its head from another
 * module (`/api/realtime` writes it in `src/api/sse.ts`) is still covered.
 *
 * Every way a response can put a success status on the wire is an
 * acknowledgement point: `res.writeHead(2xx)`, `res.flushHeaders()`, the first
 * `res.write()` (in Node a write with no preceding head sends the 200 head with
 * the first chunk) and `res.end(body)`. The first one that reaches the wire
 * decides the request - a request that acknowledged no mutation has nothing to
 * flush, and a non-2xx answer is not an acknowledgement of a write even when the
 * request mutated the image on its way to the refusal. On a flush failure the
 * gate writes the 500 itself and suppresses the route's own writes, so a client
 * never sees a success body for a write that is not in the file, and a route
 * that keeps writing to the refused response (the SSE frames) cannot take the
 * process down with `ERR_STREAM_WRITE_AFTER_END`.
 *
 * Exported for the acknowledgement-contract tests: the tree has no route that
 * answers with an implicit head, so the contract's coverage of `write` and
 * `flushHeaders` is measured on the gate itself rather than left to a route that
 * would have to be invented to prove it.
 */
export function installAcknowledgementGate(
  res: ServerResponse,
  mutationBaseline: number,
  flushBeforeAck: (() => boolean) | undefined,
): void {
  const delegatedWriteHead = res.writeHead.bind(res);
  const delegatedFlushHeaders = res.flushHeaders.bind(res);
  const delegatedWrite = res.write.bind(res);
  const delegatedEnd = res.end.bind(res);
  // `committed` freezes the request's verdict, `acknowledged` records that the
  // committed status was a success, and `refused` marks a refusal already sent.
  let committed = false;
  let acknowledged = false;
  let refused = false;

  const refuseAcknowledgement = (): void => {
    refused = true;
    try {
      delegatedWriteHead(500, { 'Content-Type': 'application/json' });
    } catch {
      // The head was already committed by the route before the flush ran.
    }
    try {
      delegatedEnd(JSON.stringify({ error: 'persistence failed', code: 'PERSISTENCE_FAILED' }));
    } catch {
      // The body was already committed; the status is the refusal.
    }
  };

  const commit = (statusCode: number): void => {
    if (committed) return;
    committed = true;
    if (imageMutationCount <= mutationBaseline) return;
    if (statusCode < 200 || statusCode >= 300) return;
    acknowledged = true;
    if (!flushBeforeAck) return;
    if (flushBeforeAck()) return;
    refuseAcknowledgement();
  };

  (res as any).writeHead = (statusCode: any, ...rest: any[]): any => {
    if (refused) return res;
    if (!committed) {
      commit(typeof statusCode === 'number' ? statusCode : 200);
    }
    if (refused) return res;
    return (delegatedWriteHead as any)(statusCode, ...rest);
  };

  (res as any).flushHeaders = (...args: any[]): any => {
    if (refused) return res;
    if (!committed) {
      // `flushHeaders()` puts the head on the wire without a status of its own,
      // so the route's status code is what the client is about to read.
      commit(typeof res.statusCode === 'number' ? res.statusCode : 200);
    }
    if (refused) return res;
    return (delegatedFlushHeaders as any)(...args);
  };

  (res as any).write = (...args: any[]): any => {
    if (refused) return true;
    if (!committed) {
      // A write with no preceding head sends the 200 head with the first chunk,
      // so this is the acknowledgement point on the implicit-head path.
      commit(200);
    }
    if (refused) return true;
    return (delegatedWrite as any)(...args);
  };

  (res as any).end = (...args: any[]): any => {
    if (refused) return res;
    if (!committed) {
      // `res.end()` with no preceding head commits the default 200.
      commit(200);
    }
    if (refused) return res;
    return (delegatedEnd as any)(...args);
  };
}

/**
 * Outbound dependencies for the monitored application check path.
 *
 * Both the safety policy and the resolver are taken from
 * `src/engine/outbound-safety.ts` and `src/engine/endpoint-check.ts`, so every
 * client-controlled destination goes through the same private, loopback,
 * link-local and metadata rejection as the rest of the outbound surface. The
 * resolver is injected by the tests, which keeps the suite hermetic (NOC-303
 * blocker 10).
 */
function buildAppsApiDeps(): AppsApiDeps {
  const endpointDeps: EndpointCheckDeps = {
    resolver: defaultHostResolver,
    policy: defaultTargetPolicy,
  };

  return {
    assertTargetAllowed: (target: string, checkType: EndpointCheckType) => assertTargetAllowed(target, checkType),
    runCheck: (config: EndpointCheckConfig) => runEndpointCheck(config),
    endpointDeps,
  };
}

const TEAM_ADMIN_ROLES: TeamRole[] = ['owner', 'admin'];

function requiresTeamAdmin(subPath: string, method: string | undefined): boolean {
  const normalized = subPath.replace(/\/+$/, '');
  if (normalized === '') return method === 'PATCH' || method === 'DELETE';
  if (normalized === '/members') return method === 'POST';
  if (/^\/members\/[^/]+$/.test(normalized)) return method === 'PATCH' || method === 'DELETE';
  if (normalized === '/invitations') return method === 'POST';
  return false;
}

function matchesEndpoint(path: string, method: string | undefined, rules: EndpointRule[]): boolean {
  const normalized = normalizePath(path);
  return rules.some((rule) => {
    const rulePath = normalizePath(rule.path);
    const prefix = rulePath + '/';
    const pathMatches = rule.exact
      ? normalized === rulePath
      : normalized === rulePath || normalized.startsWith(prefix);
    const methodMatches = !rule.method || rule.method === method;
    return pathMatches && methodMatches;
  });
}

function isPublicEndpoint(path: string, method: string | undefined): boolean {
  if (PUBLIC_PATH_PATTERNS.some((pattern) => pattern.test(normalizePath(path)))) return true;
  return matchesEndpoint(path, method, PUBLIC_ENDPOINTS);
}

/**
 * Guard for resources that are always owned by a tenant.
 *
 * The monitoring tables have no owner column, so a signed-in user without a
 * team membership has no rows of its own. Those routes fail closed with 403
 * instead of answering with the unscoped bucket that every personal identity
 * shares (NOC-319).
 */
function requireTenantScope(res: ServerResponse, teamId: string | null): boolean {
  if (teamId !== null) return true;
  res.writeHead(403);
  res.end(JSON.stringify({
    error: 'A team membership is required to access this resource',
    code: 'FORBIDDEN',
  }));
  return false;
}

function buildEventsPayload(db: Database, params: URLSearchParams, teamId: string | null): { events: any[]; count: number; limit: number; offset: number } {
  const limit = Math.min(parseInt(params.get('limit') || '50', 10), 200);
  const offset = parseInt(params.get('offset') || '0', 10);
  const type = params.get('type') || '';
  const severity = params.get('severity') || '';
  const tenantScope = tenantOwnedFilter('team_id', teamId);

  let sql = `SELECT id, check_id, failure_type, severity, title, description, detected_at, acknowledged FROM failure_events WHERE ${tenantScope.clause}`;
  const queryParams: any[] = [...tenantScope.params];

  if (type) {
    sql += ' AND failure_type = ?';
    queryParams.push(type);
  }
  if (severity) {
    sql += ' AND severity = ?';
    queryParams.push(severity);
  }

  sql += ' ORDER BY detected_at DESC LIMIT ? OFFSET ?';
  queryParams.push(limit, offset);

  const result = db.exec(sql, queryParams);
  const events = result.length > 0 ? result[0].values.map((row: any) => ({
    id: row[0],
    checkId: row[1],
    failureType: row[2],
    severity: row[3],
    title: row[4],
    description: row[5],
    detectedAt: row[6],
    acknowledged: row[7] === 1,
  })) : [];

  return { events, count: events.length, limit, offset };
}

function buildCheckResultsPayload(db: Database, params: URLSearchParams, teamId: string | null): { results: any[]; count: number; limit: number; offset: number } {
  const limit = Math.min(parseInt(params.get('limit') || '50', 10), 200);
  const offset = parseInt(params.get('offset') || '0', 10);
  const status = params.get('status') || '';
  const tenantScope = tenantOwnedFilter('team_id', teamId);

  let sql = `SELECT id, check_id, status, summary, executed_at FROM check_results WHERE ${tenantScope.clause}`;
  const queryParams: any[] = [...tenantScope.params];

  if (status) {
    sql += ' AND status = ?';
    queryParams.push(status);
  }

  sql += ' ORDER BY executed_at DESC LIMIT ? OFFSET ?';
  queryParams.push(limit, offset);

  const result = db.exec(sql, queryParams);
  const results_list = result.length > 0 ? result[0].values.map((row: any) => ({
    id: row[0],
    checkId: row[1],
    status: row[2],
    summary: row[3],
    executedAt: row[4],
  })) : [];

  return { results: results_list, count: results_list.length, limit, offset };
}

export function startApiServer(db: Database, config: ApiConfig): http.Server {
  // NOC-427: one observation point for every mutation this server's handlers
  // perform against the shared image, and the flush the acknowledgement gate
  // resolves from the same `db` instance.
  instrumentImageMutations(db);
  const flushBeforeAck = resolveFlushBeforeAck(db, config.flushBeforeAck);

  const billingApi = config.stripeClient ? new BillingApi({
    db,
    stripeClient: config.stripeClient,
    webhookSecret: config.stripeWebhookSecret || '',
    baseUrl: config.baseUrl || 'http://localhost:3000',
  }) : new BillingApi({
    db,
    stripeClient: null,
    webhookSecret: config.stripeWebhookSecret || '',
    baseUrl: config.baseUrl || 'http://localhost:3000',
  });

  const perfApi = new PerfApi(db);

  const teamApi = new TeamApi(db);
  const onboardingApi = new OnboardingApi(db);
  const playbookBuilderApi = new PlaybookBuilderApi(db);
  const notificationApi = new NotificationApi(db, config.hostResolver ?? defaultHostResolver);
  const reportsApi = new ReportsApi(db);
  const appsApi = new AppsApi(db, config.appsApiDeps ?? buildAppsApiDeps());
  const analyticsApi = new AnalyticsApi(db);
  const playbookEngine = createPlaybookEngine(db);
  const latencyTracker = new ApiLatencyTracker();
  const hotCache = new ApiCache(15_000);
  const server = http.createServer(async (req, res) => {
    const start = process.hrtime.bigint();
    // NOC-427: the baseline is taken before any handler runs - authentication
    // writes the identity row - so the gate observes every mutation this request
    // performs, including the ones its helper modules perform for it.
    installAcknowledgementGate(res, imageMutationCount, flushBeforeAck);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Access-Control-Allow-Origin', '*');

    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host}`);
    const path = parsedUrl.pathname;

    res.on('finish', () => {
      const elapsedNs = process.hrtime.bigint() - start;
      latencyTracker.record(path, Number(elapsedNs) / 1e6);
    });

    try {
      let auth: AuthContext | null = null;
      const token = extractBearerToken(req.headers);
      if (token) {
        try {
          auth = await authenticateRequestAsync(db, req);
        } catch (err: any) {
          if (err instanceof ApiAuthError) {
            if (!isPublicEndpoint(path, req.method)) {
              res.writeHead(err.statusCode);
              res.end(JSON.stringify({ error: err.message, code: err.code }));
              return;
            }
            auth = null;
          } else {
            throw err;
          }
        }
      }

      if (!isPublicEndpoint(path, req.method) && !auth) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Authentication required', code: 'UNAUTHORIZED' }));
        return;
      }

      if (auth) {
        const teamPathMatch = path.match(/^\/api\/teams\/([^/]+)(\/.*)?$/);
        if (teamPathMatch) {
          const requestedTeamId = teamPathMatch[1];
          const teamSubPath = teamPathMatch[2] || '';
          const teamExists = db.exec('SELECT id FROM teams WHERE id = ?', [requestedTeamId]);
          if (teamExists.length === 0 || teamExists[0].values.length === 0) {
            res.writeHead(404);
            res.end(JSON.stringify({ error: 'Team not found' }));
            return;
          }
          let teamRole: TeamRole;
          try {
            teamRole = assertTeamMembership(db, auth.userId, requestedTeamId);
          } catch (err: any) {
            if (err instanceof ApiAuthError) {
              res.writeHead(err.statusCode);
              res.end(JSON.stringify({ error: err.message, code: err.code }));
              return;
            }
            throw err;
          }
          if (requiresTeamAdmin(teamSubPath, req.method) && !TEAM_ADMIN_ROLES.includes(teamRole)) {
            res.writeHead(403);
            res.end(JSON.stringify({ error: 'This operation requires elevated permissions', code: 'FORBIDDEN' }));
            return;
          }
        }

        if (matchesEndpoint(path, req.method, ADMIN_ENDPOINTS)) {
          try {
            requireRole(auth, ['owner', 'admin']);
          } catch (err: any) {
            if (err instanceof ApiAuthError) {
              res.writeHead(err.statusCode);
              res.end(JSON.stringify({ error: err.message, code: err.code }));
              return;
            }
            throw err;
          }
        }
      }

      const scope = auth ? `${auth.userId}:${auth.teamId || 'personal'}` : 'public';
      const teamId = auth ? auth.teamId : null;
      const userId = auth ? auth.userId : '';

      // The monitored application registry owns its own tenant scoping, so it
      // runs before the generic route chain and never falls through to it.
      if (auth && appsApi.handle(req, res, auth)) {
        return;
      }

      // Analytics ingestion stays reachable for anonymous callers, which the
      // handle method decides per event inside its own contract validation.
      if (analyticsApi.handle(req, res, auth)) {
        return;
      }

      if (path === '/api/performance/latency' || path === '/api/performance/latency/') {
        res.end(JSON.stringify({ latency: latencyTracker.summary() }));
        return;
      }
      if (path === '/api/events/acknowledge' || path === '/api/events/acknowledge/') {
        if (req.method !== 'POST') {
          res.writeHead(405);
          res.end(JSON.stringify({ error: 'Method not allowed' }));
          return;
        }
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          let id: unknown;
          try {
            id = JSON.parse(body).id;
          } catch {
            res.writeHead(400);
            res.end(JSON.stringify({ error: 'Invalid JSON body' }));
            return;
          }
          if (typeof id !== 'string' || !id.trim()) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: 'id must be a non-empty string' }));
            return;
          }
          // The shared tenant scope fails closed before the event is read, so a
          // caller outside any team is refused with 403 for every id, existing
          // or absent, and no row is ever loaded for it (NOC-342).
          if (!requireTenantScope(res, teamId)) {
            return;
          }
          const event = db.exec('SELECT fe.team_id, c.team_id, c.id FROM failure_events fe LEFT JOIN checks c ON c.id = fe.check_id WHERE fe.id = ?', [id]);
          if (!event.length || event[0].values.length === 0) {
            res.writeHead(404);
            res.end(JSON.stringify({ error: 'Event not found' }));
            return;
          }
          const [eventTeamId, checkTeamId, checkId] = event[0].values[0];
          if (!checkId || eventTeamId !== teamId || checkTeamId !== teamId) {
            // A target owned by another organisation, or a target without its
            // owning check row, is indistinguishable from an absent one: the
            // same status and the same body, so the status code cannot be used
            // to probe for the existence of ids the caller does not own
            // (NOC-342). The row is not mutated.
            res.writeHead(404);
            res.end(JSON.stringify({ error: 'Event not found' }));
            return;
          }
          db.run('UPDATE failure_events SET acknowledged = 1 WHERE id = ?', [id]);
          hotCache.clear();
          res.end(JSON.stringify({ success: true, id }));
        });
        return;
      }
      if (path === '/api/events' || path === '/api/events/') {
        if (req.method === 'GET') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
          const ck = cacheKey(scope, path, parsedUrl.searchParams.toString());
          const cached = hotCache.get<string>(ck);
          if (cached) {
            res.end(cached);
            return;
          }
          const payload = buildEventsPayload(db, parsedUrl.searchParams, teamId);
          const body = JSON.stringify(payload);
          hotCache.set(ck, body);
          res.end(body);
          return;
        }
        res.writeHead(405);
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
      }

      if (path === '/api/check-results' || path === '/api/check-results/') {
        if (req.method === 'GET') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
          const ck = cacheKey(scope, path, parsedUrl.searchParams.toString());
          const cached = hotCache.get<string>(ck);
          if (cached) {
            res.end(cached);
            return;
          }
          const payload = buildCheckResultsPayload(db, parsedUrl.searchParams, teamId);
          const body = JSON.stringify(payload);
          hotCache.set(ck, body);
          res.end(body);
          return;
        }
        res.writeHead(405);
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
      }

      if (path === '/api/playbook' || path === '/api/playbook/') {
        if (req.method === 'GET') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
          const ck = cacheKey(scope, path);
          const cached = hotCache.get<string>(ck);
          if (cached) {
            res.end(cached);
            return;
          }
          const tenantScope = tenantOwnedFilter('team_id', teamId);
          const result = db.exec(
            `SELECT id, failure_type, title, first_seen_at, last_occurrence_at, occurrence_count FROM playbook_entries WHERE ${tenantScope.clause} ORDER BY last_occurrence_at DESC`,
            tenantScope.params,
          );
          const entries = result.length > 0 ? result[0].values.map((row: any) => ({
            id: row[0],
            failureType: row[1],
            title: row[2],
            firstSeenAt: row[3],
            lastOccurrenceAt: row[4],
            occurrenceCount: row[5],
          })) : [];

          const body = JSON.stringify({ entries, count: entries.length });
          hotCache.set(ck, body);
          res.end(body);
          return;
        }
        res.writeHead(405);
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
      }

      if (path === '/api/playbook/search' || path === '/api/playbook/search/') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
        const q = (parsedUrl.searchParams.get('q') || '').toLowerCase();
        if (!q) {
          res.end(JSON.stringify({ entries: [], count: 0, query: q }));
          return;
        }
        const tenantScope = tenantOwnedFilter('team_id', teamId);
        const result = db.exec(
          `SELECT id, failure_type, title, first_seen_at, last_occurrence_at, occurrence_count FROM playbook_entries WHERE ${tenantScope.clause} AND (LOWER(title) LIKE ? OR LOWER(failure_type) LIKE ?) ORDER BY last_occurrence_at DESC`,
          [...tenantScope.params, `%${q}%`, `%${q}%`]
        );
        const entries = result.length > 0 ? result[0].values.map((row: any) => ({
          id: row[0],
          failureType: row[1],
          title: row[2],
          firstSeenAt: row[3],
          lastOccurrenceAt: row[4],
          occurrenceCount: row[5],
        })) : [];
        res.end(JSON.stringify({ entries, count: entries.length, query: q }));
        return;
      }

      if (path === '/api/playbook/match' || path === '/api/playbook/match/') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
        const symptoms = parsedUrl.searchParams.get('symptoms') || '';
        if (!symptoms) {
          res.end(JSON.stringify({ matches: [], count: 0 }));
          return;
        }
        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '20', 10), 50);
        const matches = matchPlaybookEntries(db, symptoms, limit, teamId);
        res.end(JSON.stringify({ matches, count: matches.length, query: symptoms }));
        return;
      }

      if (path === '/api/playbook/correlations' || path === '/api/playbook/correlations/') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
        const failureType = parsedUrl.searchParams.get('failureType') || '';
        if (!failureType) {
          res.end(JSON.stringify({ correlations: [], count: 0 }));
          return;
        }
        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '5', 10), 20);
        const correlations = getCorrelatedPatterns(db, failureType, limit, teamId);
        res.end(JSON.stringify({ correlations, count: correlations.length, failureType }));
        return;
      }

      if (path === '/api/playbook/remediate' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', async () => {
          try {
            const { failureType, webhookUrl, tokenEndpoint, clientId, clientSecret, apiEndpoint, newSchemaVersion, currentIntervalSec } = JSON.parse(body);
            if (!failureType) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: 'failureType is required' }));
              return;
            }
            const entry = getOrCreatePlaybookEntry(db, failureType as FailureType, teamId);
            const result = await runRemediation(db, entry, { webhookUrl, tokenEndpoint, clientId, clientSecret, apiEndpoint, newSchemaVersion, currentIntervalSec });
            res.end(JSON.stringify(result));
          } catch (err: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (path === '/api/playbook/remediation-logs' || path === '/api/playbook/remediation-logs/') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
        const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
        const failureType = parsedUrl.searchParams.get('failureType') || undefined;
        const { logs, count } = getRemediationLogs(db, limit, offset, failureType, teamId);
        res.end(JSON.stringify({ logs, count, limit, offset }));
        return;
      }

      if (path === '/api/dependencies' || path === '/api/dependencies/') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
        const tenantScope = tenantOwnedFilter('team_id', teamId);
        const result = db.exec(`SELECT id, name, current_version, specified_range, is_dev, created_at, updated_at FROM dependencies WHERE ${tenantScope.clause} ORDER BY name ASC`, tenantScope.params);
        const dependencies = result.length > 0 ? result[0].values.map((row: any) => ({
          id: row[0],
          name: row[1],
          currentVersion: row[2],
          specifiedRange: row[3],
          isDev: row[4] === 1,
          createdAt: row[5],
          updatedAt: row[6],
        })) : [];
        res.end(JSON.stringify({ dependencies, count: dependencies.length }));
        return;
      }

      if (path === '/api/dependencies/updates' || path === '/api/dependencies/updates/') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
        const breakingOnly = parsedUrl.searchParams.get('breaking') === 'true';
        const dependencyScope = tenantOwnedFilter('d.team_id', teamId);
        const updateScope = tenantOwnedFilter('du.team_id', teamId);
        let sql = `SELECT du.id, du.dependency_id, du.available_version, du.current_version, du.change_type, du.is_breaking, du.changelog_url, du.detected_at
                   FROM dependency_updates du JOIN dependencies d ON d.id = du.dependency_id WHERE ${dependencyScope.clause} AND ${updateScope.clause}`;
        const params: any[] = [...dependencyScope.params, ...updateScope.params];
        if (breakingOnly) {
          sql += ' AND du.is_breaking = 1';
        }
        sql += ' ORDER BY du.detected_at DESC';
        const result = db.exec(sql, params);
        const updates = result.length > 0 ? result[0].values.map((row: any) => ({
          id: row[0],
          dependencyId: row[1],
          availableVersion: row[2],
          currentVersion: row[3],
          changeType: row[4],
          isBreaking: row[5] === 1,
          changelogUrl: row[6],
          detectedAt: row[7],
        })) : [];
        res.end(JSON.stringify({ updates, count: updates.length }));
        return;
      }

      if (normalizePath(path) === '/api/remediation/runs' && req.method === 'GET') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
        const limitValue = parsedUrl.searchParams.get('limit') ?? '50';
        const offsetValue = parsedUrl.searchParams.get('offset') ?? '0';
        const limit = Number(limitValue);
        const offset = Number(offsetValue);
        if (!/^\d+$/.test(limitValue) || !Number.isSafeInteger(limit) || limit < 1 ||
            !/^\d+$/.test(offsetValue) || !Number.isSafeInteger(offset)) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'limit must be a positive integer and offset a non-negative integer' }));
          return;
        }
        res.end(JSON.stringify(getRemediationRuns(db, {
          status: parsedUrl.searchParams.get('status') || 'pending',
          limit: Math.min(limit, 200),
          offset,
          teamId,
        })));
        return;
      }

      if (path === '/api/remediation/policies' || path === '/api/remediation/policies/') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (chunk) => { body += chunk; });
          req.on('end', () => {
            try {
              const data = JSON.parse(body);
              const policy = listPolicies(teamId).find((p: any) => p.id === data.id);
              if (!policy) {
                res.writeHead(404);
                res.end(JSON.stringify({ error: 'Policy not found' }));
                return;
              }
              const updated = updatePolicy(data.id, { auto_approve: data.auto_approve, require_dry_run: data.require_dry_run, cooldown_minutes: data.cooldown_minutes }, teamId);
              res.end(JSON.stringify({ success: true, policy: updated }));
            } catch (err: any) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }
        const policies = listPolicies(teamId);
        res.end(JSON.stringify({ policies }));
        return;
      }

      if (path === '/api/remediation/approve' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', async () => {
          try {
            const { id } = JSON.parse(body);
            if (!id) { res.writeHead(400); res.end(JSON.stringify({ error: 'id is required' })); return; }
            const result = await approveRun(id, teamId);
            res.end(JSON.stringify({ success: true, ...result }));
          } catch (err: any) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (path === '/api/remediation/reject' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          try {
            const { id } = JSON.parse(body);
            if (!id) { res.writeHead(400); res.end(JSON.stringify({ error: 'id is required' })); return; }
            const result = rejectRun(id, teamId);
            res.end(JSON.stringify({ success: true, ...result }));
          } catch (err: any) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (path === '/api/remediation/retry' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', async () => {
          try {
            const { id } = JSON.parse(body);
            if (!id) { res.writeHead(400); res.end(JSON.stringify({ error: 'id is required' })); return; }
            const result = await retryRun(id, teamId);
            res.end(JSON.stringify({ success: true, ...result }));
          } catch (err: any) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (billingApi && billingApi.handle(req, res, auth)) {
        return;
      }

      if (perfApi.handle(req, res, { teamId: auth ? auth.teamId : null })) {
        return;
      }

      if (handleClerkWebhook(req, res, db)) {
        return;
      }

      if (teamApi.handle(req, res, auth)) {
        return;
      }

      if (onboardingApi.handle(req, res, auth)) {
        return;
      }

      if (playbookBuilderApi.handle(req, res, auth)) {
        return;
      }

      if (notificationApi.handle(req, res, auth)) {
        return;
      }

      const reportsPath = normalizePath(path);
      if (reportsPath === '/api/reports' || reportsPath.startsWith('/api/reports/')) {
        if (!requireTenantScope(res, teamId)) {
          return;
        }
      }

      const customPlaybookPath = normalizePath(path);
      if (customPlaybookPath === '/api/playbooks/custom' || customPlaybookPath.startsWith('/api/playbooks/custom/')) {
        if (!requireTenantScope(res, teamId)) {
          return;
        }
      }

      if (reportsApi.handle(req, res, auth)) {
        return;
      }

      if (path === '/api/alerting/channels' || path === '/api/alerting/channels/') {
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (chunk) => { body += chunk; });
          req.on('end', () => {
            try {
              const { name, type, config } = JSON.parse(body);
              if (!name || !type || !config) {
                res.writeHead(400);
                res.end(JSON.stringify({ error: 'name, type, and config are required' }));
                return;
              }
              if (!['slack', 'email', 'pagerduty'].includes(type)) {
                res.writeHead(400);
                res.end(JSON.stringify({ error: 'type must be slack, email, or pagerduty' }));
                return;
              }
const id = uuidv4();
          db.run(
            `INSERT INTO alert_channels (id, name, type, config, team_id, owner_id) VALUES (?, ?, ?, ?, ?, ?)`,
            [id, name, type, JSON.stringify(config), teamId, auth?.userId ?? null]
          );
          res.end(JSON.stringify({ success: true, id, name, type }));
        } catch (err: any) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
    if (!requireTenantScope(res, teamId)) {
      return;
    }
        const tenantScope = tenantOwnedFilter('team_id', teamId);
        const result = db.exec(`SELECT id, name, type, enabled, team_id, created_at FROM alert_channels WHERE ${tenantScope.clause} ORDER BY created_at DESC`, tenantScope.params);
        const channels = result.length > 0 ? result[0].values.map((row: any) => ({
          id: row[0], name: row[1], type: row[2], enabled: row[3] === 1, teamId: row[4], createdAt: row[5],
        })) : [];
        res.end(JSON.stringify({ channels, count: channels.length }));
        return;
      }

      if (path.startsWith('/api/alerting/channels/') && req.method === 'DELETE') {
        const channelId = path.split('/').pop();
        if (!channelId) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Channel ID required' }));
          return;
        }
        // Shared referenced-channel delete guard: scope ownership + monitored app reference check
        const guard = requireChannelOwnership(db, channelId, teamId, userId);
        if (guard) {
          res.writeHead(guard.status);
          res.end(JSON.stringify({ error: guard.error, code: guard.code }));
          return;
        }
        db.run('DELETE FROM alert_rules WHERE channel_id = ?', [channelId]);
        db.run('DELETE FROM alert_channels WHERE id = ?', [channelId]);
        res.end(JSON.stringify({ success: true }));
        return;
      }

      if (path.startsWith('/api/alerting/channels/') && req.method === 'PUT') {
        const channelId = path.split('/').pop();
        if (!channelId) { res.writeHead(400); res.end(JSON.stringify({ error: 'Channel ID required' })); return; }
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          try {
            const { name, config, enabled } = JSON.parse(body);
            const updates: string[] = [];
            const params: any[] = [];
            if (name !== undefined) { updates.push('name = ?'); params.push(name); }
            if (config !== undefined) { updates.push('config = ?'); params.push(JSON.stringify(config)); }
            if (enabled !== undefined) { updates.push('enabled = ?'); params.push(enabled ? 1 : 0); }
            if (updates.length === 0) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: 'No fields to update' }));
              return;
            }
            updates.push("updated_at = datetime('now')");
            const channelScope = scopedTenantFilter('alert_channels', teamId, userId);
            db.run(`UPDATE alert_channels SET ${updates.join(', ')} WHERE id = ? AND ${channelScope.clause}`, [...params, channelId, ...channelScope.params]);
            if (db.getRowsModified() === 0) {
              res.writeHead(404);
              res.end(JSON.stringify({ error: 'Channel not found' }));
              return;
            }
            res.end(JSON.stringify({ success: true }));
          } catch (err: any) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (path === '/api/alerting/rules' || path === '/api/alerting/rules/') {
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (chunk) => { body += chunk; });
          req.on('end', () => {
            try {
              const { name, channelId, failureTypes, minSeverity } = JSON.parse(body);
              if (!name || !channelId || !failureTypes) {
                res.writeHead(400);
                res.end(JSON.stringify({ error: 'name, channelId, and failureTypes are required' }));
                return;
              }
              if (!rowBelongsToScope(db, 'alert_channels', channelId, teamId, userId)) {
                res.writeHead(404);
                res.end(JSON.stringify({ error: 'Channel not found' }));
                return;
              }
              const id = uuidv4();
              db.run(
                `INSERT INTO alert_rules (id, name, channel_id, failure_types, min_severity, team_id) VALUES (?, ?, ?, ?, ?, ?)`,
                [id, name, channelId, JSON.stringify(failureTypes), minSeverity || 'info', teamId]
              );
              res.end(JSON.stringify({ success: true, id, name, channelId, failureTypes, minSeverity: minSeverity || 'info' }));
            } catch (err: any) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }
        if (!requireTenantScope(res, teamId)) {
          return;
        }
        const ruleScope = tenantOwnedFilter('ar.team_id', teamId);
        const channelScope = tenantOwnedFilter('ac.team_id', teamId);
        const result = db.exec(
          `SELECT ar.id, ar.name, ar.channel_id, ar.failure_types, ar.min_severity, ar.enabled, ac.name as channel_name, ac.type as channel_type
           FROM alert_rules ar LEFT JOIN alert_channels ac ON ar.channel_id = ac.id
           WHERE ${ruleScope.clause} AND ${channelScope.clause}
           ORDER BY ar.created_at DESC`,
          [...ruleScope.params, ...channelScope.params],
        );
        const rules = result.length > 0 ? result[0].values.map((row: any) => ({
          id: row[0], name: row[1], channelId: row[2],
          failureTypes: JSON.parse(row[3] as string),
          minSeverity: row[4], enabled: row[5] === 1,
          channelName: row[6], channelType: row[7],
        })) : [];
        res.end(JSON.stringify({ rules, count: rules.length }));
        return;
      }

      if (path.startsWith('/api/alerting/rules/') && req.method === 'DELETE') {
        const ruleId = path.split('/').pop();
        if (!ruleId) { res.writeHead(400); res.end(JSON.stringify({ error: 'Rule ID required' })); return; }
          if (!requireTenantScope(res, teamId)) {
            return;
          }
        const tenantScope = tenantOwnedFilter('team_id', teamId);
        db.run(`DELETE FROM alert_rules WHERE id = ? AND ${tenantScope.clause}`, [ruleId, ...tenantScope.params]);
        if (db.getRowsModified() === 0) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'Rule not found' }));
          return;
        }
        res.end(JSON.stringify({ success: true }));
        return;
      }

      if (path.startsWith('/api/alerting/rules/') && req.method === 'PUT') {
        const ruleId = path.split('/').pop();
        if (!ruleId) { res.writeHead(400); res.end(JSON.stringify({ error: 'Rule ID required' })); return; }
          if (!requireTenantScope(res, teamId)) {
            return;
          }
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          try {
            const { name, channelId, failureTypes, minSeverity, enabled } = JSON.parse(body);
            if (channelId !== undefined && !rowBelongsToScope(db, 'alert_channels', channelId, teamId, userId)) {
              res.writeHead(404);
              res.end(JSON.stringify({ error: 'Channel not found' }));
              return;
            }
            const updates: string[] = [];
            const params: any[] = [];
            if (name !== undefined) { updates.push('name = ?'); params.push(name); }
            if (channelId !== undefined) { updates.push('channel_id = ?'); params.push(channelId); }
            if (failureTypes !== undefined) { updates.push('failure_types = ?'); params.push(JSON.stringify(failureTypes)); }
            if (minSeverity !== undefined) { updates.push('min_severity = ?'); params.push(minSeverity); }
            if (enabled !== undefined) { updates.push('enabled = ?'); params.push(enabled ? 1 : 0); }
            if (updates.length === 0) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: 'No fields to update' }));
              return;
            }
            updates.push("updated_at = datetime('now')");
            const tenantScope = tenantOwnedFilter('team_id', teamId);
            db.run(`UPDATE alert_rules SET ${updates.join(', ')} WHERE id = ? AND ${tenantScope.clause}`, [...params, ruleId, ...tenantScope.params]);
            if (db.getRowsModified() === 0) {
              res.writeHead(404);
              res.end(JSON.stringify({ error: 'Rule not found' }));
              return;
            }
            res.end(JSON.stringify({ success: true }));
          } catch (err: any) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (path === '/api/alerting/log' || path === '/api/alerting/log/') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
        const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
        const ruleScope = tenantOwnedFilter('ar.team_id', teamId);
        const channelScope = tenantOwnedFilter('ac.team_id', teamId);
        const result = db.exec(
          `SELECT al.id, al.rule_id, al.channel_id, al.failure_event_id, al.failure_type, al.severity, al.channel_type, al.status, al.error_message, al.sent_at, ar.name as rule_name, ac.name as channel_name
           FROM alert_log al
           LEFT JOIN alert_rules ar ON al.rule_id = ar.id
           LEFT JOIN alert_channels ac ON al.channel_id = ac.id
           WHERE ${ruleScope.clause} AND ${channelScope.clause}
           ORDER BY al.sent_at DESC LIMIT ? OFFSET ?`,
          [...ruleScope.params, ...channelScope.params, limit, offset]
        );
        const logs = result.length > 0 ? result[0].values.map((row: any) => ({
          id: row[0], ruleId: row[1], channelId: row[2], failureEventId: row[3],
          failureType: row[4], severity: row[5], channelType: row[6],
          status: row[7], errorMessage: row[8], sentAt: row[9],
          ruleName: row[10], channelName: row[11],
        })) : [];
        res.end(JSON.stringify({ logs, count: logs.length, limit, offset }));
        return;
      }

      if (path === '/api/alerting/escalation' || path === '/api/alerting/escalation/') {
        const severity = (parsedUrl.searchParams.get('severity') || 'info').toLowerCase();
        const now = new Date().toISOString();
        const policy = getPolicyForSeverity(severity) || ESCALATION_POLICIES.P3;
        const onCall = getOnCallAt(now);
        res.end(JSON.stringify({
          severity,
          priority: policy.priority,
          description: policy.description,
          ackTimeoutMinutes: policy.ackTimeoutMinutes,
          escalateTo: policy.escalateTo,
          onCall: { now, primary: onCall },
          policies: ESCALATION_POLICIES,
        }));
        return;
      }

      if (path === '/api/x/auth' || path === '/api/x/auth/') {
        const clientId = process.env.X_CLIENT_ID || '';
        const clientSecret = process.env.X_CLIENT_SECRET || '';
        const callbackUrl = process.env.X_CALLBACK_URL || 'http://localhost:3001/api/x/callback';

        if (!clientId || !clientSecret) {
          res.end(JSON.stringify({ error: 'X/Twitter not configured (set X_CLIENT_ID, X_CLIENT_SECRET)' }));
          return;
        }

        const config: XConfig = { clientId, clientSecret, callbackUrl };
        const { url, codeVerifier, state } = buildAuthorizeUrl(config);

        db.run(
          `INSERT INTO x_tokens (id, access_token, refresh_token, scope, expires_at) VALUES (?, ?, ?, ?, ?)`,
          ['pkce_state', codeVerifier, state, 'pending', null]
        );

        res.end(JSON.stringify({ authorizeUrl: url, state }));
        return;
      }

      if (path === '/api/x/callback' || path === '/api/x/callback/') {
        const code = parsedUrl.searchParams.get('code') || '';
        const state = parsedUrl.searchParams.get('state') || '';

        if (!code || !state) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Missing code or state parameter' }));
          return;
        }

        const clientId = process.env.X_CLIENT_ID || '';
        const clientSecret = process.env.X_CLIENT_SECRET || '';
        const callbackUrl = process.env.X_CALLBACK_URL || 'http://localhost:3001/api/x/callback';
        const config: XConfig = { clientId, clientSecret, callbackUrl };

        (async () => {
          try {
            const stored = db.exec('SELECT access_token FROM x_tokens WHERE id = ?', ['pkce_state']);
            const savedVerifier = stored.length > 0 ? stored[0].values[0]?.[0] as string : '';

            const tokenResponse = await exchangeCodeForToken(config, code, savedVerifier);
            const expiresAt = new Date(Date.now() + tokenResponse.expiresIn * 1000).toISOString();

            db.run('DELETE FROM x_tokens WHERE id = ?', ['pkce_state']);
            db.run(
              `INSERT INTO x_tokens (id, access_token, refresh_token, scope, expires_at) VALUES (?, ?, ?, ?, ?)`,
              ['active', tokenResponse.accessToken, tokenResponse.refreshToken, tokenResponse.scope, expiresAt]
            );

            res.end(JSON.stringify({ success: true, message: 'X/Twitter authenticated successfully', expiresAt }));
          } catch (err: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ error: `OAuth callback failed: ${err.message}` }));
          }
        })();
        return;
      }

      if (path === '/api/x/status' || path === '/api/x/status/') {
        (async () => {
          const tokenResult = db.exec('SELECT access_token, refresh_token, expires_at, created_at FROM x_tokens WHERE id = ?', ['active']);
          if (tokenResult.length === 0 || tokenResult[0].values.length === 0) {
            res.end(JSON.stringify({ authenticated: false }));
            return;
          }
          const row = tokenResult[0].values[0];
          const accessToken = row[0] as string;
          const refreshToken = row[1] as string;
          const expiresAt = row[2] as string;
          const createdAt = row[3] as string;
          const expired = expiresAt ? new Date(expiresAt) < new Date() : false;

          let valid = false;
          try {
            valid = await verifyCredentials(accessToken);
          } catch { }

          res.end(JSON.stringify({
            authenticated: valid,
            hasRefreshToken: !!refreshToken,
            expiresAt,
            expired,
            createdAt,
            canRefresh: !valid && !!refreshToken,
          }));
        })();
        return;
      }

      if (path === '/api/x/refresh' || path === '/api/x/refresh/') {
        const clientId = process.env.X_CLIENT_ID || '';
        const clientSecret = process.env.X_CLIENT_SECRET || '';
        const callbackUrl = process.env.X_CALLBACK_URL || 'http://localhost:3001/api/x/callback';
        const config: XConfig = { clientId, clientSecret, callbackUrl };

        (async () => {
          try {
            const tokenResult = db.exec('SELECT refresh_token FROM x_tokens WHERE id = ?', ['active']);
            if (tokenResult.length === 0 || tokenResult[0].values.length === 0) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: 'No tokens to refresh' }));
              return;
            }
            const oldRefreshToken = tokenResult[0].values[0][0] as string;
            const tokenResponse = await refreshAccessToken(config, oldRefreshToken);
            const expiresAt = new Date(Date.now() + tokenResponse.expiresIn * 1000).toISOString();

            db.run('DELETE FROM x_tokens WHERE id = ?', ['active']);
            db.run(
              `INSERT INTO x_tokens (id, access_token, refresh_token, scope, expires_at) VALUES (?, ?, ?, ?, ?)`,
              ['active', tokenResponse.accessToken, tokenResponse.refreshToken, tokenResponse.scope, expiresAt]
            );

            res.end(JSON.stringify({ success: true, message: 'Token refreshed', expiresAt }));
          } catch (err: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ error: `Token refresh failed: ${err.message}` }));
          }
        })();
        return;
      }

      if (path === '/api/x/post' || path === '/api/x/post/') {
        if (req.method !== 'POST') {
          res.writeHead(405);
          res.end(JSON.stringify({ error: 'Method not allowed' }));
          return;
        }

        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', async () => {
          try {
            const { tweets } = JSON.parse(body);
            if (!tweets || !Array.isArray(tweets) || tweets.length === 0) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: 'tweets array is required' }));
              return;
            }

            const tokenResult = db.exec('SELECT access_token FROM x_tokens WHERE id = ?', ['active']);
            if (tokenResult.length === 0 || tokenResult[0].values.length === 0) {
              res.writeHead(401);
              res.end(JSON.stringify({ error: 'Not authenticated. Visit /api/x/auth first.' }));
              return;
            }
            const accessToken = tokenResult[0].values[0][0] as string;

            const results = await postThread(accessToken, tweets);

            for (let i = 0; i < results.length; i++) {
              const postId = uuidv4();
              db.run(
                `INSERT INTO x_scheduled_posts (id, tweet_text, position, tweet_id, status, posted_at, team_id) VALUES (?, ?, ?, ?, 'posted', datetime('now'), ?)`,
                [postId, results[i].text, i + 1, results[i].tweetId, teamId]
              );
            }

            res.end(JSON.stringify({ success: true, thread: results }));
          } catch (err: any) {
            res.writeHead(500);
            res.end(JSON.stringify({ error: `Post failed: ${err.message}` }));
          }
        });
        return;
      }

      if (path === '/api/x/schedule' || path === '/api/x/schedule/') {
        if (req.method !== 'POST') {
          res.writeHead(405);
          res.end(JSON.stringify({ error: 'Method not allowed' }));
          return;
        }

        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          try {
            const { tweets, scheduledAt } = JSON.parse(body);
            if (!tweets || !Array.isArray(tweets) || tweets.length === 0) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: 'tweets array is required' }));
              return;
            }
            if (!scheduledAt) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: 'scheduledAt (ISO 8601) is required' }));
              return;
            }

            const scheduled = new Date(scheduledAt);
            if (isNaN(scheduled.getTime())) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: 'scheduledAt must be a valid ISO 8601 date' }));
              return;
            }

            const ids: string[] = [];
            for (let i = 0; i < tweets.length; i++) {
              const postId = uuidv4();
              db.run(
                `INSERT INTO x_scheduled_posts (id, tweet_text, position, scheduled_at, status, team_id) VALUES (?, ?, ?, ?, 'pending', ?)`,
                [postId, tweets[i], i + 1, scheduled.toISOString(), teamId]
              );
              ids.push(postId);
            }

            res.end(JSON.stringify({ success: true, postIds: ids, scheduledAt: scheduled.toISOString(), count: tweets.length }));
          } catch (err: any) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (path === '/api/x/schedule-thread' || path === '/api/x/schedule-thread/') {
        if (req.method !== 'POST') {
          res.writeHead(405);
          res.end(JSON.stringify({ error: 'Method not allowed' }));
          return;
        }

        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          try {
            const { scheduledAt } = JSON.parse(body);
            if (!scheduledAt) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: 'scheduledAt (ISO 8601) is required' }));
              return;
            }

            const scheduled = new Date(scheduledAt);
            if (isNaN(scheduled.getTime())) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: 'scheduledAt must be a valid ISO 8601 date' }));
              return;
            }

            const threadFile = process.env.X_LAUNCH_THREAD_FILE || './docs/marketing/build-in-public-content.md';
            const fullPath = nodePath.resolve(threadFile);
            if (!fs.existsSync(fullPath)) {
              res.writeHead(404);
              res.end(JSON.stringify({ error: `Launch thread file not found: ${fullPath}` }));
              return;
            }

            const content = fs.readFileSync(fullPath, 'utf-8');
            const tweets = parseLaunchThread(content);

            if (tweets.length === 0) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: 'No tweets found in launch thread file' }));
              return;
            }

            const ids: string[] = [];
            for (let i = 0; i < tweets.length; i++) {
              const postId = uuidv4();
              db.run(
                `INSERT INTO x_scheduled_posts (id, tweet_text, position, scheduled_at, status, team_id) VALUES (?, ?, ?, ?, 'pending', ?)`,
                [postId, tweets[i], i + 1, scheduled.toISOString(), teamId]
              );
              ids.push(postId);
            }

            res.end(JSON.stringify({
              success: true,
              postIds: ids,
              scheduledAt: scheduled.toISOString(),
              count: tweets.length,
              source: fullPath,
            }));
          } catch (err: any) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (path === '/api/x/posts' || path === '/api/x/posts/') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
        const tenantScope = tenantOwnedFilter('team_id', teamId);
        const result = db.exec(
          `SELECT id, tweet_text, position, tweet_id, status, error, posted_at, created_at FROM x_scheduled_posts WHERE ${tenantScope.clause} ORDER BY position ASC`,
          tenantScope.params,
        );
        const posts = result.length > 0 ? result[0].values.map((row: any) => ({
          id: row[0],
          text: row[1],
          position: row[2],
          tweetId: row[3],
          status: row[4],
          error: row[5],
          postedAt: row[6],
          createdAt: row[7],
        })) : [];
        res.end(JSON.stringify({ posts, count: posts.length }));
        return;
      }

      if (path === '/api/monitors' || path === '/api/monitors/') {
        if (req.method === 'GET') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
          const ck = cacheKey(scope, path, parsedUrl.searchParams.toString());
          const cached = hotCache.get<string>(ck);
          if (cached) {
            res.end(cached);
            return;
          }
          const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
          const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
          const enabled = parsedUrl.searchParams.get('enabled');

          const tenantScope = tenantOwnedFilter('team_id', teamId);
          let sql = `SELECT id, source, name, config, enabled, created_at, updated_at FROM checks WHERE ${tenantScope.clause}`;
          const params: any[] = [...tenantScope.params];

          if (enabled !== null) {
            sql += ' AND enabled = ?';
            params.push(enabled === 'true' ? 1 : 0);
          }

          sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
          params.push(limit, offset);

          const result = db.exec(sql, params);
          const monitors = result.length > 0 ? result[0].values.map((row: any) => ({
            id: row[0],
            source: row[1],
            name: row[2],
            config: JSON.parse(row[3]),
            enabled: row[4] === 1,
            createdAt: row[5],
            updatedAt: row[6],
          })) : [];

          const body = JSON.stringify({ monitors, count: monitors.length, limit, offset });
          hotCache.set(ck, body);
          res.end(body);
          return;
        }
        if (req.method === 'POST') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
          let body = '';
          req.on('data', (chunk) => { body += chunk; });
          req.on('end', () => {
            let payload: any;
            try {
              payload = JSON.parse(body);
            } catch {
              res.writeHead(400);
              res.end(JSON.stringify({ error: 'Invalid JSON body' }));
              return;
            }
            const { id: clientId, source, name, config, enabled } = payload;
            if (!source || !name) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: 'source and name are required' }));
              return;
            }
            const checkId = clientId || uuidv4();
            const configJson = JSON.stringify(config ?? {});
            const enabledFlag = enabled === false ? 0 : 1;
            db.run(
              'INSERT INTO checks (id, team_id, source, name, config, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, datetime(\'now\'), datetime(\'now\'))',
              [checkId, teamId, source, name, configJson, enabledFlag]
            );
            const row = db.exec('SELECT id, source, name, config, enabled, created_at, updated_at FROM checks WHERE id = ?', [checkId]);
            const created = row.length > 0 && row[0].values.length > 0
              ? {
                  id: row[0].values[0][0],
                  source: row[0].values[0][1],
                  name: row[0].values[0][2],
                  config: JSON.parse(String(row[0].values[0][3])),
                  enabled: row[0].values[0][4] === 1,
                  createdAt: row[0].values[0][5],
                  updatedAt: row[0].values[0][6],
                }
              : null;
            res.writeHead(201);
            res.end(JSON.stringify({ check: created }));
          });
          return;
        }
        res.writeHead(405);
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
      }

      if (path.match(/^\/api\/monitors\/[^/]+\/run\/?$/) && req.method === 'POST') {
        if (!requireTenantScope(res, teamId)) {
          return;
        }
        const match = path.match(/^\/api\/monitors\/([^/]+)\/run\/?$/);
        const checkId = match?.[1];
        if (!checkId) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Missing monitor id' }));
          return;
        }
        const checkRow = db.exec('SELECT id, source, name, config, enabled, team_id FROM checks WHERE id = ? AND team_id = ?', [checkId, teamId]);
        if (!checkRow.length || checkRow[0].values.length === 0) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'Monitor not found' }));
          return;
        }
        const [cid, csource, cname, configStr, enabled, cteamId] = checkRow[0].values[0];
        if (enabled !== 1) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Monitor is disabled' }));
          return;
        }
        let config: any;
        try {
          config = JSON.parse(configStr as string);
        } catch {
          res.writeHead(500);
          res.end(JSON.stringify({ error: 'Invalid monitor config' }));
          return;
        }

        let checkResult: any;
        try {
          checkResult = await runEndpointCheck(config as EndpointCheckConfig, {
            resolver: defaultHostResolver,
            policy: defaultTargetPolicy,
          });
        } catch (err: any) {
          res.writeHead(500);
          res.end(JSON.stringify({ error: 'Check execution failed', detail: err.message }));
          return;
        }

        const resultId = uuidv4();
        db.run(
          'INSERT INTO check_results (id, check_id, status, summary, details, raw_data) VALUES (?, ?, ?, ?, ?, ?)',
          [resultId, cid, checkResult.status === 'pass' ? 'pass' : 'fail', `${csource} check in ${checkResult.latencyMs ?? 0}ms`, JSON.stringify({ latencyMs: checkResult.latencyMs, errorType: checkResult.errorType, errorDetail: checkResult.errorDetail }), JSON.stringify(checkResult)]
        );

        const classification = classifyFailure(String(cid), {
          statusCode: checkResult.statusCode,
          errorMessage: checkResult.errorDetail,
        });

        const events: any[] = [];
        for (const event of classification) {
          const eventId = uuidv4();
          db.run(
            'INSERT INTO failure_events (id, check_id, failure_type, severity, title, description, raw_data, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [eventId, cid, event.failureType, event.severity, event.title, event.description, JSON.stringify(event.rawData), event.detectedAt]
          );
          events.push(event);
          try {
            await evaluateAndNotify(db, event.failureType, event.severity, event.title, event.description, event.detectedAt, String(cid), eventId).catch((err: any) => {
              console.error(`[Alerting] Failed to send notification for event ${eventId}: ${err.message}`);
            });
          } catch {
            // Notification failure does not fail the check run.
          }
        }

        res.writeHead(200);
        res.end(JSON.stringify({
          checkId: cid,
          status: checkResult.status,
          statusCode: checkResult.statusCode,
          latencyMs: checkResult.latencyMs,
          errorType: checkResult.errorType,
          errorDetail: checkResult.errorDetail,
          failureEvents: events.length,
          events: events.map((e) => ({ id: e.id, failureType: e.failureType, severity: e.severity, title: e.title })),
        }));
        return;
      }

      if (path === '/api/incidents' || path === '/api/incidents/') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
        const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
        const status = parsedUrl.searchParams.get('status');
        const severity = parsedUrl.searchParams.get('severity');
        const eventScope = tenantOwnedFilter('fe.team_id', teamId);
        const checkScope = tenantOwnedFilter('c.team_id', teamId);
        let sql = `SELECT fe.id, fe.check_id, fe.failure_type, fe.severity, fe.title, fe.description,
                          fe.raw_data, fe.detected_at, fe.acknowledged,
                          c.name as check_name, c.source as check_source
                   FROM failure_events fe
                   LEFT JOIN checks c ON fe.check_id = c.id
                   WHERE ${eventScope.clause} AND ${checkScope.clause}`;
        const params: any[] = [...eventScope.params, ...checkScope.params];

        if (status === 'acknowledged') {
          sql += ' AND fe.acknowledged = 1';
        } else if (status === 'unacknowledged') {
          sql += ' AND fe.acknowledged = 0';
        }
        if (severity) {
          sql += ' AND fe.severity = ?';
          params.push(severity);
        }

        sql += ' ORDER BY fe.detected_at DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const result = db.exec(sql, params);
        const incidents = result.length > 0 ? result[0].values.map((row: any) => ({
          id: row[0],
          checkId: row[1],
          failureType: row[2],
          severity: row[3],
          title: row[4],
          description: row[5],
          rawData: row[6] ? JSON.parse(row[6]) : null,
          detectedAt: row[7],
          acknowledged: row[8] === 1,
          checkName: row[9],
          checkSource: row[10],
        })) : [];

        res.end(JSON.stringify({ incidents, count: incidents.length, limit, offset }));
        return;
      }

      if (path === '/api/dependency-health' || path === '/api/dependency-health/') {
        if (req.method === 'GET') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
          const ck = cacheKey(scope, path);
          const cached = hotCache.get<string>(ck);
          if (cached) {
            res.end(cached);
            return;
          }
          const dependencyScope = tenantOwnedFilter('d.team_id', teamId);
          const updateScope = tenantOwnedFilter('du.team_id', teamId);
          const updateOneScope = tenantOwnedFilter('du1.team_id', teamId);
          const updateTwoScope = tenantOwnedFilter('du2.team_id', teamId);
          const result = db.exec(`
          SELECT d.id, d.name, d.current_version, d.specified_range, d.is_dev, d.created_at, d.updated_at,
                 COALESCE(du_stats.breaking_count, 0) as breaking_updates,
                 COALESCE(du_stats.total_count, 0) as total_updates,
                 du_stats.latest_version,
                 du_latest.change_type as latest_change_type,
                 du_stats.latest_detected_at
          FROM dependencies d
          LEFT JOIN (
            SELECT dependency_id,
                   COUNT(*) as total_count,
                   SUM(is_breaking) as breaking_count,
                   MAX(available_version) as latest_version,
                   MAX(detected_at) as latest_detected_at
            FROM dependency_updates du WHERE ${updateScope.clause}
            GROUP BY dependency_id
          ) du_stats ON d.id = du_stats.dependency_id
          LEFT JOIN (
            SELECT du1.dependency_id, du1.change_type
            FROM dependency_updates du1
            WHERE ${updateOneScope.clause} AND du1.detected_at = (SELECT MAX(du2.detected_at) FROM dependency_updates du2 WHERE ${updateTwoScope.clause} AND du2.dependency_id = du1.dependency_id)
            GROUP BY du1.dependency_id, du1.change_type
          ) du_latest ON d.id = du_latest.dependency_id
          WHERE ${dependencyScope.clause}
          ORDER BY breaking_updates DESC, total_updates DESC
        `, [
          ...updateScope.params,
          ...updateOneScope.params,
          ...updateTwoScope.params,
          ...dependencyScope.params,
        ]);

        const dependencyHealth = result.length > 0 ? result[0].values.map((row: any) => ({
          id: row[0],
          name: row[1],
          currentVersion: row[2],
          specifiedRange: row[3],
          isDev: row[4] === 1,
          createdAt: row[5],
          updatedAt: row[6],
          breakingUpdates: row[7],
          totalUpdates: row[8],
          latestVersion: row[9],
          latestChangeType: row[10],
          latestDetectedAt: row[11],
          status: row[7] > 0 ? 'breaking' : (row[8] > 0 ? 'updates_available' : 'up_to_date'),
        })) : [];

          const body = JSON.stringify({ dependencies: dependencyHealth, count: dependencyHealth.length });
          hotCache.set(ck, body);
          res.end(body);
          return;
        }
        res.writeHead(405);
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
      }

      if (path === '/api/activity' || path === '/api/activity/') {
          if (!requireTenantScope(res, teamId)) {
            return;
          }
        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
        const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
        const type = parsedUrl.searchParams.get('type');

        const activities: any[] = [];

        if (!type || type === 'check_result') {
          const crScope = tenantOwnedFilter('cr.team_id', teamId);
          const checkScope = tenantOwnedFilter('c.team_id', teamId);
          const crResult = db.exec(`
            SELECT cr.id, cr.check_id, cr.status, cr.summary, cr.executed_at, c.name as check_name, c.source
            FROM check_results cr
            LEFT JOIN checks c ON cr.check_id = c.id
            WHERE ${crScope.clause} AND ${checkScope.clause}
            ORDER BY cr.executed_at DESC LIMIT ? OFFSET ?
          `, [...crScope.params, ...checkScope.params, limit, offset]);

          if (crResult.length > 0) {
            crResult[0].values.forEach((row: any) => {
              activities.push({
                id: row[0],
                type: 'check_result',
                checkId: row[1],
                status: row[2],
                summary: row[3],
                timestamp: row[4],
                checkName: row[5],
                checkSource: row[6],
              });
            });
          }
        }

        if (!type || type === 'failure_event') {
          const feScope = tenantOwnedFilter('fe.team_id', teamId);
          const checkScope = tenantOwnedFilter('c.team_id', teamId);
          const feResult = db.exec(`
            SELECT fe.id, fe.check_id, fe.failure_type, fe.severity, fe.title, fe.detected_at, c.name as check_name, c.source
            FROM failure_events fe
            LEFT JOIN checks c ON fe.check_id = c.id
            WHERE ${feScope.clause} AND ${checkScope.clause}
            ORDER BY fe.detected_at DESC LIMIT ? OFFSET ?
          `, [...feScope.params, ...checkScope.params, limit, offset]);

          if (feResult.length > 0) {
            feResult[0].values.forEach((row: any) => {
              activities.push({
                id: row[0],
                type: 'failure_event',
                checkId: row[1],
                failureType: row[2],
                severity: row[3],
                title: row[4],
                timestamp: row[5],
                checkName: row[6],
                checkSource: row[7],
              });
            });
          }
        }

        if (!type || type === 'dependency_update') {
          const updateScope = tenantOwnedFilter('du.team_id', teamId);
          const dependencyScope = tenantOwnedFilter('d.team_id', teamId);
          const duResult = db.exec(`
            SELECT du.id, du.dependency_id, du.available_version, du.current_version, du.change_type, du.is_breaking, du.detected_at, d.name as dependency_name
            FROM dependency_updates du
            LEFT JOIN dependencies d ON du.dependency_id = d.id
            WHERE ${updateScope.clause} AND ${dependencyScope.clause}
            ORDER BY du.detected_at DESC LIMIT ? OFFSET ?
          `, [...updateScope.params, ...dependencyScope.params, limit, offset]);

          if (duResult.length > 0) {
            duResult[0].values.forEach((row: any) => {
              activities.push({
                id: row[0],
                type: 'dependency_update',
                dependencyId: row[1],
                availableVersion: row[2],
                currentVersion: row[3],
                changeType: row[4],
                isBreaking: row[5] === 1,
                timestamp: row[6],
                dependencyName: row[7],
              });
            });
          }
        }

        activities.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
        const paginated = activities.slice(0, limit);

        res.end(JSON.stringify({ activities: paginated, count: paginated.length, limit, offset }));
        return;
      }

      if (path === '/api/leads' || path === '/api/leads/') {
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (chunk) => { body += chunk; });
          req.on('end', () => {
            try {
              const { email, source, name } = JSON.parse(body);
              if (!email || typeof email !== 'string') {
                res.writeHead(400);
                res.end(JSON.stringify({ error: 'email is required' }));
                return;
              }
              const normalized = email.trim().toLowerCase();
              const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
              if (!emailRegex.test(normalized)) {
                res.writeHead(400);
                res.end(JSON.stringify({ error: 'email must be a valid email address' }));
                return;
              }

              let existing;
              if (teamId === null) {
                existing = db.exec('SELECT id FROM leads WHERE email = ? AND team_id IS NULL', [normalized]);
              } else {
                existing = db.exec('SELECT id FROM leads WHERE email = ? AND team_id = ?', [normalized, teamId]);
              }
if (existing.length > 0 && existing[0].values.length > 0) {
                res.writeHead(409);
                res.end(JSON.stringify({ error: 'This email is already registered' }));
                return;
              }

              const id = uuidv4();
              const leadSource = (source && typeof source === 'string' && source.trim()) ? source.trim() : 'webinar';
              db.run(
                `INSERT INTO leads (id, email, source, name, team_id) VALUES (?, ?, ?, ?, ?)`,
                [id, normalized, leadSource, name ? String(name) : null, teamId]
              );
              res.end(JSON.stringify({ success: true, id, email: normalized, source: leadSource }));
            } catch (err: any) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        if (!requireTenantScope(res, teamId)) {
          return;
        }

        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '100', 10), 500);
        const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
        const source = parsedUrl.searchParams.get('source') || '';

let sql: string;
        const params: any[] = [];
        if (teamId === null) {
          sql = 'SELECT id, email, source, name, created_at FROM leads WHERE team_id IS NULL';
        } else {
          sql = 'SELECT id, email, source, name, created_at FROM leads WHERE team_id = ?';
          params.push(teamId);
        }
        if (source) {
          sql += ' AND source = ?';
          params.push(source);
        }
        sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const result = db.exec(sql, params);
        const leads = result.length > 0 ? result[0].values.map((row: any) => ({
          id: row[0],
          email: row[1],
          source: row[2],
          name: row[3],
          createdAt: row[4],
        })) : [];
        res.end(JSON.stringify({ leads, count: leads.length, limit, offset }));
        return;
      }

      if (await handleSSERequest(req, res, db)) {
        return;
      }

      if (path === '/api/playbook/executions' || path === '/api/playbook/executions/') {
        if (!requireTenantScope(res, teamId)) {
          return;
        }
        if (req.method === 'GET') {
          const playbookId = parsedUrl.searchParams.get('playbookId') || undefined;
          let sql = `SELECT pe.id, pe.playbook_id, pe.status, pe.current_step_id, pe.context, pe.step_results,
                             pe.created_at, pe.updated_at, pe.completed_at, pe.error
                      FROM playbook_executions pe
                      WHERE pe.team_id = ?`;
          const params: any[] = [teamId];
          if (playbookId) {
            sql += ' AND pe.playbook_id = ?';
            params.push(playbookId);
          }
          sql += ' ORDER BY pe.created_at DESC';
          const result = db.exec(sql, params);
          const executions = result.length > 0 ? result[0].values.map((row: any) => ({
            id: row[0], playbookId: row[1], status: row[2], currentStepId: row[3],
            context: JSON.parse(row[4]), stepResults: JSON.parse(row[5]),
            createdAt: row[6], updatedAt: row[7], completedAt: row[8], error: row[9],
          })) : [];
          res.end(JSON.stringify({ executions, count: executions.length }));
          return;
        }
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (chunk) => { body += chunk; });
          req.on('end', () => {
            (async () => {
              try {
                const { playbookId, context } = body ? JSON.parse(body) : {};
                if (!playbookId) {
                  res.writeHead(400);
                  res.end(JSON.stringify({ error: 'playbookId is required' }));
                  return;
                }
                const playbook = playbookEngine.getPlaybookDefinition(playbookId);
                if (!playbook) {
                  res.writeHead(404);
                  res.end(JSON.stringify({ error: 'Playbook not found' }));
                  return;
                }
                const execution = await playbookEngine.createExecution(playbook, context || {});
                db.run('UPDATE playbook_executions SET team_id = ? WHERE id = ?', [teamId, execution.id]);
                await playbookEngine.startExecution(execution.id);
                res.end(JSON.stringify({ execution: playbookEngine.getExecution(execution.id) }));
              } catch (err: any) {
                res.writeHead(400);
                res.end(JSON.stringify({ error: err.message }));
              }
            })();
          });
          return;
        }
        res.writeHead(405);
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
      }

      const executionMatch = path.match(/^\/api\/playbook\/executions\/([a-zA-Z0-9-]+)(\/[a-z-]+)?\/?$/);
      if (executionMatch) {
        if (!requireTenantScope(res, teamId)) {
          return;
        }
        const executionId = executionMatch[1];
        const action = executionMatch[2] || '';

        if (!action && req.method === 'GET') {
          const execTeam = db.exec(
            `SELECT pe.team_id FROM playbook_executions pe WHERE pe.id = ? AND pe.team_id = ?`,
            [executionId, teamId]
          );
          if (!execTeam.length || execTeam[0].values.length === 0) {
            res.writeHead(404);
            res.end(JSON.stringify({ error: 'Execution not found' }));
            return;
          }
          const execution = playbookEngine.getExecution(executionId);
          if (!execution) {
            res.writeHead(404);
            res.end(JSON.stringify({ error: 'Execution not found' }));
            return;
          }
          res.end(JSON.stringify({ execution }));
          return;
        }

        if (action === '/decision' && req.method === 'POST') {
          const execTeam = db.exec(
            `SELECT pe.team_id FROM playbook_executions pe WHERE pe.id = ? AND pe.team_id = ?`,
            [executionId, teamId]
          );
          if (!execTeam.length || execTeam[0].values.length === 0) {
            res.writeHead(404);
            res.end(JSON.stringify({ error: 'Execution not found' }));
            return;
          }
          let body = '';
          req.on('data', (chunk) => { body += chunk; });
          req.on('end', () => {
            (async () => {
              try {
                const { decision } = JSON.parse(body) as { decision?: string };
                if (!decision) {
                  res.writeHead(400);
                  res.end(JSON.stringify({ error: 'decision is required' }));
                  return;
                }
                const execution = await playbookEngine.provideDecision(executionId, decision);
                res.end(JSON.stringify({ execution }));
              } catch (err: any) {
                res.writeHead(err.message.includes('not found') ? 404 : 400);
                res.end(JSON.stringify({ error: err.message }));
              }
            })();
          });
          return;
        }

        if (action === '/cancel' && req.method === 'POST') {
          const execTeam = db.exec(
            `SELECT pe.team_id FROM playbook_executions pe WHERE pe.id = ? AND pe.team_id = ?`,
            [executionId, teamId]
          );
          if (!execTeam.length || execTeam[0].values.length === 0) {
            res.writeHead(404);
            res.end(JSON.stringify({ error: 'Execution not found' }));
            return;
          }
          (async () => {
            try {
              const execution = await playbookEngine.cancelExecution(executionId);
              res.end(JSON.stringify({ execution }));
            } catch (err: any) {
              res.writeHead(err.message.includes('not found') ? 404 : 400);
              res.end(JSON.stringify({ error: err.message }));
            }
          })();
          return;
        }

        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }

      if (path === '/api/trpc' || path.startsWith('/api/trpc/')) {
        const trpcPath = path.replace(/^\/api\/trpc\/?/, '');
        void nodeHTTPRequestHandler({
          router: appRouter,
          req,
          res,
          path: trpcPath,
          allowMethodOverride: true,
          createContext: () => createTRPCContextFromNodeRequest(db, playbookEngine, req),
        }).catch((err: any) => {
          if (!res.headersSent) {
            res.writeHead(500);
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (path === '/api/health' || path === '/api/health/') {
        // Only enabled monitors contribute to health. A disabled monitor (for
        // example one holding placeholder integration credentials) must not be
        // able to keep the dashboard permanently red.
        const activeCheckJoin = `LEFT JOIN checks c ON fe.check_id = c.id
          WHERE (c.id IS NULL OR c.enabled = 1)`;
        const activeResultJoin = `LEFT JOIN checks c ON cr.check_id = c.id
          WHERE (c.id IS NULL OR c.enabled = 1)`;

        const checkCount = db.exec('SELECT COUNT(*) as count FROM checks WHERE enabled = 1');
        const eventCount = db.exec(`SELECT COUNT(*) as count FROM failure_events fe ${activeCheckJoin}`);
        const playbookCount = db.exec('SELECT COUNT(*) as count FROM playbook_entries');
        const recentEvents = db.exec(
          `SELECT COUNT(*) as count FROM failure_events fe ${activeCheckJoin}
           AND fe.detected_at >= datetime('now', '-24 hours')`
        );
        const recentCritical = db.exec(
          `SELECT COUNT(*) as count FROM failure_events fe ${activeCheckJoin}
           AND fe.severity = 'critical' AND fe.detected_at >= datetime('now', '-24 hours')`
        );
        const recentResults = db.exec(
          `SELECT COUNT(*) as total,
                  SUM(CASE WHEN cr.status <> 'pass' THEN 1 ELSE 0 END) as failed
           FROM check_results cr ${activeResultJoin}
           AND cr.executed_at >= datetime('now', '-24 hours')`
        );
        let uptimeSeconds = 0;
        try {
          uptimeSeconds = Math.floor(process.uptime());
        } catch { /* uptime not available */ }

        const totalResults = Number(recentResults[0]?.values[0]?.[0] || 0);
        const failedResults = Number(recentResults[0]?.values[0]?.[1] || 0);
        const errorRate24h = totalResults > 0
          ? Math.round((failedResults / totalResults) * 1000) / 10
          : 0;
        const errorBudgetObjectivePct = SELF_MONITOR_DEFAULTS.maxErrorRate * 100;

        const bootId = getBootId();
        // The reported mode must describe the adapter serving this process.
        // getDatabaseConfig() reads the environment and answers `postgres`
        // whenever DATABASE_URL is set, while boot wires the sql.js adapter,
        // so the live adapter is inspected instead (NOC-416 / NOC-414).
        const storageMode = describeActiveStorageMode(db);
        const persistenceStatus = config.getPersistenceStatus?.();

        // The deployed storage state a deploy gate can read (NOC-425): the mode
        // the environment configures (`postgres` whenever DATABASE_URL is set,
        // even while the sql.js adapter serves), the sqlite path the process
        // writes, the declared persistent mount, and the product's own on-mount
        // decision. Read at request time through the connection helpers so the
        // published facts never disagree with the boot decisions.
        //
        // `persistence.lastPersistedImageDigest` / `lastPersistedImageBytes`
        // (NOC-427) describe the durable file's own bytes after the last
        // acknowledged write, so the deploy gate can verify a real acknowledged
        // write - write a marker through the acknowledged path, then observe the
        // file-derived fact change - instead of inferring durability from an
        // idle timer rewriting a byte-identical image.
        const configuredStorageMode = getDatabaseConfig().mode;
        const storagePath = getSqliteDatabasePath();
        const persistentMountPath = getPersistentMountPath();
        const storageOnPersistentMount = isPathOnPersistentMount(storagePath);
        // The device identity of the same file (NOC-425). The path-prefix fact
        // above is advisory for a directory the product creates itself, so the
        // gate also reads the resolved mount point that carries the file's
        // `major:minor`. This is a path check plus a device check, and it is
        // `null` - never a pass - when `/proc/self/mountinfo` cannot be read.
        const durableFile: MountIdentity = resolveMountIdentity(storagePath, persistentMountPath);

        const selfMonitor = {
          status: 'ok',
          timestamp: new Date().toISOString(),
          uptimeSeconds,
          storageMode,
          configuredStorageMode,
          storagePath,
          persistentMountPath,
          bootId,
          build: resolveBuildIdentity(),
          persistence: persistenceStatus
            ? {
                persistIntervalSeconds: persistenceStatus.persistIntervalSeconds,
                lastPersistedAt: persistenceStatus.lastPersistedAt,
                lastPersistedImageDigest: persistenceStatus.lastPersistedImageDigest,
                lastPersistedImageBytes: persistenceStatus.lastPersistedImageBytes,
                storageOnPersistentMount,
                durableFile: storageMode === 'sqlite' ? durableFile : null,
              }
            : {
                persistIntervalSeconds: null,
                lastPersistedAt: null,
                lastPersistedImageDigest: null,
                lastPersistedImageBytes: null,
                storageOnPersistentMount,
                durableFile: storageMode === 'sqlite' ? durableFile : null,
              },
          stats: {
            checks: checkCount[0]?.values[0]?.[0] || 0,
            failureEvents: eventCount[0]?.values[0]?.[0] || 0,
            playbookEntries: playbookCount[0]?.values[0]?.[0] || 0,
            incidentsLast24h: recentEvents[0]?.values[0]?.[0] || 0,
            criticalLast24h: recentCritical[0]?.values[0]?.[0] || 0,
          },
          slo: {
            errorRate24h,
            errorBudgetObjectivePct,
            errorBudgetStatus: computeErrorBudgetStatus(errorRate24h, errorBudgetObjectivePct),
          },
        };
        res.writeHead(200);
        res.end(JSON.stringify(selfMonitor));
        return;
      }

      // The durability probe a deploy gate reads (NOC-432): the marker a gate
      // wrote through the acknowledged lead path, answered from a fresh read of
      // the durable file rather than from the in-memory image this process
      // serves. A health request without a marker never reaches the file.
      if (path === '/api/health/durability-check' || path === '/api/health/durability-check/') {
        const marker = parsedUrl.searchParams.get('marker');
        let checked: Awaited<ReturnType<typeof checkDurableFile>>;
        try {
          checked = await checkDurableFile(durableDatabasePath(), marker ?? undefined);
        } catch (err: any) {
          if (err instanceof InvalidMarkerError) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: 'invalid durability marker' }));
            return;
          }
          // A file that cannot be read is not an absent write: answer 500 and
          // name the failure, so a gate never reads it as `present: false`.
          res.writeHead(500);
          res.end(JSON.stringify({ error: 'durability check failed' }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ status: 'ok', marker, ...checked }));
        return;
      }

      res.writeHead(404);
      res.end(JSON.stringify({ error: 'Not found', available: ['/api/remediation/runs', '/api/events', '/api/check-results', '/api/playbook', '/api/playbook/search', '/api/playbook/match', '/api/playbook/correlations', '/api/playbook/remediate', '/api/playbook/remediation-logs', '/api/dependencies', '/api/dependencies/updates', '/api/remediation/policies', '/api/remediation/approve', '/api/remediation/reject', '/api/remediation/retry', '/api/alerting/channels', '/api/alerting/rules', '/api/alerting/log', '/api/alerting/escalation', '/api/notifications/channels', '/api/notifications/send', '/api/notifications/deliver', '/api/x/auth', '/api/x/callback', '/api/x/status', '/api/x/refresh', '/api/x/schedule', '/api/x/schedule-thread', '/api/x/post', '/api/x/posts', '/api/leads', '/api/health', '/api/health/durability-check', '/api/monitors', '/api/incidents', '/api/dependency-health', '/api/activity', '/api/webhooks/clerk', '/api/teams', '/api/teams/:id', '/api/teams/:id/members', '/api/teams/:id/members/:userId', '/api/teams/:id/workspace', '/api/teams/:id/invitations', '/api/invitations/:token', '/api/invitations/:token/accept', '/api/onboarding/start', '/api/onboarding/:sessionId/status', '/api/onboarding/:sessionId/step', '/api/onboarding/:sessionId/complete', '/api/playbooks/custom', '/api/playbooks/custom/:id', '/api/playbooks/custom/:id/publish', '/api/playbooks/custom/:id/nodes', '/api/playbooks/custom/:id/versions', '/api/playbooks/custom/:id/versions/:versionId', '/api/reports/incident-trends', '/api/reports/uptime-stats', '/api/reports/playbook-effectiveness', '/api/reports/team-summary', '/api/performance/latency', '/api/alerting/escalation', '/api/alerting/self-monitor'] }));
    } catch (err: any) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: err.message }));
    }
  });

  server.listen(config.port, () => {
    console.log(`[Nightlamp] API server listening on port ${config.port}`);
  });

  return server;
}
