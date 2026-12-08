#!/usr/bin/env node
// TIR-1930: deploy the Flyby converged tree (monorepo-candidate) to the
// flyby-web-staging static site via the Render API, then verify the served
// bundle actually changed. The staging static site does NOT auto-deploy on
// branch pushes (Render deployment records exist only for main), so this
// ops-repo workflow is the trigger path; a Paperclip routine dispatches it
// every 15 minutes because GitHub cron drops most schedule ticks (TIR-414).
//
// Mandatory resilience (AGENTS.md): every Render API call is retried 3 times
// with exponential backoff (2s, 4s, 8s) on 503. On 503 after retries the
// script logs a warning and exits 0 with status "unknown" - a cold Render
// must never crash this workflow. 3 consecutive 503s while polling pause the
// loop for 10 minutes (circuit breaker) before resuming.
import { RenderClient, findByName, unwrapList, sleep } from './provision-flyby-staging.mjs';

const FAILED_DEPLOY_STATUSES = new Set(['build_failed', 'update_failed', 'pre_deploy_failed', 'deactivated', 'canceled']);
const RETRY_DELAYS_MS = [2000, 4000, 8000];
const POLL_DEADLINE_MS = 20 * 60 * 1000;
const CIRCUIT_BREAKER_PAUSE_MS = 10 * 60 * 1000;

export function buildConfig(env = process.env) {
  return {
    repo: env.FLYBY_REPO || 'samuel2064/Flyby',
    branch: env.FLYBY_BRANCH || 'monorepo-candidate',
    commit: env.FLYBY_COMMIT || '',
    webServiceId: env.STAGING_WEB_SERVICE_ID || '',
    webServiceName: env.STAGING_WEB_SERVICE_NAME || 'flyby-web-staging',
    stagingUrl: env.STAGING_URL || 'https://flyby-web-staging.onrender.com',
    ghToken: env.GH_TOKEN || '',
    expectedMarker: env.EXPECTED_MARKER || 'find nearby airports',
  };
}

export async function callWithRetry(client, method, path, body, log, options) {
  let lastError = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await client.request(method, path, body, options);
    } catch (error) {
      lastError = error;
      if (error.status !== 503) throw error;
      if (attempt === RETRY_DELAYS_MS.length) {
        log(`Render 503 after ${RETRY_DELAYS_MS.length + 1} attempts on ${method} ${path} - service likely cold, status unknown (not crashing)`);
        const unknown = new Error(`Render 503 after retries on ${method} ${path}`);
        unknown.status = 503;
        unknown.unknown = true;
        throw unknown;
      }
      log(`Render 503 on ${method} ${path} (attempt ${attempt + 1}), backing off ${RETRY_DELAYS_MS[attempt]}ms`);
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastError;
}

export async function resolveCommitSha(config, log) {
  if (config.commit) {
    log(`using explicit commit ${config.commit}`);
    return config.commit;
  }
  const headers = { Accept: 'application/vnd.github+json' };
  if (config.ghToken) headers.Authorization = `Bearer ${config.ghToken}`;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const response = await fetch(`https://api.github.com/repos/${config.repo}/commits/${config.branch}`, { headers });
    if (response.ok) {
      const data = await response.json();
      if (typeof data.sha === 'string' && /^[0-9a-f]{40}$/.test(data.sha)) return data.sha;
    }
    log(`attempt ${attempt}: could not resolve ${config.branch} commit (HTTP ${response.status}), retrying`);
    await sleep(10000);
  }
  throw new Error(`could not resolve ${config.repo}@${config.branch} commit`);
}

export async function resolveWebServiceId(client, config, log) {
  if (config.webServiceId) {
    log(`using explicit staging web service ${config.webServiceId}`);
    return config.webServiceId;
  }
  const services = unwrapList(await callWithRetry(client, 'GET', '/services?limit=100', undefined, log), 'service');
  const service = findByName(services, config.webServiceName);
  if (!service?.id) throw new Error(`staging web service ${config.webServiceName} not found`);
  return service.id;
}

