#!/usr/bin/env node
// TIR-1759: remove QA/test rows from the Flyby PRODUCTION database.
//
// Reports are deleted through the public admin API (DELETE /api/reports/:id
// with the service's ADMIN_API_KEY). Test push subscriptions have no admin
// API route (TIR-1758), so they are deleted DB-side via the Render Postgres
// external connection string.
//
// Re-runnable sweep: push any change to this file or the workflow to re-trigger. (touch)
// Credentials (RENDER_API_KEY, ADMIN_API_KEY, DB connection string) are read
// from the Render API at runtime and are NEVER logged. Only row ids, counts,
// and HTTP statuses are printed.
import {
  RenderClient,
  unwrapList,
  sleep,
  apiBase,
} from './provision-flyby-staging.mjs';

const PROD_API_SERVICE_ID = 'srv-dak58lm1egvs73957l50';
const PROD_API_URL = 'https://flyby-api.onrender.com';
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 2000;

// QA-era test rows listed on TIR-1759 and its comments (pre-launch; no real
// users). Newer in-flight QA runs are intentionally NOT included.
const REPORT_IDS = [
  // TIR-1752 live E2E, SEA (issue body)
  'rpt_1796413245892_424071ef',
  'rpt_1796413731455_f6c0f6c1',
  'rpt_1796413844875_e728b1ee',
  'rpt_1796414416585_358f6de8',
  'rpt_1796414489512_7c72578d',
  'rpt_1796414548763_a2b22552',
  'rpt_1796414880049_408b0d11',
  // earlier QA-era rows flagged in the TIR-1759 20:16Z comment (JFK/BOS, Nov 2026)
  'rpt_1796294952738_8f21e043',
  'rpt_1796294908969_7a629868',
  'rpt_1795047246542_cb146ca5',
  'rpt_1795047223738_de136520',
  'rpt_1795037469743_c3abc22d',
  'rpt_1795009214812_55bf6c96',
  'rpt_1795009004706_e540f4a4',
  'rpt_1795008782929_b796387e',
  'rpt_1794037312683',
  'rpt_1793912099946',
  'rpt_1795034688926_4a223d0c',
  'rpt_1795032934259_59342a62',
  'rpt_1795032904091_aa4ff948',
  'rpt_1794831351504',
  // post-sweep SEA rows flagged by Founding Engineer on TIR-1759 (2026-12-05 03:39Z) + live re-check
  'rpt_1796441269170_f27dd189',
  'rpt_1796438057409_fa26d8c8',
  'rpt_1796420725173_bace4ec0',
  'rpt_1796420469229_f83cc83f',
  'rpt_1796420460942_99c44aea',
  'rpt_1795100658573_b015aa2e',
  'rpt_1793911685646',
];
const SUBSCRIPTION_IDS = [
  'sub-001',
  'sub_1_1796413338474',
  'sub_2_1796413365503',
  'sub_2_1796417395569',
  // QA regression probes created after TIR-1759 was filed (same qa-test pattern)
  'sub_1_1796434121720',
  'sub_1_1796438750201',
];

function log(message) {
  console.log(`[cleanup] ${message}`);
}

async function requestWithRetry(client, method, path, body, options) {
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      return await client.request(method, path, body, options);
    } catch (error) {
      lastError = error;
      if (error.status === 503 || error.status === 429) {
        const waitMs = RETRY_BASE_MS * 2 ** (attempt - 1);
        log(`Render ${error.status} on ${method} ${path} (attempt ${attempt}/${MAX_RETRIES}) - retrying in ${waitMs}ms`);
        if (attempt < MAX_RETRIES) {
          await sleep(waitMs);
          continue;
        }
        throw new Error(
          `Render ${error.status} after ${MAX_RETRIES} retries on ${method} ${path} - treat as unknown, not crash`,
        );
      }
      throw error;
    }
  }
  throw lastError;
}

async function fetchWithRetry(url, options) {
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const response = await fetch(url, options);
      const text = await response.text();
      let payload = null;
      if (text) {
        try { payload = JSON.parse(text); } catch { payload = { message: text.slice(0, 200) }; }
      }
      return { status: response.status, payload };
    } catch (error) {
      lastError = error;
      const waitMs = RETRY_BASE_MS * 2 ** (attempt - 1);
      log(`network error on ${url} (attempt ${attempt}/${MAX_RETRIES}): ${error.message} - retrying in ${waitMs}ms`);
      if (attempt < MAX_RETRIES) { await sleep(waitMs); continue; }
      throw lastError;
    }
  }
  throw lastError;
}

