#!/usr/bin/env node
// TIR-1763: ensure the production flyby-api Render service has a valid VAPID
// keypair (VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY) so real Web Push delivery
// activates (GET /api/metrics -> pushConfigured: true).
//
// Rotation is safe when no real browser subscriptions exist yet: if the
// existing public key has no matching private key on the service, a fresh
// keypair is generated and BOTH vars are set. Key values are never logged.
import {
  RenderClient,
  generateVapidKeyPair,
  isValidVapidPair,
  sleep,
  apiBase,
} from './provision-flyby-staging.mjs';

const PROD_API_SERVICE_ID = 'srv-dak58lm1egvs73957l50';
const PROD_API_URL = 'https://flyby-api.onrender.com';
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 2000;

function log(message) {
  console.log(`[vapid] ${message}`);
}

async function requestWithRetry(client, method, path, body, options) {
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      return await client.request(method, path, body, options);
    } catch (error) {
      lastError = error;
      if (error.status === 503) {
        const waitMs = RETRY_BASE_MS * 2 ** (attempt - 1);
        log(`Render 503 on ${method} ${path} (attempt ${attempt}/${MAX_RETRIES}) - retrying in ${waitMs}ms`);
        if (attempt < MAX_RETRIES) {
          await sleep(waitMs);
          continue;
        }
        throw new Error(
          `Render 503 after ${MAX_RETRIES} retries on ${method} ${path} - service likely cold, treat as unknown not error`,
        );
      }
      throw error;
    }
  }
  throw lastError;
}

async function waitForPushConfigured(timeoutMs = 900000) {
  const deadline = Date.now() + timeoutMs;
  let last = 'timeout';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${PROD_API_URL}/api/metrics`, { headers: { Accept: 'application/json' } });
      if (response.ok) {
        const payload = JSON.parse(await response.text());
        if (payload?.pushConfigured === true) return payload;
        last = `pushConfigured=${payload?.pushConfigured}`;
      } else {
        last = `HTTP ${response.status}`;
      }
    } catch (error) {
      last = error.message;
    }
    log(`waiting for ${PROD_API_URL}/api/metrics pushConfigured=true (${last})`);
    await sleep(15000);
  }
  throw new Error(`production pushConfigured never became true: ${last}`);
}

export async function main() {
  const apiKey = process.env.RENDER_API_KEY;
  if (!apiKey) throw new Error('RENDER_API_KEY is required');
  const client = new RenderClient(apiKey);

  log(`api base: ${apiBase()}`);
  const existing = await requestWithRetry(client, 'GET', `/services/${PROD_API_SERVICE_ID}/env-vars?limit=100`);
  const items = (Array.isArray(existing) ? existing : existing?.envVar ?? [])
    .map((item) => (item?.envVar && typeof item.envVar === 'object' ? item.envVar : item))
    .filter((item) => item && typeof item.key === 'string');
  const map = new Map(items.map((item) => [item.key, item.value]));
  const publicKey = (map.get('VAPID_PUBLIC_KEY') || '').trim();
  const privateKey = (map.get('VAPID_PRIVATE_KEY') || '').trim();

  let vapid;
  if (isValidVapidPair(publicKey, privateKey)) {
    log('a valid VAPID keypair is already configured; no rotation needed');
    vapid = { publicKey, privateKey, generated: false };
  } else {
    vapid = generateVapidKeyPair();
    log('existing public key has no matching private key; generated a fresh VAPID keypair (rotation is safe: no push subscribe UI yet)');
  }

  const merged = items.map((item) => {
    if (item.key === 'VAPID_PUBLIC_KEY') return { key: item.key, value: vapid.publicKey };
    if (item.key === 'VAPID_PRIVATE_KEY') return { key: item.key, value: vapid.privateKey };
    if (item.key === 'VAPID_SUBJECT') return { key: item.key, value: map.get('VAPID_SUBJECT') || 'mailto:ops@flyby.app' };
    return { key: item.key, value: item.value };
  });
  const seen = new Set(merged.map((item) => item.key));
  for (const [key, value] of [
    ['VAPID_PUBLIC_KEY', vapid.publicKey],
    ['VAPID_PRIVATE_KEY', vapid.privateKey],
    ['VAPID_SUBJECT', map.get('VAPID_SUBJECT') || 'mailto:ops@flyby.app'],
  ]) {
    if (!seen.has(key)) merged.push({ key, value });
  }
  await requestWithRetry(client, 'PUT', `/services/${PROD_API_SERVICE_ID}/env-vars`, merged, { sensitive: true });
  log(`set VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY/VAPID_SUBJECT on ${PROD_API_SERVICE_ID} (${merged.length} env vars total, values not logged)`);

  const deploy = await requestWithRetry(client, 'POST', `/services/${PROD_API_SERVICE_ID}/deploys`, { clearCache: 'do_not_clear' });
  log(`queued deploy ${deploy?.deploy?.id ?? deploy?.id ?? 'unknown'} for ${PROD_API_SERVICE_ID}`);

  const deadline = Date.now() + 2400000;
  let live = false;
  while (Date.now() < deadline) {
    const list = await requestWithRetry(client, 'GET', `/services/${PROD_API_SERVICE_ID}/deploys?limit=1`);
    const latest = (Array.isArray(list) ? list : list?.deploy ?? [])[0];
    const status = latest?.status;
    if (status === 'live') {
      log(`deploy ${latest.id} is live`);
      live = true;
      break;
    }
    if (['build_failed', 'update_failed', 'pre_deploy_failed', 'deactivated', 'canceled'].includes(status)) {
      throw new Error(`deploy ${latest.id} ended as ${status}`);
    }
    log(`deploy status: ${status ?? 'unknown'}`);
    await sleep(20000);
  }
  if (!live) throw new Error('deploy did not go live in time');

  const metrics = await waitForPushConfigured();
  log(`VERIFIED: GET ${PROD_API_URL}/api/metrics -> pushConfigured=${metrics.pushConfigured}`);
}

const invokedDirectly =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (invokedDirectly) {
  main().catch((error) => {
    console.error(`[vapid] failed: ${error.message}`);
    process.exitCode = 1;
  });
}
