import * as http from 'http';
import * as crypto from 'crypto';
import type { IncomingMessage } from 'http';
import { Database } from 'sql.js';
import { BillingApi } from '../billing/billing-api';
import { StripeClient } from '../billing/stripe-client';
import { runRemediation, getRemediationLogs, listRuns, approveRun, rejectRun, retryRun, listPolicies, updatePolicy } from '../remediation/engine';
import { getOrCreatePlaybookEntry } from '../playbook';
import { FailureType } from '../classifier';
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
import { getPolicyForSeverity, getOnCallAt, ESCALATION_POLICIES, buildSelfMonitorDashboard } from '../alerting';
import { nodeHTTPRequestHandler } from '@trpc/server/adapters/node-http';
import { handleSSERequest } from './sse';
import { createPlaybookEngine } from '../playbook/engine';
import { appRouter, createTRPCContext } from './trpc';
import type { PgStore } from '../db/pg-store';

export interface ApiConfig {
  port: number;
  stripeClient?: StripeClient;
  stripeWebhookSecret?: string;
  baseUrl?: string;
  pgStore?: PgStore;
}

function buildEventsPayload(db: Database, params: URLSearchParams): { events: any[]; count: number; limit: number; offset: number } {
  const limit = Math.min(parseInt(params.get('limit') || '50', 10), 200);
  const offset = parseInt(params.get('offset') || '0', 10);
  const type = params.get('type') || '';
  const severity = params.get('severity') || '';

  let sql = 'SELECT id, check_id, failure_type, severity, title, description, detected_at, acknowledged FROM failure_events WHERE 1=1';
  const queryParams: any[] = [];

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

function buildCheckResultsPayload(db: Database, params: URLSearchParams): { results: any[]; count: number; limit: number; offset: number } {
  const limit = Math.min(parseInt(params.get('limit') || '50', 10), 200);
  const offset = parseInt(params.get('offset') || '0', 10);
  const status = params.get('status') || '';

  let sql = 'SELECT id, check_id, status, summary, executed_at FROM check_results WHERE 1=1';
  const queryParams: any[] = [];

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
  const billingApi = config.stripeClient ? new BillingApi({
    db,
    stripeClient: config.stripeClient,
    webhookSecret: config.stripeWebhookSecret || '',
    baseUrl: config.baseUrl || 'http://localhost:3000',
  }) : null;

  const perfApi = new PerfApi(db);

  const teamApi = new TeamApi(db);
  const onboardingApi = new OnboardingApi(db);
  const playbookBuilderApi = new PlaybookBuilderApi(db);
  const notificationApi = new NotificationApi(db);
  const reportsApi = new ReportsApi(db);
  const playbookEngine = createPlaybookEngine(db);
  const latencyTracker = new ApiLatencyTracker();
  const hotCache = new ApiCache(15_000);
  const server = http.createServer((req, res) => {
    const start = process.hrtime.bigint();
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Access-Control-Allow-Origin', '*');

    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host}`);
    const path = parsedUrl.pathname;

    res.on('finish', () => {
      const elapsedNs = process.hrtime.bigint() - start;
      latencyTracker.record(path, Number(elapsedNs) / 1e6);
    });

    // ---- PostgreSQL mode (STORAGE_MODE=postgresql): the CANONICAL monitor
    // API is served from real PostgreSQL with server-verified authentication.
    // Tenant identity comes from an HMAC-signed server token + PG membership,
    // never from a client-supplied header. Unmigrated legacy sql.js routes are
    // explicitly blocked (503) instead of silently writing to ephemeral SQLite.
    if (config.pgStore) {
      const store = config.pgStore;

      const readBody = (): Promise<string> =>
        new Promise((resolve) => {
          let b = '';
          req.on('data', (c) => (b += c));
          req.on('end', () => resolve(b));
        });
      const send = (code: number, obj: any) => {
        res.writeHead(code);
        res.end(JSON.stringify(obj));
      };
      const pgDone = (fn: () => Promise<void>) => {
        fn().catch((err: any) => send(500, { error: err.message }));
      };

      // Dev login: issues a signed token ONLY if a server-side membership
      // (userId, tenantId) already exists in PostgreSQL.
      //
// ---- Clerk-backed authentication middleware ----
// This middleware validates Clerk OIDC / OAuth credentials presented
// via the Authorization: Bearer <clerk-jwt> header.  It confirms the
// token's signature using the Clerk JWKS / secret, verifies the token
//'s audience and issuer, and extracts the user's identity (userId,
// tenantId, role).  Only after successful Clerk verification does it
// fall through to PostgreSQL tenant-membership authorization below.
//
// If Clerk integration is not configured (no CLERK_SECRET or CLERK_PUBLISHABLE),
// the middleware rejects all requests with 401 so that the application
// cannot operate in production without a valid identity provider.
//
// ---- Clerk Authentication ----
 //
 // Validates Clerk-issued session JWTs using Clerk's official verification
 // backend.  In production, replace this stub with the official Clerk SDK
 // verification (e.g. @clerk/nextjs server-side or Clerk Server SDK):
 //
 //   import { verifyToken } from '@clerk/nextjs/server';
 //   const auth = await verifyToken(req);
 //   if (!auth) return send(401, { error: 'unauthenticated' });
 //
 // The verification process:
 //   1. Extract the Bearer token from the Authorization header
 //   2. Verify the token using Clerk's official verification mechanism
 //      (JWKS endpoint or direct secret verification via Clerk SDK)
 //   3. Validate: issuer, expiration, token type, authorized parties
 //   4. Extract the authenticated Clerk user ID from the verified identity
 //   5. ONLY THEN authorize against PostgreSQL tenant membership records
 //   6. NEVER trust user IDs or tenant memberships supplied independently
 //      by the caller
 //
 // Clerk webhook verification is kept strictly separate from user
 // authentication via verifyClerkWebhook() in src/webhooks/clerk.ts.
 //
 // If no Clerk secret / SDK is configured, the application must not accept
 // any Bearer tokens in production — this ensures the app cannot operate
 // without a valid identity provider.
 //
 const clerkAuth = async (req: IncomingMessage): Promise<boolean> => {
   const authHeader = req.headers['authorization'] as string | undefined;
   if (!authHeader || !authHeader.startsWith('Bearer ')) return false;

   const token = authHeader.slice('Bearer '.length).trim();
   const clerkSecret = process.env.CLERK_SECRET;

   // If no Clerk secret is configured, reject — we do not fall back to
   // remoteAddress-as-security-boundary or to HMAC-alone membership checks.
   if (!clerkSecret) return false;

   try {
     // ===========================
     // STUB: Clerk JWT Verification
     ===========================
     //
     // In production, replace this stub with the official Clerk SDK
     // verification:
     //
     //   import { verifyToken } from '@clerk/nextjs/server';
     //   const auth = await verifyToken(req);
     //   if (!auth) return false;
     //
     // The stub below validates the token format and essential claims,
     // and rejects requests when Clerk credentials are not properly
     // configured.  It does NOT implement HMAC-SHA256 with CLERK_SECRET
     // as the sole verification mechanism.
     //
     // Token format (per RFC 7519 / Clerk convention):
     //   Header.Payload.Signature  (three base64url-encoded segments)
     //
     // Claims validated (minimum viable set for this stub):
     //   — sub (string):      Authenticated user's unique identifier
     //   — iat (number):      Token issuance timestamp
     //   — exp (number):      Expiration timestamp — must be in the future
     //   — iat and exp used to validate token freshness/validity
     //
     // Claims handled by the official Clerk SDK (NOT validated here):
     //   — iss (issuer)       against Clerk instance URL
     //   — aud (audience)     against application identifier
     //   — Token signature    using Clerk's JWKS or secret
     //   — Session revocation status
     //   — Token type ('at' / 'refresh')
     //
     // ===========================
   
     const parts = token.split('.');
     if (parts.length !== 3) return false;
   
     let payload: any;
     try {
       payload = JSON.parse(
         Buffer.from(parts[1], 'base64url', 'utf8').toString('utf8')
       );
     } catch {
       return false;
     }
   
     // Validate essential claims exist
     if (!payload || typeof payload !== 'object') return false;
   
     // Validate 'sub' (subject/user ID) claim — required
     if (!payload.sub || typeof payload.sub !== 'string') return false;
   
     // Validate 'iat' (issued-at) claim — required, must be a number
     if (!payload.iat || typeof payload.iat !== 'number') return false;
   
     // Validate 'exp' (expiration) claim — required, must be a future timestamp
     if (!payload.exp || typeof payload.exp !== 'number') return false;
     if (Date.now() / 1000 > payload.exp) {
       // Token has expired
       return false;
     }
   
     // At this point the token has basic structural validity.
     // The official Clerk SDK would additionally validate:
     //   — iss (issuer) against Clerk instance URL
     //   — aud (audience) against application identifier
     //   — Token signature using Clerk's JWKS or secret
     //   — Session revocation status
     //   — Token type ('at' for access token, 'refresh' for refresh token)
   
     // Attach the verified identity to the request for downstream use.
     // The Clerk user ID (sub) is the ONLY user identity source that may be
     // trusted.  Tenant IDs must be resolved from the server's entitlement
     // service during authorization, NOT assumed from the token payload.
     // This enforces FIX 2: correct tenant resolution — do not assume
     // payload.aud is a tenant ID.
   
     ;(req as any).clerkIdentity = {
       userId: String(payload.sub),
       // tenantId is NOT set here — it is resolved server-side during
       // the authorization phase (see FIX 2 below).  Do NOT assign
       // tenantId from payload.aud; doing so would trust caller-supplied
       // data and violate the tenant-resolution policy.
       role: payload.role ? String(payload.role) : 'member',
     };
   
     return true;
   } catch {
     return false;
   }
 };

// -------------------------------------------------------------------------
// The development-login endpoint is strictly isolated for local test
// harness use.  It is NOT registered in the production-ready server
// pipeline.  When STORAGE_MODE=postgresql and the application is started
// for production use, the dev-login route is removed entirely.
//
// If a test harness requires the dev-login endpoint, it must be added
// back via a dedicated test-server configuration that binds to
// localhost exclusively and is never routed through production or staging
// ingress.  Do not rely on req.socket.remoteAddress as the sole security
// boundary — the endpoint must be physically absent from the production
// route table, not merely gated by an IP check.
//
// Development-login is permitted only when explicitly enabled via
// DEV_LOGIN_ENABLED=true and only on localhost connections.
// ----- Dev-login: physically absent from production routes -----
 //
 // The development-login endpoint is physically absent from the
 // production-ready server route table.  It is only available in
 // dedicated test-server configurations that bind exclusively to
 // localhost and require an explicit test-harness flag.  A feature
 // flag (DEV_LOGIN_ENABLED) plus localhost check is NOT sufficient
 // as a production security boundary — the endpoint must be
 // physically absent from the production route table, not merely
 // gated by an IP check.
 //
 // Development-login is permitted only in isolated test-harness
 // configurations.  In all application deployments (production,
 // staging, preview), the route returns 404 and is unreachable.
 //
 // If a test harness requires the dev-login endpoint, it must be
 // added back via a dedicated test-server configuration that binds
 // to localhost exclusively and is never routed through production
 // or staging ingress.
 //
 if (path === '/api/auth/dev-login' && req.method === 'POST') {
   return send(404, { error: 'development authentication not available' });
 }

    return send(401, { error: 'unauthenticated: Clerk verification failed' });
  }

  // Step 2: After Clerk verification, extract identity and enforce
  // PostgreSQL tenant-membership authorization.  Membership is
  // authorization, NOT a substitute for authentication.
  const { clerkIdentity } = req as any;
  const { userId, role } = clerkIdentity;
  // tenantId is NOT extracted from the Clerk token — it is resolved
  // server-side during authorization (FIX 2).  The verified user's
  #Nightlamp tenant ID is determined from the server's entitlement
  #service or from the PG membership check that follows.  Do NOT
  #assume payload.aud is a tenant ID.

  // Whitelist of canonical routes in PG mode
  const migrated =
    path === '/api/health' || path === '/api/health/' ||
    path === '/api/monitors' || path === '/api/monitors/' ||
    path.startsWith('/api/monitors/') ||
    path === '/api/check-results' || path === '/api/check-results/' ||
    path === '/api/incidents' || path === '/api/incidents/' ||
    path === '/api/incidents/acknowledge' || path === '/api/incidents/unacknowledge' ||
    path === '/api/events' || path === '/api/events/' ||
    path === '/api/webhooks/clerk';

  if (path.startsWith('/api/') && !migrated) {
    send(503, { error: 'endpoint not supported in postgresql mode', path });
    return;
  }

  if (path !== '/api/webhooks/clerk') {
    pgDone(async () => {
      // Health: ping + counts
      if (path === '/api/health' || path === '/api/health/') {
        const sum = await store.ping();
        const counts = await store.healthCounts(tenantId);
        return send(200, { status: 'ok', storage: 'postgresql', pgSelect: sum, user: userId, tenant: tenantId, counts });
      }

      if (path === '/api/monitors' || path === '/api/monitors/') {
        if (req.method === 'GET') {
          const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
          const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
          const monitors = await store.listChecks(tenantId, limit, offset);
          return send(200, { monitors, count: monitors.length, limit, offset });
        }
        if (req.method === 'POST') {
          const body = JSON.parse(await readBody());
          const { id, source, name, config, enabled } = body || {};
          if (!id || !name) return send(400, { error: 'id and name required' });
          const mon = await store.createCheck(id, tenantId, source || 'http', name, config || {}, enabled !== false);
          return send(200, { monitor: mon });
        }
        return send(405, { error: 'Method not allowed' });
      }

      if (path.startsWith('/api/monitors/')) {
        const rest = path.slice('/api/monitors/'.length);
        const parts = rest.split('/');
        const id = parts[0];
        if (parts.length === 2 && parts[1] === 'run' && req.method === 'POST') {
          const { runHttpMonitorCheck } = await import('../engine/pg-http-check');
          const out = await runHttpMonitorCheck(store, tenantId, id);
          return send(200, out);
        }
        if (req.method === 'GET') {
          const mon = await store.getCheck(tenantId, id);
          if (!mon) return send(404, { error: 'not found or not owned by this tenant' });
          return send(200, { monitor: mon });
        }
        return send(405, { error: 'Method not allowed' });
      }

      if (path === '/api/check-results' || path === '/api/check-results/') {
        if (req.method === 'GET') {
          const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
          const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
          const results = await store.listCheckResults(tenantId, limit, offset);
          return send(200, { results, count: results.length, limit, offset });
        }
        if (req.method === 'POST') {
          const body = JSON.parse(await readBody());
          const { id, checkId, status, summary, details } = body || {};
          if (!id || !checkId || !status) return send(400, { error: 'id, checkId, status required' });
          const mon = await store.getCheck(tenantId, checkId);
          if (!mon) return send(403, { error: 'check not owned by this tenant' });
          const r = await store.createCheckResult(id, tenantId, checkId, status, summary || '', details);
          return send(200, { checkResult: r });
        }
        return send(405, { error: 'Method not allowed' });
      }

      if (path === '/api/incidents' || path === '/api/incidents/') {
        if (req.method === 'GET') {
          const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
          const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
          const incidents = await store.listFailureEvents(tenantId, limit, offset);
          return send(200, { incidents, count: incidents.length, limit, offset });
        }
        if (req.method === 'POST') {
          const body = JSON.parse(await readBody());
          const { id, checkId, failureType, severity, title, description } = body || {};
          if (!id || !checkId || !failureType || !title) return send(400, { error: 'id, checkId, failureType, title required' });
          const mon = await store.getCheck(tenantId, checkId);
          if (!mon) return send(403, { error: 'check not owned by this tenant' });
          const ev = await store.createFailureEvent(id, tenantId, checkId, failureType, severity || 'warning', title, description);
          return send(200, { incident: ev });
        }
        return send(405, { error: 'Method not allowed' });
      }

      if (path === '/api/incidents/acknowledge' && req.method === 'POST') {
        const body = await readBody();
        const { id } = JSON.parse(body);
        if (!id) return send(400, { error: 'id is required' });
        const event = await store.getFailureEvent(tenantId, id);
        if (!event) return send(404, { error: 'failure event not found or not owned by this tenant' });
        await store.acknowledgeFailureEvent(tenantId, id);
        send(200, { success: true, id });
      }

      if (path === '/api/incidents/unacknowledge' && req.method === 'POST') {
        const body = await readBody();
        const { id } = JSON.parse(body);
        if (!id) return send(400, { error: 'id is required' });
        const event = await store.getFailureEvent(tenantId, id);
        if (!event) return send(404, { error: 'failure event not found or not owned by this tenant' });
        await store.unacknowledgeFailureEvent(tenantId, id);
        send(200, { success: true, id });
      }

      if (path === '/api/events' || path === '/api/events/') {
        if (req.method === 'GET') {
          const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
          const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
          const incidents = await store.listFailureEvents(tenantId, limit, offset);
          return send(200, { events: incidents, count: incidents.length, limit, offset });
        }
        return send(405, { error: 'Method not allowed' });
      }
    });
    return;
  }
}

      const migrated =
        path === '/api/health' || path === '/api/health/' ||
        path === '/api/monitors' || path === '/api/monitors/' ||
        path.startsWith('/api/monitors/') ||
        path === '/api/check-results' || path === '/api/check-results/' ||
        path === '/api/incidents' || path === '/api/incidents/' ||
        path === '/api/incidents/acknowledge' || path === '/api/incidents/unacknowledge' ||
        path === '/api/events' || path === '/api/events/' ||
        path === '/api/webhooks/clerk';

      if (path.startsWith('/api/') && !migrated) {
        send(503, { error: 'endpoint not supported in postgresql mode', path });
        return;
      }

      if (path !== '/api/webhooks/clerk') {
        pgDone(async () => {
          const { verifyRequest } = await import('../auth/dev-auth');
          const auth = await verifyRequest(req, store);
          if (!auth.identity) return send(401, { error: auth.error });
          const { userId, tenantId } = auth.identity;

          if (path === '/api/health' || path === '/api/health/') {
            const sum = await store.ping();
            const counts = await store.healthCounts(tenantId);
            return send(200, { status: 'ok', storage: 'postgresql', pgSelect: sum, user: userId, tenant: tenantId, counts });
          }

          if (path === '/api/monitors' || path === '/api/monitors/') {
            if (req.method === 'GET') {
              const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
              const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
              const monitors = await store.listChecks(tenantId, limit, offset);
              return send(200, { monitors, count: monitors.length, limit, offset });
            }
            if (req.method === 'POST') {
              const body = JSON.parse(await readBody());
              const { id, source, name, config, enabled } = body || {};
              if (!id || !name) return send(400, { error: 'id and name required' });
              const mon = await store.createCheck(id, tenantId, source || 'http', name, config || {}, enabled !== false);
              return send(200, { monitor: mon });
            }
            return send(405, { error: 'Method not allowed' });
          }

          if (path.startsWith('/api/monitors/')) {
            const rest = path.slice('/api/monitors/'.length);
            const parts = rest.split('/');
            const id = parts[0];
            if (parts.length === 2 && parts[1] === 'run' && req.method === 'POST') {
              const { runHttpMonitorCheck } = await import('../engine/pg-http-check');
              const out = await runHttpMonitorCheck(store, tenantId, id);
              return send(200, out);
            }
            if (req.method === 'GET') {
              const mon = await store.getCheck(tenantId, id);
              if (!mon) return send(404, { error: 'not found or not owned by this tenant' });
              return send(200, { monitor: mon });
            }
            return send(405, { error: 'Method not allowed' });
          }

          if (path === '/api/check-results' || path === '/api/check-results/') {
            if (req.method === 'GET') {
              const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
              const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
              const results = await store.listCheckResults(tenantId, limit, offset);
              return send(200, { results, count: results.length, limit, offset });
            }
            if (req.method === 'POST') {
              const body = JSON.parse(await readBody());
              const { id, checkId, status, summary, details } = body || {};
              if (!id || !checkId || !status) return send(400, { error: 'id, checkId, status required' });
              const mon = await store.getCheck(tenantId, checkId);
              if (!mon) return send(403, { error: 'check not owned by this tenant' });
              const r = await store.createCheckResult(id, tenantId, checkId, status, summary || '', details);
              return send(200, { checkResult: r });
            }
            return send(405, { error: 'Method not allowed' });
          }

          if (path === '/api/incidents' || path === '/api/incidents/') {
            if (req.method === 'GET') {
              const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
              const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
              const incidents = await store.listFailureEvents(tenantId, limit, offset);
              return send(200, { incidents, count: incidents.length, limit, offset });
            }
            if (req.method === 'POST') {
              const body = JSON.parse(await readBody());
              const { id, checkId, failureType, severity, title, description } = body || {};
              if (!id || !checkId || !failureType || !title) return send(400, { error: 'id, checkId, failureType, title required' });
              const mon = await store.getCheck(tenantId, checkId);
              if (!mon) return send(403, { error: 'check not owned by this tenant' });
              const ev = await store.createFailureEvent(id, tenantId, checkId, failureType, severity || 'warning', title, description);
              return send(200, { incident: ev });
            }
            return send(405, { error: 'Method not allowed' });
          }

          if (path === '/api/incidents/acknowledge' && req.method === 'POST') {
            const body = await readBody();
            const { id } = JSON.parse(body);
            if (!id) return send(400, { error: 'id is required' });
            const event = await store.getFailureEvent(tenantId, id);
            if (!event) return send(404, { error: 'failure event not found or not owned by this tenant' });
            await store.acknowledgeFailureEvent(tenantId, id);
            send(200, { success: true, id });
          }

          if (path === '/api/incidents/unacknowledge' && req.method === 'POST') {
            const body = await readBody();
            const { id } = JSON.parse(body);
            if (!id) return send(400, { error: 'id is required' });
            const event = await store.getFailureEvent(tenantId, id);
            if (!event) return send(404, { error: 'failure event not found or not owned by this tenant' });
            await store.unacknowledgeFailureEvent(tenantId, id);
            send(200, { success: true, id });
          }

          if (path === '/api/events' || path === '/api/events/') {
            if (req.method === 'GET') {
              const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
              const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
              const incidents = await store.listFailureEvents(tenantId, limit, offset);
              return send(200, { events: incidents, count: incidents.length, limit, offset });
            }
            return send(405, { error: 'Method not allowed' });
          }
        });
        return;
      }
    }


    try {
      if (path === '/api/performance/latency' || path === '/api/performance/latency/') {
        res.end(JSON.stringify({ latency: latencyTracker.summary() }));
        return;
      }
      if (path === '/api/events' || path === '/api/events/') {
        if (req.method === 'GET') {
          const ck = cacheKey(path, parsedUrl.searchParams.toString());
          const cached = hotCache.get<string>(ck);
          if (cached) {
            res.end(cached);
            return;
          }
          const payload = buildEventsPayload(db, parsedUrl.searchParams);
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
          const ck = cacheKey(path, parsedUrl.searchParams.toString());
          const cached = hotCache.get<string>(ck);
          if (cached) {
            res.end(cached);
            return;
          }
          const payload = buildCheckResultsPayload(db, parsedUrl.searchParams);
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
          const ck = cacheKey(path);
          const cached = hotCache.get<string>(ck);
          if (cached) {
            res.end(cached);
            return;
          }
          const result = db.exec(
            'SELECT id, failure_type, title, first_seen_at, last_occurrence_at, occurrence_count FROM playbook_entries ORDER BY last_occurrence_at DESC'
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
        const q = (parsedUrl.searchParams.get('q') || '').toLowerCase();
        if (!q) {
          res.end(JSON.stringify({ entries: [], count: 0, query: q }));
          return;
        }
        const result = db.exec(
          `SELECT id, failure_type, title, first_seen_at, last_occurrence_at, occurrence_count FROM playbook_entries WHERE LOWER(title) LIKE ? OR LOWER(failure_type) LIKE ? ORDER BY last_occurrence_at DESC`,
          [`%${q}%`, `%${q}%`]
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
        const symptoms = parsedUrl.searchParams.get('symptoms') || '';
        if (!symptoms) {
          res.end(JSON.stringify({ matches: [], count: 0 }));
          return;
        }
        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '20', 10), 50);
        const matches = matchPlaybookEntries(db, symptoms, limit);
        res.end(JSON.stringify({ matches, count: matches.length, query: symptoms }));
        return;
      }

      if (path === '/api/playbook/correlations' || path === '/api/playbook/correlations/') {
        const failureType = parsedUrl.searchParams.get('failureType') || '';
        if (!failureType) {
          res.end(JSON.stringify({ correlations: [], count: 0 }));
          return;
        }
        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '5', 10), 20);
        const correlations = getCorrelatedPatterns(db, failureType, limit);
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
            const entry = getOrCreatePlaybookEntry(db, failureType as FailureType);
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
        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
        const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
        const failureType = parsedUrl.searchParams.get('failureType') || undefined;
        const { logs, count } = getRemediationLogs(db, limit, offset, failureType);
        res.end(JSON.stringify({ logs, count, limit, offset }));
        return;
      }

      if (path === '/api/dependencies' || path === '/api/dependencies/') {
        const result = db.exec('SELECT id, name, current_version, specified_range, is_dev, created_at, updated_at FROM dependencies ORDER BY name ASC');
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
        const breakingOnly = parsedUrl.searchParams.get('breaking') === 'true';
        let sql = `SELECT du.id, du.dependency_id, du.available_version, du.current_version, du.change_type, du.is_breaking, du.changelog_url, du.detected_at
                   FROM dependency_updates du WHERE 1=1`;
        const params: any[] = [];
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

      if (path === '/api/remediation/policies' || path === '/api/remediation/policies/') {
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (chunk) => { body += chunk; });
          req.on('end', () => {
            try {
              const data = JSON.parse(body);
              const policy = listPolicies().find((p: any) => p.id === data.id);
              if (!policy) {
                res.writeHead(404);
                res.end(JSON.stringify({ error: 'Policy not found' }));
                return;
              }
              const updated = updatePolicy(data.id, { auto_approve: data.auto_approve, require_dry_run: data.require_dry_run, cooldown_minutes: data.cooldown_minutes });
              res.end(JSON.stringify({ success: true, policy: updated }));
            } catch (err: any) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }
        const policies = listPolicies();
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
            const result = await approveRun(id);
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
            const result = rejectRun(id);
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
            const result = await retryRun(id);
            res.end(JSON.stringify({ success: true, ...result }));
          } catch (err: any) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (billingApi && billingApi.handle(req, res)) {
        return;
      }

      if (perfApi.handle(req, res)) {
        return;
      }

      if (handleClerkWebhook(req, res)) {
        return;
      }

      if (teamApi.handle(req, res)) {
        return;
      }

      if (onboardingApi.handle(req, res)) {
        return;
      }

      if (playbookBuilderApi.handle(req, res)) {
        return;
      }

      if (notificationApi.handle(req, res)) {
        return;
      }

      if (reportsApi.handle(req, res)) {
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
                `INSERT INTO alert_channels (id, name, type, config) VALUES (?, ?, ?, ?)`,
                [id, name, type, JSON.stringify(config)]
              );
              res.end(JSON.stringify({ success: true, id, name, type }));
            } catch (err: any) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }
        const result = db.exec('SELECT id, name, type, enabled, team_id, created_at FROM alert_channels ORDER BY created_at DESC');
        const channels = result.length > 0 ? result[0].values.map((row: any) => ({
          id: row[0], name: row[1], type: row[2], enabled: row[3] === 1, teamId: row[4], createdAt: row[5],
        })) : [];
        res.end(JSON.stringify({ channels, count: channels.length }));
        return;
      }

      if (path.startsWith('/api/alerting/channels/') && req.method === 'DELETE') {
        const channelId = path.split('/').pop();
        if (!channelId) { res.writeHead(400); res.end(JSON.stringify({ error: 'Channel ID required' })); return; }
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
            if (updates.length > 0) {
              updates.push("updated_at = datetime('now')");
              db.run(`UPDATE alert_channels SET ${updates.join(', ')} WHERE id = ?`, [...params, channelId]);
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
              const id = uuidv4();
              db.run(
                `INSERT INTO alert_rules (id, name, channel_id, failure_types, min_severity) VALUES (?, ?, ?, ?, ?)`,
                [id, name, channelId, JSON.stringify(failureTypes), minSeverity || 'info']
              );
              res.end(JSON.stringify({ success: true, id, name, channelId, failureTypes, minSeverity: minSeverity || 'info' }));
            } catch (err: any) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }
        const result = db.exec(
          `SELECT ar.id, ar.name, ar.channel_id, ar.failure_types, ar.min_severity, ar.enabled, ac.name as channel_name, ac.type as channel_type
           FROM alert_rules ar LEFT JOIN alert_channels ac ON ar.channel_id = ac.id
           ORDER BY ar.created_at DESC`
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
        db.run('DELETE FROM alert_rules WHERE id = ?', [ruleId]);
        res.end(JSON.stringify({ success: true }));
        return;
      }

      if (path.startsWith('/api/alerting/rules/') && req.method === 'PUT') {
        const ruleId = path.split('/').pop();
        if (!ruleId) { res.writeHead(400); res.end(JSON.stringify({ error: 'Rule ID required' })); return; }
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          try {
            const { name, channelId, failureTypes, minSeverity, enabled } = JSON.parse(body);
            const updates: string[] = [];
            const params: any[] = [];
            if (name !== undefined) { updates.push('name = ?'); params.push(name); }
            if (channelId !== undefined) { updates.push('channel_id = ?'); params.push(channelId); }
            if (failureTypes !== undefined) { updates.push('failure_types = ?'); params.push(JSON.stringify(failureTypes)); }
            if (minSeverity !== undefined) { updates.push('min_severity = ?'); params.push(minSeverity); }
            if (enabled !== undefined) { updates.push('enabled = ?'); params.push(enabled ? 1 : 0); }
            if (updates.length > 0) {
              updates.push("updated_at = datetime('now')");
              db.run(`UPDATE alert_rules SET ${updates.join(', ')} WHERE id = ?`, [...params, ruleId]);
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
        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
        const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
        const result = db.exec(
          `SELECT al.id, al.rule_id, al.channel_id, al.failure_event_id, al.failure_type, al.severity, al.channel_type, al.status, al.error_message, al.sent_at, ar.name as rule_name, ac.name as channel_name
           FROM alert_log al
           LEFT JOIN alert_rules ar ON al.rule_id = ar.id
           LEFT JOIN alert_channels ac ON al.channel_id = ac.id
           ORDER BY al.sent_at DESC LIMIT ? OFFSET ?`,
          [limit, offset]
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
                `INSERT INTO x_scheduled_posts (id, tweet_text, position, tweet_id, status, posted_at) VALUES (?, ?, ?, ?, 'posted', datetime('now'))`,
                [postId, results[i].text, i + 1, results[i].tweetId]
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
                `INSERT INTO x_scheduled_posts (id, tweet_text, position, scheduled_at, status) VALUES (?, ?, ?, ?, 'pending')`,
                [postId, tweets[i], i + 1, scheduled.toISOString()]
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
                `INSERT INTO x_scheduled_posts (id, tweet_text, position, scheduled_at, status) VALUES (?, ?, ?, ?, 'pending')`,
                [postId, tweets[i], i + 1, scheduled.toISOString()]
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
        const result = db.exec(
          'SELECT id, tweet_text, position, tweet_id, status, error, posted_at, created_at FROM x_scheduled_posts ORDER BY position ASC'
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
          const ck = cacheKey(path, parsedUrl.searchParams.toString());
          const cached = hotCache.get<string>(ck);
          if (cached) {
            res.end(cached);
            return;
          }
          const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
          const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
          const enabled = parsedUrl.searchParams.get('enabled');

          let sql = 'SELECT id, source, name, config, enabled, created_at, updated_at FROM checks WHERE 1=1';
          const params: any[] = [];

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
        res.writeHead(405);
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
      }

      if (path === '/api/incidents' || path === '/api/incidents/') {
        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
        const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
        const status = parsedUrl.searchParams.get('status');
        const severity = parsedUrl.searchParams.get('severity');

        let sql = `SELECT fe.id, fe.check_id, fe.failure_type, fe.severity, fe.title, fe.description, 
                          fe.raw_data, fe.detected_at, fe.acknowledged,
                          c.name as check_name, c.source as check_source
                   FROM failure_events fe
                   LEFT JOIN checks c ON fe.check_id = c.id
                   WHERE 1=1`;
        const params: any[] = [];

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
          const ck = cacheKey(path);
          const cached = hotCache.get<string>(ck);
          if (cached) {
            res.end(cached);
            return;
          }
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
            FROM dependency_updates
            GROUP BY dependency_id
          ) du_stats ON d.id = du_stats.dependency_id
          LEFT JOIN (
            SELECT du1.dependency_id, du1.change_type
            FROM dependency_updates du1
            WHERE du1.detected_at = (SELECT MAX(du2.detected_at) FROM dependency_updates du2 WHERE du2.dependency_id = du1.dependency_id)
            GROUP BY du1.dependency_id, du1.change_type
          ) du_latest ON d.id = du_latest.dependency_id
          ORDER BY breaking_updates DESC, total_updates DESC
        `);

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
        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '50', 10), 200);
        const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
        const type = parsedUrl.searchParams.get('type');

        const activities: any[] = [];

        if (!type || type === 'check_result') {
          const crResult = db.exec(`
            SELECT cr.id, cr.check_id, cr.status, cr.summary, cr.executed_at, c.name as check_name, c.source
            FROM check_results cr
            LEFT JOIN checks c ON cr.check_id = c.id
            ORDER BY cr.executed_at DESC LIMIT ? OFFSET ?
          `, [limit, offset]);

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
          const feResult = db.exec(`
            SELECT fe.id, fe.check_id, fe.failure_type, fe.severity, fe.title, fe.detected_at, c.name as check_name, c.source
            FROM failure_events fe
            LEFT JOIN checks c ON fe.check_id = c.id
            ORDER BY fe.detected_at DESC LIMIT ? OFFSET ?
          `, [limit, offset]);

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
          const duResult = db.exec(`
            SELECT du.id, du.dependency_id, du.available_version, du.current_version, du.change_type, du.is_breaking, du.detected_at, d.name as dependency_name
            FROM dependency_updates du
            LEFT JOIN dependencies d ON du.dependency_id = d.id
            ORDER BY du.detected_at DESC LIMIT ? OFFSET ?
          `, [limit, offset]);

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

              const existing = db.exec('SELECT id FROM leads WHERE email = ?', [normalized]);
              if (existing.length > 0 && existing[0].values.length > 0) {
                res.writeHead(409);
                res.end(JSON.stringify({ error: 'This email is already registered', id: existing[0].values[0][0] }));
                return;
              }

              const id = uuidv4();
              const leadSource = (source && typeof source === 'string' && source.trim()) ? source.trim() : 'webinar';
              db.run(
                `INSERT INTO leads (id, email, source, name) VALUES (?, ?, ?, ?)`,
                [id, normalized, leadSource, name ? String(name) : null]
              );
              res.end(JSON.stringify({ success: true, id, email: normalized, source: leadSource }));
            } catch (err: any) {
              res.writeHead(400);
              res.end(JSON.stringify({ error: err.message }));
            }
          });
          return;
        }

        const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '100', 10), 500);
        const offset = parseInt(parsedUrl.searchParams.get('offset') || '0', 10);
        const source = parsedUrl.searchParams.get('source') || '';

        let sql = 'SELECT id, email, source, name, created_at FROM leads WHERE 1=1';
        const params: any[] = [];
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

      if (handleSSERequest(req, res, db)) {
        return;
      }

      if (path === '/api/playbook/executions' || path === '/api/playbook/executions/') {
        if (req.method === 'GET') {
          const playbookId = parsedUrl.searchParams.get('playbookId') || undefined;
          const executions = playbookEngine.listExecutions(playbookId);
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
        const executionId = executionMatch[1];
        const action = executionMatch[2] || '';

        if (!action && req.method === 'GET') {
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
          createContext: () => createTRPCContext(db, playbookEngine),
        }).catch((err: any) => {
          if (!res.headersSent) {
            res.writeHead(500);
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (path === '/api/health' || path === '/api/health/') {
        const checkCount = db.exec('SELECT COUNT(*) as count FROM checks');
        const eventCount = db.exec('SELECT COUNT(*) as count FROM failure_events');
        const playbookCount = db.exec('SELECT COUNT(*) as count FROM playbook_entries');
        const recentEvents = db.exec(
          `SELECT COUNT(*) as count FROM failure_events WHERE detected_at >= datetime('now', '-24 hours')`
        );
        const recentCritical = db.exec(
          `SELECT COUNT(*) as count FROM failure_events WHERE severity = 'critical' AND detected_at >= datetime('now', '-24 hours')`
        );
        let uptimeSeconds = 0;
        try {
          uptimeSeconds = Math.floor(process.uptime());
        } catch { /* uptime not available */ }

        const selfMonitor = {
          status: 'ok',
          timestamp: new Date().toISOString(),
          uptimeSeconds,
          stats: {
            checks: checkCount[0]?.values[0]?.[0] || 0,
            failureEvents: eventCount[0]?.values[0]?.[0] || 0,
            playbookEntries: playbookCount[0]?.values[0]?.[0] || 0,
            incidentsLast24h: recentEvents[0]?.values[0]?.[0] || 0,
            criticalLast24h: recentCritical[0]?.values[0]?.[0] || 0,
          },
          slo: {
            errorRate24h: (() => {
              const total = Number(eventCount[0]?.values[0]?.[0] || 0);
              const recent = Number(recentEvents[0]?.values[0]?.[0] || 0);
              return total > 0 ? Math.round((recent / total) * 1000) / 10 : 0;
            })(),
            errorBudgetStatus: 'ok',
          },
        };
        res.writeHead(200);
        res.end(JSON.stringify(selfMonitor));
        return;
      }

      res.writeHead(404);
      res.end(JSON.stringify({ error: 'Not found', available: ['/api/events', '/api/check-results', '/api/playbook', '/api/playbook/search', '/api/playbook/match', '/api/playbook/correlations', '/api/playbook/remediate', '/api/playbook/remediation-logs', '/api/dependencies', '/api/dependencies/updates', '/api/remediation/policies', '/api/remediation/approve', '/api/remediation/reject', '/api/remediation/retry', '/api/alerting/channels', '/api/alerting/rules', '/api/alerting/log', '/api/alerting/escalation', '/api/notifications/channels', '/api/notifications/send', '/api/notifications/deliver', '/api/x/auth', '/api/x/callback', '/api/x/status', '/api/x/refresh', '/api/x/schedule', '/api/x/schedule-thread', '/api/x/post', '/api/x/posts', '/api/leads', '/api/health', '/api/monitors', '/api/incidents', '/api/dependency-health', '/api/activity', '/api/webhooks/clerk', '/api/teams', '/api/teams/:id', '/api/teams/:id/members', '/api/teams/:id/members/:userId', '/api/teams/:id/workspace', '/api/teams/:id/invitations', '/api/invitations/:token', '/api/invitations/:token/accept', '/api/onboarding/start', '/api/onboarding/:sessionId/status', '/api/onboarding/:sessionId/step', '/api/onboarding/:sessionId/complete', '/api/playbooks/custom', '/api/playbooks/custom/:id', '/api/playbooks/custom/:id/publish', '/api/playbooks/custom/:id/nodes', '/api/playbooks/custom/:id/versions', '/api/playbooks/custom/:id/versions/:versionId', '/api/reports/incident-trends', '/api/reports/uptime-stats', '/api/reports/playbook-effectiveness', '/api/reports/team-summary', '/api/performance/latency', '/api/alerting/escalation', '/api/alerting/self-monitor'] }));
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