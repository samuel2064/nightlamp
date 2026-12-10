#!/usr/bin/env node
// TIR-765: read-only probe of the Flyby STAGING database (never production data).
//
// Reads the staging API service env vars and the staging Postgres external
// connection info via the Render API at runtime. Credentials and connection
// strings are NEVER logged; only table/row counts and HTTP statuses are printed.
import { RenderClient, unwrapList, runPsql, sleep } from './provision-flyby-staging.mjs';

const STAGING_API_SERVICE_ID = process.env.STAGING_API_SERVICE_ID || 'srv-dc29tphksfps73dh9lc0';
const STAGING_POSTGRES_ID = process.env.STAGING_POSTGRES_ID || 'dpg-dc9pcrbm8hqs73992tm0-a';
const OWNER_ID = process.env.RENDER_OWNER_ID || 'tea-d8gnu3reo5us7384la60';
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 2000;

function log(message) {
  console.log(`[probe] ${message}`);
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
        log(`Render ${error.status} on ${method} ${path} (attempt ${attempt}/${MAX_RETRIES}) - retrying`);
        if (attempt < MAX_RETRIES) {
          await sleep(waitMs);
          continue;
        }
      }
      throw lastError;
    }
  }
  throw lastError;
}

async function main() {
  const apiKey = process.env.RENDER_API_KEY;
  if (!apiKey) throw new Error('RENDER_API_KEY is required');
  const client = new RenderClient(apiKey);

  const svcRaw = await requestWithRetry(client, 'GET', `/services/${STAGING_API_SERVICE_ID}`, undefined, { sensitive: true });
  const svc = svcRaw?.service ?? svcRaw;
  const details = svc?.serviceDetails?.envSpecificDetails ?? svc?.envSpecificDetails ?? {};
  log(`service startCommand: ${details.startCommand ?? 'n/a'}`);
  log(`service preDeployCommand: ${details.preDeployCommand ?? 'n/a'}`);
  log(`service plan: ${svc?.serviceDetails?.plan ?? 'n/a'} status: ${svc?.status ?? 'n/a'}`);

  const envList = await requestWithRetry(
    client,
    'GET',
    `/services/${STAGING_API_SERVICE_ID}/env-vars?limit=100`,
    undefined,
    { sensitive: true },
  );
  const envMap = new Map(
    unwrapList(envList, 'envVar')
      .filter((item) => typeof item.key === 'string')
      .map((item) => [item.key, item.value]),
  );
  const databaseUrl = String(envMap.get('DATABASE_URL') || '').trim();
  log(`staging DATABASE_URL ${databaseUrl ? 'present' : 'MISSING'} (value not logged)`);
  if (!databaseUrl) throw new Error('staging DATABASE_URL is not set');

  const info = await requestWithRetry(client, 'GET', `/postgres/${STAGING_POSTGRES_ID}/connection-info`, undefined, {
    sensitive: true,
  });
  const external = String(info?.externalConnectionString || '').trim();
  log(`staging postgres external connection ${external ? 'present' : 'MISSING'} (value not logged)`);
  let probeUrl = external || databaseUrl;
  const baseUrl = new URL(probeUrl);
  const sslModes = ['require', 'allow', 'prefer', 'disable'];
  let working = null;
  for (const mode of sslModes) {
    const candidate = new URL(probeUrl);
    candidate.searchParams.set('sslmode', mode);
    const test = runPsql(candidate.toString(), 'SELECT 1');
    if (!test.error && test.status === 0) {
      working = candidate.toString();
      log(`psql connection works with sslmode=${mode}`);
      break;
    }
  }
  if (working) {
    probeUrl = working;
  } else {
    log('psql could not connect externally; skipping DB queries, continuing to log fetch');
    probeUrl = null;
  }

  if (probeUrl) {
  const queries = [
    ['tables', "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'"],
    ['airports', 'SELECT count(*)::int AS n FROM airports'],
    ['checkpoints', 'SELECT count(*)::int AS n FROM checkpoints'],
    ['wait_times', 'SELECT count(*)::int AS n FROM wait_times'],
    ['prisma_migrations', "SELECT count(*)::int AS n FROM _prisma_migrations"],
    ['failed_migrations', "SELECT count(*)::int AS n FROM _prisma_migrations WHERE finished_at IS NULL OR success = false"],
  ];
  for (const [label, sql] of queries) {
    const result = runPsql(probeUrl, sql);
    if (result.error) throw new Error(`psql unavailable: ${result.error}`);
    if (result.status !== 0) {
      log(`${label}: QUERY FAILED: ${(result.stderr || '').trim().split('\n')[0]}`);
    } else {
      log(`${label}: ${(result.stdout || '').trim().split('\n').filter(Boolean).pop()}`);
    }
  }

  const cols = runPsql(
    probeUrl,
    "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND table_name='airports'",
  );
  log(`airports columns: ${(cols.stdout || '').trim().split('\n').filter(Boolean).pop() ?? 'query failed'}`);
  }

  const start = new Date(Date.now() - 120 * 60 * 1000).toISOString();
  const end = new Date().toISOString();
  const base = `/logs?ownerId=${OWNER_ID}&resource=${STAGING_API_SERVICE_ID}&startTime=${encodeURIComponent(start)}&endTime=${encodeURIComponent(end)}&limit=100`;
  const queries = [
    ['text-error', `${base}&text=*error*&direction=backward`],
    ['text-prisma', `${base}&text=*prisma*&direction=backward`],
    ['path-airports', `${base}&path=/api/airports*&direction=backward`],
    ['text-code', `${base}&text=*code:*&direction=backward`],
    ['text-table', `${base}&text=*table*&direction=backward`],
    ['text-migrate', `${base}&text=*migration*&direction=backward`],
    ['text-applied', `${base}&text=*applied*&direction=backward`],
    ['text-seed', `${base}&text=*seed*&direction=backward`],
    ['text-predeploy', `${base}&text=*preDeploy*&direction=backward`],
    ['text-start', `${base}&text=*start command*&direction=backward`],
    ['text-serverjs', `${base}&text=*server.js*&direction=backward`],
    ['text-listening', `${base}&text=*istening*&direction=backward`],
    ['text-env', `${base}&text=*DATABASE_URL*&direction=backward`],
  ];
  for (const [label, url] of queries) {
    const logs = await requestWithRetry(client, 'GET', url, undefined, { sensitive: true });
    const entries = Array.isArray(logs) ? logs : logs?.logs ?? [];
    log(`fetched ${entries.length} log lines for ${label}`);
    for (const entry of entries) {
      const line = String(entry?.message ?? JSON.stringify(entry));
      if (/postgres(ql)?:\/\//i.test(line)) continue;
      log(`${label}: ${line.slice(0, 500)}`);
    }
  }
  return;
  let printed = 0;
  for (const entry of entries) {
    const line = String(entry?.message ?? entry?.line ?? JSON.stringify(entry));
    if (/postgres(ql)?:\/\//i.test(line)) continue;
    if (line.includes('/api/health')) continue;
    if (/\b(error|ERROR|P[0-9]{4}|does not exist|failed|airports|Prisma|warn)\b/i.test(line) || /"status":(500|400)\b/.test(line)) {
      log(`log: ${line.slice(0, 300)}`);
      printed += 1;
    }
  }
  log(`printed ${printed} error-ish log lines`);
  if (printed < 40) {
    for (const entry of entries.slice(0, 60)) {
      const line = String(entry?.message ?? JSON.stringify(entry));
      if (/postgres(ql)?:\/\//i.test(line)) continue;
      if (!line.includes('/api/health')) log('raw: ' + line.slice(0, 400));
    }
  }
}

main().catch((error) => {
  console.error(`[probe] failed: ${error.message}`);
  process.exitCode = 1;
});