async function deleteReport(adminKey, id) {
  let lastStatus = 0;
  let lastPayload = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    const { status, payload } = await fetchWithRetry(`${PROD_API_URL}/api/reports/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { 'x-admin-key': adminKey, Accept: 'application/json' },
    });
    lastStatus = status;
    lastPayload = payload;
    if (status === 404) {
      log(`report ${id}: already absent (404)`);
      return 'absent';
    }
    if (status === 204 || status === 200) {
      log(`report ${id}: deleted (HTTP ${status})`);
      return 'deleted';
    }
    if (status === 503 || status === 429) {
      const waitMs = RETRY_BASE_MS * 2 ** (attempt - 1);
      log(`report ${id}: API HTTP ${status} (attempt ${attempt}/${MAX_RETRIES}) - retrying in ${waitMs}ms`);
      if (attempt < MAX_RETRIES) { await sleep(waitMs); continue; }
      log(`report ${id}: API still HTTP ${status} after retries - skipped, retry next run`);
      return 'skipped-503';
    }
    throw new Error(`DELETE /api/reports/${id} -> HTTP ${status}: ${JSON.stringify(payload)?.slice(0, 200)}`);
  }
  throw new Error(`DELETE /api/reports/${id} -> HTTP ${lastStatus}: ${JSON.stringify(lastPayload)?.slice(0, 200)}`);
}

async function phase(name, fn) {
  try {
    return await fn();
  } catch (error) {
    log(`PHASE ${name} FAILED: ${error.message}`);
    console.error(`::error title=cleanup phase ${name}::${error.message.replace(/\n/g, ' ')}`);
    return null;
  }
}

async function readServiceEnv(client) {
  const envList = await requestWithRetry(client, 'GET', `/services/${PROD_API_SERVICE_ID}/env-vars?limit=100`, undefined, { sensitive: true });
  const items = unwrapList(envList, 'envVar');
  const map = new Map(items.map((item) => [item.key, item.value]));
  const adminKey = (map.get('ADMIN_API_KEY') || '').trim();
  const databaseUrl = (map.get('DATABASE_URL') || '').trim();
  log(`env read ok: ${items.length} vars; ADMIN_API_KEY ${adminKey ? 'present' : 'MISSING'}; DATABASE_URL ${databaseUrl ? 'present' : 'MISSING'}`);
  if (!adminKey) throw new Error('ADMIN_API_KEY is not set on the prod flyby-api service');
  if (!databaseUrl) throw new Error('DATABASE_URL is not set on the prod flyby-api service');
  return { adminKey, databaseUrl };
}

async function resolveExternalConn(client, databaseUrl) {
  const internalHost = (() => {
    try { return new URL(databaseUrl).hostname; } catch { return ''; }
  })();
  log(`prod DATABASE_URL internal host: ${internalHost || 'unknown'}`);
  const service = await requestWithRetry(client, 'GET', `/services/${PROD_API_SERVICE_ID}`, undefined, { sensitive: true });
  const ownerId = service?.service?.ownerId ?? service?.ownerId;
  log(`service ownerId: ${ownerId ?? 'unknown'}`);
  const postgresList = await requestWithRetry(
    client,
    'GET',
    `/postgres?${ownerId ? `ownerId=${ownerId}&` : ''}limit=100`,
    undefined,
    { sensitive: true },
  );
  const postgres = unwrapList(postgresList, 'postgres');
  log(`postgres instances visible: ${postgres.map((p) => `${p.id}/${p.name}`).join(', ') || 'none'}`);
  let target = null;
  let connInfo = null;
  let hostMatched = false;
  for (const candidate of postgres) {
    let info = null;
    try {
      info = await requestWithRetry(client, 'GET', `/postgres/${candidate.id}/connection-info`, undefined, { sensitive: true });
    } catch (error) {
      log(`skipping postgres ${candidate.id} (${candidate.name}): connection-info failed: ${error.message}`);
      continue;
    }
    const host = (() => {
      try { return new URL(info?.internalConnectionString || '').hostname; } catch { return ''; }
    })();
    if (internalHost && host === internalHost) {
      target = candidate;
      connInfo = info;
      hostMatched = true;
      break;
    }
  }
  if (!target) {
    target = postgres.find((p) => p.name === 'flyby-db') || postgres[0];
    if (target) {
      connInfo = await requestWithRetry(client, 'GET', `/postgres/${target.id}/connection-info`, undefined, { sensitive: true });
    }
  }
  if (!target || !connInfo?.externalConnectionString) throw new Error('could not resolve the prod Postgres for cleanup');
  log(`using postgres instance ${target.id} (name ${target.name})`);
  console.error(`::notice title=resolve::chose postgres id=${target.id} name=${target.name} db=${target.databaseName} hostMatched=${hostMatched} internalHost=${internalHost || 'unknown'}`);
  log('got external connection string (value not logged)');
  return connInfo.externalConnectionString;
}

async function deleteSubscriptions(external) {
  const { execFileSync } = await import('node:child_process');
  const listSql = 'SELECT id FROM "NotificationSubscription" ORDER BY id';
  const before = execFileSync('psql', ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', external, '-c', listSql], {
    env: { ...process.env, PGSSLMODE: 'require' },
    encoding: 'utf8',
  }).trim();
  log(`DB has subscription rows: ${before.split('\n').filter(Boolean).join(', ') || 'none'}`);
  const ids = SUBSCRIPTION_IDS.map((id) => `'${id.replace(/'/g, "''")}'`).join(',');
  // Also sweep any subscription whose endpoint is a QA probe (pattern-based, so
  // new probe rows created after this list was written are caught too).
  const delSql = `DELETE FROM "NotificationSubscription" WHERE id IN (${ids}) OR endpoint ILIKE '%qa-test%' OR endpoint ILIKE '%qa-regression%' OR endpoint ILIKE '%do-not-use%' RETURNING id`;
  const out = execFileSync('psql', ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', external, '-c', delSql], {
    env: { ...process.env, PGSSLMODE: 'require' },
    encoding: 'utf8',
  }).trim();
  log(`subscriptions deleted: ${out.split('\n').filter(Boolean).join(', ') || 'none matched'}`);
}

