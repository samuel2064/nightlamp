import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as cron from 'node-cron';
import * as dotenv from 'dotenv';
import { v4 as uuidv4 } from 'uuid';
import { getDatabaseConfig, isProduction, getBootId, shouldWarnAboutEphemeralStorage, createConnection, createPersistenceController, getPersistIntervalSeconds, type PersistenceController, type DatabaseConnection } from './db';
import { SentryConfig, SentryIssue, UptimeRobotConfig, UptimeRobotMonitor, XConfig, buildAuthorizeUrl, postThread, verifyCredentials, refreshAccessToken, exchangeCodeForToken, parseLaunchThread, isSentryConfigPlaceholder, isUptimeRobotConfigPlaceholder } from './connectors';
import { runSentryCheck, runUptimeRobotCheck, sanitizeChecks } from './engine';
import { createStripeClient } from './billing';
import { startApiServer } from './api';
import { warnIfClerkJwtAudienceConfigured } from './api/auth';
import { initEngine, setDb } from './remediation/engine';

process.on('uncaughtException', (err) => {
  console.error('[Nightlamp] UNCAUGHT EXCEPTION:', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Nightlamp] UNHANDLED REJECTION:', reason);
});

dotenv.config();

const POLL_INTERVAL_SEC = parseInt(process.env.POLL_INTERVAL_SEC || '60', 10);
const DB_PATH = process.env.DB_PATH || './data/nightlamp.db';
const PLAYBOOK_DIR = process.env.PLAYBOOK_DIR || './playbook';
const API_PORT = parseInt(process.env.PORT || process.env.API_PORT || '3001', 10);

let db: any;
let connection: DatabaseConnection | null = null;
let sentryIssueCache: SentryIssue[] = [];
let uptimeRobotMonitorCache: UptimeRobotMonitor[] = [];
let persistence: PersistenceController | null = null;
const bootId: string = getBootId();

