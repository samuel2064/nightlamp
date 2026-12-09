import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { monitorsRouter } from '../src/server/routers/monitors.ts'

type FetchCall = { url: string; method: string; body: string | null; authorization: string | null }

const originalFetch = globalThis.fetch
let calls: FetchCall[] = []

const app = {
  id: 'app-1',
  name: 'Production app',
  url: 'https://app.example.com',
  platform: 'custom' as const,
  checkType: 'http' as const,
  checkTarget: 'https://app.example.com/health',
  checkIntervalSec: 60,
  checkTimeoutSec: 10,
  enabled: true,
  alertChannelId: 'channel-1',
  createdAt: '2026-12-09T10:00:00.000Z',
  updatedAt: '2026-12-09T10:00:00.000Z',
}

const createInput = {
  name: app.name,
  url: app.url,
  platform: app.platform,
  checkType: app.checkType,
  checkTarget: app.checkTarget,
  checkIntervalSec: app.checkIntervalSec,
  checkTimeoutSec: app.checkTimeoutSec,
  enabled: true as const,
  alertChannelId: app.alertChannelId,
}

function stubFetch(status: number, body: unknown) {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : null,
      authorization: headers.Authorization ?? null,
    })
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    } as unknown as Response
  }) as typeof fetch
}

const callerFor = (token: string | null) => monitorsRouter.createCaller({ userId: token ? 'user-1' : null, token })

async function captureError(run: () => Promise<unknown>) {
  try {
    await run()
    return null
  } catch (error) {
    return error as { code?: string; data?: { code?: string }; message?: string }
  }
}

beforeEach(() => {
  calls = []
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

test('unauthenticated callers are refused before any backend request', async () => {
  stubFetch(200, { apps: [], count: 0 })
  const listError = await captureError(() => callerFor(null).list())
  const createError = await captureError(() => callerFor(null).create(createInput))
  assert.equal(listError?.code, 'UNAUTHORIZED')
  assert.equal(createError?.code, 'UNAUTHORIZED')
  assert.equal(calls.length, 0)
})

test('the app list is token-scoped and missing health stays not_tested with a null timestamp', async () => {
  stubFetch(200, { apps: [app], count: 1 })
  const result = await callerFor('token-abc').list()
  assert.equal(calls[0].authorization, 'Bearer token-abc')
  assert.equal(calls[0].url.endsWith('/api/apps'), true)
  assert.deepEqual(result, {
    monitors: [{ id: 'app-1', name: 'Production app', source: 'custom', enabled: true, lastStatus: 'not_tested', lastRun: null }],
    count: 1,
  })
})

test('latest health is mapped from the server rather than inferred from app creation', async () => {
  const latestHealth = {
    status: 'pass',
    statusCode: 200,
    latencyMs: 42,
    errorType: null,
    errorDetail: null,
    checkedAt: '2026-12-09T10:01:00.000Z',
  }
  stubFetch(200, { apps: [{ ...app, latestHealth }], count: 1 })
  const result = await callerFor('token-abc').list()
  assert.equal(result.monitors[0].lastStatus, 'pass')
  assert.equal(result.monitors[0].lastRun, latestHealth.checkedAt)
})

test('create sends the reviewed app contract and returns only after a durable 2xx response', async () => {
  stubFetch(201, { app: { ...app, teamId: 'team-private', alertChannel: { id: 'channel-1', name: 'Private channel' } } })
  const created = await callerFor('token-abc').create(createInput)
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].url.endsWith('/api/apps'), true)
  assert.deepEqual(JSON.parse(calls[0].body ?? '{}'), createInput)
  assert.equal(created.id, 'app-1')
  assert.equal(Object.hasOwn(created, 'teamId'), false)
  assert.equal(Object.hasOwn(created, 'alertChannel'), false)
})

test('credential-bearing URLs are rejected by the server hop before fetch', async () => {
  stubFetch(201, { app })
  const error = await captureError(() => callerFor('token-abc').create({ ...createInput, url: 'https://user:secret@app.example.com' }))
  assert.equal(error?.code, 'BAD_REQUEST')
  assert.equal(calls.length, 0)
})

test('test-check uses the saved app id, preserves a null measurement, and strips snapshot identifiers', async () => {
  const result = {
    id: 'snapshot-private',
    appId: 'app-private',
    status: 'fail',
    statusCode: null,
    latencyMs: null,
    errorType: 'timeout',
    errorDetail: 'protected upstream detail',
    checkedAt: '2026-12-09T10:02:00.000Z',
  }
  stubFetch(200, { result })
  const checked = await callerFor('token-abc').testCheck({ appId: 'app/id ?' })
  assert.equal(calls[0].url.endsWith('/api/apps/app%2Fid%20%3F/test-check'), true)
  assert.equal(calls[0].method, 'POST')
  assert.deepEqual(JSON.parse(calls[0].body ?? '{}'), {})
  assert.equal(checked.latencyMs, null)
  assert.equal(checked.errorDetail, null)
  assert.equal(Object.hasOwn(checked, 'id'), false)
  assert.equal(Object.hasOwn(checked, 'appId'), false)
})

test('an unavailable service stays an error and never exposes the upstream body or an empty list', async () => {
  stubFetch(503, { error: 'private target and provider body' })
  const error = await captureError(() => callerFor('token-abc').list())
  assert.equal(error?.code, 'SERVICE_UNAVAILABLE')
  assert.equal(error?.message?.includes('private target'), false)
  assert.equal(error?.message, 'The monitoring service is temporarily unavailable. No new success was confirmed.')
})

test('permission and cooldown failures remain distinct', async () => {
  stubFetch(403, { error: 'private refusal detail' })
  const permission = await captureError(() => callerFor('token-abc').create(createInput))
  assert.equal(permission?.code, 'FORBIDDEN')
  assert.equal(permission?.message?.includes('private refusal'), false)

  stubFetch(429, { error: 'private cooldown detail' })
  const cooldown = await captureError(() => callerFor('token-abc').testCheck({ appId: 'app-1' }))
  assert.equal(cooldown?.code, 'TOO_MANY_REQUESTS')
  assert.equal(cooldown?.message?.includes('private cooldown'), false)
})

test('network failure is unavailable rather than a fabricated create or scan result', async () => {
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed')
  }) as typeof fetch
  const error = await captureError(() => callerFor('token-abc').create(createInput))
  assert.equal(error?.code, 'SERVICE_UNAVAILABLE')
  assert.equal(error?.message, 'The monitoring service could not be reached. No new success was confirmed.')
})

test('alert channels use the token-scoped notification API and create only an in-app channel', async () => {
  const channels = [{ id: 'channel-1', name: 'In-app', type: 'in-app-websocket', enabled: true, teamId: 'team-private' }]
  stubFetch(200, { channels, count: 1 })
  const listed = await callerFor('token-abc').alertChannels()
  assert.equal(calls[0].url.endsWith('/api/notifications/channels'), true)
  assert.equal(Object.hasOwn(listed.channels[0], 'teamId'), false)

  stubFetch(200, { success: true, id: 'channel-2', name: 'Nightlamp in-app alerts', type: 'in-app-websocket', teamId: 'team-private' })
  const created = await callerFor('token-abc').createInAppChannel({ name: 'Nightlamp in-app alerts' })
  assert.equal(created.success, true)
  assert.deepEqual(JSON.parse(calls[1].body ?? '{}'), { name: 'Nightlamp in-app alerts', type: 'in-app-websocket', config: {} })
  assert.equal(Object.hasOwn(created, 'teamId'), false)
})