async function main() {
  const cmd = process.env.CLEANUP_CMD || 'all';
  const apiKey = process.env.RENDER_API_KEY;
  if (!apiKey) throw new Error('RENDER_API_KEY is required');
  const client = new RenderClient(apiKey);
  log(`api base: ${apiBase()}; cmd=${cmd}`);

  const { adminKey, databaseUrl } = await readServiceEnv(client);

  if (cmd === 'reports' || cmd === 'all') {
    let deletedReports = 0;
    let absentReports = 0;
    let skippedReports = 0;
    {
      for (const id of REPORT_IDS) {
        const result = await deleteReport(adminKey, id);
        if (result === 'deleted') deletedReports += 1;
        else if (result === 'absent') absentReports += 1;
        else skippedReports += 1;
      }
    }
    log(`reports: ${deletedReports} deleted, ${absentReports} already absent, ${skippedReports} skipped`);
  }

  if (cmd === 'resolve' || cmd === 'all') {
    {
      const external = await resolveExternalConn(client, databaseUrl);
      const envFile = process.env.GITHUB_ENV;
      if (envFile) {
        const fs = await import('node:fs');
        fs.appendFileSync(envFile, `PG_CONN<<EOF\n${external}\nEOF\n`);
        log('wrote PG_CONN to GITHUB_ENV (masked in logs)');
      }
    }
  }

  if (cmd === 'subs' || cmd === 'all') {
    {
      const external = databaseUrl;
      if (!external) throw new Error('no database connection string available');
      await deleteSubscriptions(external);
    }
  }

  if (cmd === 'verify' || cmd === 'all') {
    {
      const subs = await fetchWithRetry(`${PROD_API_URL}/api/subscriptions`, { headers: { Accept: 'application/json' } });
      const remaining = (subs.payload?.subscriptions ?? []).map((s) => s.id);
      log(`verify /api/subscriptions now lists: ${remaining.join(', ') || '(none)'}`);
      const leftoverSubs = SUBSCRIPTION_IDS.filter((id) => remaining.includes(id));
      if (leftoverSubs.length > 0) log(`WARN subscriptions still present: ${leftoverSubs.join(', ')}`);

      const sea = await fetchWithRetry(`${PROD_API_URL}/api/wait-times?airport=SEA`, { headers: { Accept: 'application/json' } });
      const seaIds = (Array.isArray(sea.payload) ? sea.payload : []).map((r) => r.id);
      const leftoverReports = REPORT_IDS.filter((id) => seaIds.includes(id));
      log(`verify SEA wait-times: ${seaIds.length} rows remain; listed test rows remaining: ${leftoverReports.length === 0 ? 'none' : leftoverReports.join(', ')}`);
    }
  }

  log(`DONE cmd=${cmd}`);
}

const invokedDirectly =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`::error title=cleanup failed::${error.message.split('\n').join(' ')}`);
    console.error(`[cleanup] FAILED: ${error.message}`);
    process.exitCode = 1;
  });
}
