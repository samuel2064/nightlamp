import test from 'node:test';
import assert from 'node:assert/strict';

import { buildConfig, callWithRetry } from './deploy-flyby-staging.mjs';

test('buildConfig defaults to the converged branch and staging static site', () => {
  const config = buildConfig({});
  assert.equal(config.repo, 'samuel2064/Flyby');
  assert.equal(config.branch, 'monorepo-candidate');
  assert.equal(config.webServiceName, 'flyby-web-staging');
  assert.equal(config.stagingUrl, 'https://flyby-web-staging.onrender.com');
  assert.equal(config.expectedMarker, 'find nearby airports');
});

test('callWithRetry succeeds after transient 503s', async () => {
  let calls = 0;
  const client = {
    async request() {
      calls += 1;
      if (calls < 3) {
        const error = new Error('HTTP 503');
        error.status = 503;
        throw error;
      }
      return { ok: true };
    },
  };
  const result = await callWithRetry(client, 'GET', '/services?limit=1', undefined, () => {});
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 3);
});

test('callWithRetry rethrows non-503 errors immediately', async () => {
  let calls = 0;
  const client = {
    async request() {
      calls += 1;
      const error = new Error('HTTP 401');
      error.status = 401;
      throw error;
    },
  };
  await assert.rejects(
    callWithRetry(client, 'GET', '/services', undefined, () => {}),
    /HTTP 401/,
  );
  assert.equal(calls, 1);
});