export async function deployAndWait(client, serviceId, commit, log) {
  const body = { clearCache: 'do_not_clear', commitId: commit };
  let created;
  try {
    created = await callWithRetry(client, 'POST', `/services/${serviceId}/deploys`, body, log);
  } catch (error) {
    if (error.unknown) return { status: 'unknown', commitId: commit };
    throw error;
  }
  const deploy = created?.deploy ?? created;
  log(`queued deploy ${deploy?.id ?? 'unknown'} for ${serviceId} @ ${commit.slice(0, 7)}`);
  const deadline = Date.now() + POLL_DEADLINE_MS;
  let consecutive503 = 0;
  while (Date.now() < deadline) {
    let latest;
    try {
      const list = unwrapList(await callWithRetry(client, 'GET', `/services/${serviceId}/deploys?limit=1`, undefined, log), 'deploy');
      latest = list[0];
    } catch (error) {
      if (error.unknown) {
        consecutive503 += 1;
        log(`deploy status unknown (503 after retries), consecutive=${consecutive503}`);
        if (consecutive503 >= 3) {
          log('circuit breaker: 3 consecutive unknown statuses, pausing 10 minutes before resuming');
          await sleep(CIRCUIT_BREAKER_PAUSE_MS);
          consecutive503 = 0;
          continue;
        }
        if (Date.now() >= deadline) return { status: 'unknown', commitId: commit };
        await sleep(20000);
        continue;
      }
      throw error;
    }
    consecutive503 = 0;
    const status = latest?.status ?? 'unknown';
    log(`deploy ${latest?.id ?? 'unknown'} status: ${status}`);
    if (status === 'live') return { id: latest.id, status, commitId: latest.commit?.id ?? commit };
    if (FAILED_DEPLOY_STATUSES.has(status)) throw new Error(`deploy ${latest.id} for ${serviceId} ended as ${status}`);
    if (Date.now() >= deadline) return { status: 'unknown', commitId: commit };
    await sleep(20000);
  }
  return { status: 'unknown', commitId: commit };
}

export async function fetchWithRetry(url, log, attempts = 4) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(url, { redirect: 'follow' });
      const text = await response.text();
      return { status: response.status, body: text };
    } catch (error) {
      lastError = error;
      log(`fetch ${url} failed (attempt ${attempt}): ${error.message}`);
      await sleep(5000 * attempt);
    }
  }
  throw lastError;
}

export async function verifyStaging(config, log) {
  const bust = config.commit ? `?v=${config.commit.slice(0, 12)}` : `?v=${Date.now()}`;
  const index = await fetchWithRetry(`${config.stagingUrl}/${bust}`, log);
  if (index.status !== 200) throw new Error(`staging index returned HTTP ${index.status}`);
  const assetMatch = index.body.match(/assets\/index-[A-Za-z0-9_-]+\.js/);
  if (!assetMatch) throw new Error('staging index does not reference an assets/index-*.js bundle');
  const assetPath = assetMatch[0];
  const bundle = await fetchWithRetry(`${config.stagingUrl}/${assetPath}`, log);
  if (bundle.status !== 200) throw new Error(`staging bundle returned HTTP ${bundle.status}`);
  const markerPresent = bundle.body.includes(config.expectedMarker);
  log(`served bundle: ${assetPath} (${bundle.body.length} bytes), marker "${config.expectedMarker}" present: ${markerPresent}`);
  return { assetPath, markerPresent };
}

export async function main(argv = process.argv.slice(2)) {
  const log = (message) => console.log(`[deploy-flyby-staging] ${message}`);
  const apiKey = process.env.RENDER_API_KEY;
  if (!apiKey) throw new Error('RENDER_API_KEY is required');
  const config = buildConfig();
  const client = new RenderClient(apiKey);
  const sha = await resolveCommitSha(config, log);
  log(`candidate commit: ${sha}`);
  const serviceId = await resolveWebServiceId(client, config, log);
  log(`staging web service: ${serviceId} (${config.webServiceName})`);
  const deploy = await deployAndWait(client, serviceId, sha, log);
  const verify = await verifyStaging(config, log);
  const report = {
    repo: config.repo,
    branch: config.branch,
    commit: sha,
    serviceId,
    deploy,
    stagingUrl: config.stagingUrl,
    ...verify,
  };
  console.log(JSON.stringify(report));
  if (deploy.status !== 'live') {
    log(`deploy status is ${deploy.status}, not live - leaving verification to the next cycle (not an error)`);
    process.exitCode = 0;
    return report;
  }
  if (!verify.markerPresent) {
    throw new Error(`deploy is live but the served bundle lacks the expected onboarding marker "${config.expectedMarker}"`);
  }
  log('staging serves the converged tree bundle with the onboarding marker present');
  return report;
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href;
if (isMain) {
  main().catch((error) => {
    console.error(`[deploy-flyby-staging] error: ${error.message}`);
    process.exitCode = 1;
  });
}