async function init(): Promise<void> {
  warnIfClerkJwtAudienceConfigured();
  const dbConfig = getDatabaseConfig();

  console.log(`[Nightlamp] Starting with storage mode: ${dbConfig.mode}`);
  console.log(`[Nightlamp] Boot ID: ${bootId}`);

  // Warn only when the database path is on the local container filesystem (not persistent volume)
  // and we're in production. The CEO chose Option 1 (Render disk) with DB_PATH on the mount,
  // so warn when the path is NOT under the persistent disk mount point.
  const warning = shouldWarnAboutEphemeralStorage(dbConfig);
  if (warning) {
    console.warn(`\u26a0\ufe0f  [Nightlamp] ${warning}`);
  }

  console.log('[Nightlamp] Initializing health check engine...');
  connection = await createConnection(dbConfig);
  db = connection!.db;
  setDb(db);
  initEngine();

  // NOC-416: the API serves from an in-memory image, so an acknowledged write
  // only reaches durable storage when something saves it. Bound that delay explicitly
  // and publish the bound on /api/health instead of relying on a save cron.
  persistence = createPersistenceController(connection!);
  persistence.start();
  console.log(`[Nightlamp] Persisting acknowledged writes every ${getPersistIntervalSeconds()}s`);

  // Repair monitor rows left behind by older deployments: collapsed duplicate
  // monitor rows and disabled any still holding placeholder credentials.
  const sanitized = sanitizeChecks(db);
  if (sanitized.duplicatesDisabled > 0 || sanitized.placeholdersDisabled > 0) {
    console.log(
      `[Nightlamp] Monitor hygiene: ${sanitized.duplicatesDisabled} duplicate(s) disabled, ` +
      `${sanitized.placeholdersDisabled} placeholder monitor(s) disabled`
    );
    connection!.persist();
  }

  const sentryToken = process.env.SENTRY_AUTH_TOKEN;
  const sentryOrg = process.env.SENTRY_ORG_SLUG;
  const sentryProject = process.env.SENTRY_PROJECT_SLUG;
  const sentryConfig: SentryConfig | null = sentryToken && sentryOrg && sentryProject
    ? { authToken: sentryToken, orgSlug: sentryOrg, projectSlug: sentryProject }
    : null;

  if (sentryConfig && !isSentryConfigPlaceholder(sentryConfig)) {
    const cronExpr = `*/${POLL_INTERVAL_SEC} * * * * *`;
    cron.schedule(cronExpr, async () => {
      console.log(`[Nightlamp] Running Sentry check (every ${POLL_INTERVAL_SEC}s)...`);
      try {
        const result = await runSentryCheck(db, sentryConfig, sentryIssueCache, PLAYBOOK_DIR);
        sentryIssueCache = result.issues;
        console.log(`[Nightlamp] Sentry check complete: ${result.status} - ${result.summary}`);
        if (result.failureEvents > 0) {
          console.log(`[Nightlamp] ${result.failureEvents} failure(s) detected, playbook: ${result.playbookEntries.join(', ')}`);
        }
        connection!.persist();
      } catch (err: any) {
        console.error(`[Nightlamp] Sentry check failed: ${err.message}`);
      }
    });
    console.log(`[Nightlamp] Sentry monitor scheduled: every ${POLL_INTERVAL_SEC}s`);
  } else if (sentryConfig) {
    console.log('[Nightlamp] Sentry disabled: credentials are placeholders. Set real SENTRY_AUTH_TOKEN, SENTRY_ORG_SLUG, SENTRY_PROJECT_SLUG.');
  } else {
    console.log('[Nightlamp] Sentry not configured (set SENTRY_AUTH_TOKEN, SENTRY_ORG_SLUG, SENTRY_PROJECT_SLUG)');
  }

  const uptimeRobotKey = process.env.UPTIMEROBOT_API_KEY;
  const uptimeRobotConfig: UptimeRobotConfig | null = uptimeRobotKey
    ? { apiKey: uptimeRobotKey }
    : null;

  if (uptimeRobotConfig && !isUptimeRobotConfigPlaceholder(uptimeRobotConfig)) {
    const cronExpr = `*/${POLL_INTERVAL_SEC} * * * * *`;
    cron.schedule(cronExpr, async () => {
      console.log(`[Nightlamp] Running UptimeRobot check (every ${POLL_INTERVAL_SEC}s)...`);
      try {
        const result = await runUptimeRobotCheck(db, uptimeRobotConfig, uptimeRobotMonitorCache, PLAYBOOK_DIR);
        uptimeRobotMonitorCache = result.monitors;
        console.log(`[Nightlamp] UptimeRobot check complete: ${result.status} - ${result.summary}`);
        if (result.failureEvents > 0) {
          console.log(`[Nightlamp] ${result.failureEvents} failure(s) detected, playbook: ${result.playbookEntries.join(', ')}`);
        }
        connection!.persist();
      } catch (err: any) {
        console.error(`[Nightlamp] UptimeRobot check failed: ${err.message}`);
      }
    });
    console.log(`[Nightlamp] UptimeRobot monitor scheduled: every ${POLL_INTERVAL_SEC}s`);
  } else if (uptimeRobotConfig) {
    console.log('[Nightlamp] UptimeRobot disabled: API key is a placeholder. Set a real UPTIMEROBOT_API_KEY.');
  } else {
    console.log('[Nightlamp] UptimeRobot not configured (set UPTIMEROBOT_API_KEY)');
  }

  const stripeKey = process.env.STRIPE_SECRET_KEY;
  const stripeWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const baseUrl = process.env.BASE_URL || `http://localhost:${API_PORT}`;

  if (stripeKey) {
    const stripeClient = createStripeClient({
      secretKey: stripeKey,
      priceFreeMonthly: process.env.STRIPE_PRICE_FREE_MONTHLY,
      priceProMonthly: process.env.STRIPE_PRICE_PRO_MONTHLY,
      priceProYearly: process.env.STRIPE_PRICE_PRO_YEARLY,
      priceTeamMonthly: process.env.STRIPE_PRICE_TEAM_MONTHLY,
      priceTeamYearly: process.env.STRIPE_PRICE_TEAM_YEARLY,
    });

    startApiServer(db, {
      port: API_PORT,
      stripeClient,
      stripeWebhookSecret,
      baseUrl,
      getPersistenceStatus: () => persistence?.getStatus(),
    });
    console.log(`[Nightlamp] Billing API configured (port ${API_PORT})`);
  } else {
    startApiServer(db, {
      port: API_PORT,
      getPersistenceStatus: () => persistence?.getStatus(),
    });
    console.log(`[Nightlamp] API server started without billing (port ${API_PORT})`);
    console.log('[Nightlamp] Set STRIPE_SECRET_KEY to enable subscription billing');
  }

  const xClientId = process.env.X_CLIENT_ID;
  const xClientSecret = process.env.X_CLIENT_SECRET;
  const xCallbackUrl = process.env.X_CALLBACK_URL || 'http://localhost:3001/api/x/callback';
  const xPostOnStartup = process.env.X_POST_ON_STARTUP === 'true';

  if (xClientId && xClientSecret) {
    const xConfig: XConfig = { clientId: xClientId, clientSecret: xClientSecret, callbackUrl: xCallbackUrl };

    const tokenResult = db.exec('SELECT access_token, refresh_token FROM x_tokens WHERE id = ?', ['active']);

    if (tokenResult.length > 0 && tokenResult[0].values.length > 0) {
      const accessToken = tokenResult[0].values[0][0] as string;
      const storedRefreshToken = tokenResult[0].values[0][1] as string;

      verifyCredentials(accessToken).then(async (valid) => {
        if (!valid && storedRefreshToken) {
          try {
            const refreshed = await refreshAccessToken(xConfig, storedRefreshToken);
            const expiresAt = new Date(Date.now() + refreshed.expiresIn * 1000).toISOString();
            db.run('DELETE FROM x_tokens WHERE id = ?', ['active']);
            db.run(
              `INSERT INTO x_tokens (id, access_token, refresh_token, scope, expires_at) VALUES (?, ?, ?, ?, ?)`,
              ['active', refreshed.accessToken, refreshed.refreshToken, refreshed.scope, expiresAt]
            );
            connection!.persist();
            console.log('[Nightlamp] X/Twitter token refreshed');
          } catch (err: any) {
            console.error(`[Nightlamp] X/Twitter token refresh failed: ${err.message}`);
          }
        }
      });
    }

    const scheduledPostCronExpr = `*/${Math.min(POLL_INTERVAL_SEC, 60)} * * * * *`;
    cron.schedule(scheduledPostCronExpr, async () => {
      try {
        const pendingResult = db.exec(
          `SELECT id, tweet_text, position, scheduled_at FROM x_scheduled_posts WHERE status = 'pending' AND scheduled_at <= datetime('now') ORDER BY scheduled_at ASC, position ASC`
        );
        if (pendingResult.length === 0 || !pendingResult[0].values.length) return;

        const tokenRow = db.exec('SELECT access_token FROM x_tokens WHERE id = ?', ['active']);
        if (tokenRow.length === 0 || !tokenRow[0].values.length) return;
        const accessToken = tokenRow[0].values[0][0] as string;

        const pending = pendingResult[0].values.map((row: any) => ({
          id: row[0] as string,
          text: row[1] as string,
          position: row[2] as number,
          scheduledAt: row[3] as string,
        }));

        const groups = new Map<string, typeof pending>();
        for (const p of pending) {
          const key = p.scheduledAt;
          const existing = groups.get(key) || [];
          existing.push(p);
          groups.set(key, existing);
        }

        for (const [, group] of groups) {
          group.sort((a: any, b: any) => a.position - b.position);
          const tweetTexts = group.map((p: any) => p.text);
          try {
            const results = await postThread(accessToken, tweetTexts);
            for (let i = 0; i < results.length; i++) {
              const postId = uuidv4();
              db.run(
                `UPDATE x_scheduled_posts SET tweet_id = ?, status = 'posted', posted_at = datetime('now') WHERE id = ?`,
                [results[i].tweetId, group[i].id]
              );
            }
            connection!.persist();
            console.log(`[Nightlamp] Scheduled thread posted: ${results.length} tweets`);
          } catch (err: any) {
            for (const p of group) {
              db.run(
                `UPDATE x_scheduled_posts SET status = 'failed', error = ? WHERE id = ?`,
                [err.message, p.id]
              );
            }
            connection!.persist();
            console.error(`[Nightlamp] Scheduled thread post failed: ${err.message}`);
          }
        }
      } catch (err: any) {
        console.error(`[Nightlamp] Scheduled post check error: ${err.message}`);
      }
    });
    console.log(`[Nightlamp] Scheduled X post checker running (every ${Math.min(POLL_INTERVAL_SEC, 60)}s)`);

    if (xPostOnStartup) {
      const threadFile = process.env.X_LAUNCH_THREAD_FILE || './docs/marketing/build-in-public-content.md';
      const fullPath = path.resolve(threadFile);

      if (fs.existsSync(fullPath)) {
        console.log(`[Nightlamp] Loading launch thread from ${fullPath}`);
        const content = fs.readFileSync(fullPath, 'utf-8');
        const tweets = parseLaunchThread(content);

        console.log(`[Nightlamp] Extracted ${tweets.length} tweets for launch thread`);

        const alreadyPosted = db.exec(
          `SELECT COUNT(*) as count FROM x_scheduled_posts WHERE status = 'posted'`
        );
        const postedCount = alreadyPosted.length > 0 && alreadyPosted[0].values.length > 0 ? Number(alreadyPosted[0].values[0][0]) : 0;
        if (postedCount > 0) {
          console.log('[Nightlamp] Launch thread already posted, skipping');
        } else {
          const tokenResult = db.exec('SELECT access_token FROM x_tokens WHERE id = ?', ['active']);
          if (tokenResult.length > 0 && tokenResult[0].values.length > 0) {
            const accessToken = tokenResult[0].values[0][0] as string;
            postThread(accessToken, tweets).then((results) => {
              console.log(`[Nightlamp] Launch thread posted: ${results.length} tweets`);
              for (let i = 0; i < results.length; i++) {
                const postId = uuidv4();
                db.run(
                  `INSERT INTO x_scheduled_posts (id, tweet_text, position, tweet_id, status, posted_at) VALUES (?, ?, ?, ?, 'posted', datetime('now'))`,
                  [postId, results[i].text, i + 1, results[i].tweetId]
                );
              }
              connection!.persist();
            }).catch((err: any) => {
              console.error(`[Nightlamp] Failed to post launch thread: ${err.message}`);
            });
          } else {
            console.log('[Nightlamp] X/Twitter not authenticated. Generate auth URL at /api/x/auth');
          }
        }
      } else {
        console.log(`[Nightlamp] Launch thread file not found: ${fullPath}`);
      }
    }
  } else {
    console.log('[Nightlamp] X/Twitter not configured (set X_CLIENT_ID, X_CLIENT_SECRET)');
  }

  console.log('[Nightlamp] Health check engine running. Press Ctrl+C to stop.');
}

init().catch((err) => {
  console.error('[Nightlamp] Fatal initialization error:', err.message, err.stack);
  console.log('[Nightlamp] Starting fallback health server...');
  http.createServer((q, r) => {
    r.writeHead(503, { 'Content-Type': 'application/json' });
    r.end(JSON.stringify({ status: 'unavailable' }));
  }).listen(API_PORT);
});

function shutdown(): void {
  console.log('[Nightlamp] Shutting down...');
  if (persistence) {
    // Stop the bounded flush first so the final write is the only one racing
    // the exit, then flush the image with the same atomic save.
    persistence.stop();
    persistence.flush();
  } else if (db) {
    connection!.persist();
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
// Render signals SIGTERM on deploy; without this handler every write since the
// last bounded flush is lost on each release (NOC-416).
process.on('SIGTERM', shutdown);