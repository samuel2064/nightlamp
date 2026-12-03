#!/usr/bin/env node
// TIR-1662: apply the corrected static-site routes + headers to the already
// provisioned flyby-web-staging service (manifest MIME type, favicon rewrites,
// SPA catch-all last) without a full re-provision.
import {
  RenderClient,
  WEB_HEADERS,
  WEB_ROUTES,
  buildConfig,
  findByName,
  serviceUrl,
  sleep,
  unwrapList,
} from './provision-flyby-staging.mjs';

const PROBE_PATHS = ['/manifest.webmanifest', '/favicon.svg', '/favicon.ico', '/', '/airport/JFK'];

async function callWithRetry(client, method, path, body, log) {
  const delays = [2000, 4000, 8000];
  let lastError = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return await client.request(method, path, body);
    } catch (error) {
      lastError = error;
      if (error.status !== 503 || attempt === delays.length) {
        if (error.status === 503) {
          log(`Render 503 after ${delays.length + 1} attempts on ${method} ${path} - service likely cold, giving up without crashing`);
          throw error;
        }
        throw error;
      }
      log(`Render 503 on ${method} ${path} (attempt ${attempt + 1}), backing off ${delays[attempt]}ms`);
      await sleep(delays[attempt]);
    }
  }
  throw lastError;
}

async function probe(url, log) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, { redirect: 'manual' });
      const contentType = response.headers.get('content-type') ?? '';
      const length = response.headers.get('content-length') ?? '';
      log(`PROBE ${response.status} ${contentType} ${length}B ${url}`);
      return;
    } catch (error) {
      log(`probe ${url} failed (attempt ${attempt + 1}): ${error.message}`);
      await sleep(2000 * (attempt + 1));
    }
  }
}

export async function main(argv = process.argv.slice(2)) {
  const log = (message) => console.log(`[staging-rules] ${message}`);
  const apiKey = process.env.RENDER_API_KEY;
  if (!apiKey) {
    throw new Error('RENDER_API_KEY is required');
  }
  const config = buildConfig();
  const client = new RenderClient(apiKey);

  let service = null;
  const serviceId = process.env.STAGING_WEB_SERVICE_ID;
  if (serviceId) {
    service = unwrapList(await callWithRetry(client, 'GET', `/services/${serviceId}`, undefined, log), 'service');
    service = service?.service ?? service;
  } else {
    const services = unwrapList(
      await callWithRetry(client, 'GET', '/services?limit=100', undefined, log),
      'service',
    );
    service = findByName(services, config.webServiceName);
  }
  if (!service?.id) {
    throw new Error(`staging web service ${config.webServiceName} not found`);
  }
  log(`applying rules to ${service.id} (${service.name})`);

  await callWithRetry(client, 'PUT', `/services/${service.id}/routes`, WEB_ROUTES, log);
  log(`routes applied (${WEB_ROUTES.length} rules, SPA catch-all last)`);
  await callWithRetry(client, 'PUT', `/services/${service.id}/headers`, WEB_HEADERS, log);
  log(`headers applied (${WEB_HEADERS.length} rules incl. manifest Content-Type)`);

  const base = serviceUrl(service, config.webServiceName);
  log(`probing ${base}`);
  for (const path of PROBE_PATHS) {
    await probe(`${base}${path}`, log);
  }
  log('done');
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((error) => {
    console.error(`[staging-rules] failed: ${error.message}`);
    process.exitCode = 1;
  });
}
