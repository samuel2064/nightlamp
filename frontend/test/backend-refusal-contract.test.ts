// The refusal contract, carried end to end (NOC-457).
//
// The backend answers an authentication failure with 401 and an authorization
// failure with 403, each carrying its own `code`. Before this contract the
// backend client raised a plain Error, the tRPC layer mapped every unknown
// error to INTERNAL_SERVER_ERROR, and the browser received HTTP 500 for both:
// the dashboard could not tell an expired session from a broken server, and a
// retry could not fix it.
//
// These cases measure the browser's answer, not the client's intent: the tRPC
// fetch adapter is the same handler the Next route uses, so the status it
// returns is the status the browser sees.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TRPCError } from '@trpc/server'
import { fetchRequestHandler } from '@trpc/server/adapters/fetch'
import { appRouter } from '../src/server/index.ts'
import { BackendApiError, createBackendClient } from '../src/server/services/backend.ts'
import { classifyBackendError } from '../src/lib/feedback/submission.ts'

const AUTH = { userId: 'user-1', token: 'token-1' }

function stubFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response>
): () => void {
  const original = globalThis.fetch
  globalThis.fetch = handler as unknown as typeof globalThis.fetch
  return () => {
    globalThis.fetch = original
  }
}

function jsonResponse(body: unknown, status: number): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

/** The status and the error payload the browser receives. */
async function browserAnswer(
  procedure: string
): Promise<{ status: number; code: string | null; httpStatus: number | null }> {
  const handler = (req: Request) =>
    fetchRequestHandler({
      endpoint: '/trpc',
      req,
      router: appRouter,
      createContext: () => AUTH,
    })
  const res = await handler(new Request(`http://localhost/trpc/${procedure}`, { method: 'GET' }))
  const text = await res.text()
  const parsed = text ? JSON.parse(text) : null
  const payload = parsed?.error?.json?.data ?? parsed?.error?.data ?? parsed
  return {
    status: res.status,
    code: payload?.code ?? null,
    httpStatus: payload?.httpStatus ?? null,
  }
}

test('a backend 401 reaches the browser as 401, not 500', async () => {
  const restore = stubFetch(async () =>
    jsonResponse({ error: 'Authentication token has expired', code: 'UNAUTHORIZED' }, 401)
  )
  try {
    await assert.rejects(
      () => appRouter.createCaller(AUTH).health.status(),
      (error: unknown) => {
        assert.ok(error instanceof TRPCError)
        assert.equal(error.code, 'UNAUTHORIZED')
        return true
      }
    )
    const browser = await browserAnswer('health.status')
    assert.equal(browser.status, 401)
    assert.equal(browser.httpStatus, 401)
    assert.equal(browser.code, 'UNAUTHORIZED')
  } finally {
    restore()
  }
})

test('a backend 403 reaches the browser as 403, not 500', async () => {
  const restore = stubFetch(async () =>
    jsonResponse({ error: 'Access to this organization is forbidden', code: 'FORBIDDEN' }, 403)
  )
  try {
    await assert.rejects(
      () => appRouter.createCaller(AUTH).health.status(),
      (error: unknown) => {
        assert.ok(error instanceof TRPCError)
        assert.equal(error.code, 'FORBIDDEN')
        return true
      }
    )
    const browser = await browserAnswer('health.status')
    assert.equal(browser.status, 403)
    assert.equal(browser.httpStatus, 403)
    assert.equal(browser.code, 'FORBIDDEN')
  } finally {
    restore()
  }
})

test('a backend 404 reaches the browser as 404', async () => {
  const restore = stubFetch(async () =>
    jsonResponse({ error: 'Event not found', code: 'NOT_FOUND' }, 404)
  )
  try {
    await assert.rejects(
      () => appRouter.createCaller(AUTH).health.status(),
      (error: unknown) => {
        assert.ok(error instanceof TRPCError)
        assert.equal(error.code, 'NOT_FOUND')
        return true
      }
    )
    const browser = await browserAnswer('health.status')
    assert.equal(browser.status, 404)
    assert.equal(browser.code, 'NOT_FOUND')
  } finally {
    restore()
  }
})

test('a backend 500 stays a server error', async () => {
  const restore = stubFetch(async () =>
    jsonResponse({ error: 'db unavailable' }, 500)
  )
  try {
    await assert.rejects(
      () => appRouter.createCaller(AUTH).health.status(),
      (error: unknown) => {
        assert.ok(error instanceof TRPCError)
        assert.equal(error.code, 'INTERNAL_SERVER_ERROR')
        return true
      }
    )
    const browser = await browserAnswer('health.status')
    assert.equal(browser.status, 500)
  } finally {
    restore()
  }
})

test('the backend client raises a typed refusal that carries the status and the code', async () => {
  const restore = stubFetch(async () =>
    jsonResponse({ error: 'Team not found', code: 'NOT_FOUND' }, 404)
  )
  try {
    const client = createBackendClient('token-1')
    await assert.rejects(
      () => client.events.acknowledge('evt-1'),
      (error: unknown) => {
        assert.ok(error instanceof BackendApiError)
        assert.equal(error.status, 404)
        assert.equal(error.code, 'NOT_FOUND')
        assert.match(error.message, /Backend API error 404/)
        return true
      }
    )
  } finally {
    restore()
  }
})

test('a refusal without a code still carries its status', async () => {
  const restore = stubFetch(async () => jsonResponse({ error: 'plain refusal' }, 403))
  try {
    const client = createBackendClient('token-1')
    await assert.rejects(
      () => client.events.acknowledge('evt-1'),
      (error: unknown) => {
        assert.ok(error instanceof BackendApiError)
        assert.equal(error.status, 403)
        assert.equal(error.code, null)
        return true
      }
    )
  } finally {
    restore()
  }
})

test('an authentication refusal is still classified as an auth failure', async () => {
  const shaped = Object.assign(new Error('Backend API error 401: {"error":"x"}'), {
    data: { httpStatus: 401, code: 'UNAUTHORIZED' },
  })
  assert.equal(classifyBackendError(shaped).kind, 'auth')
  assert.equal(
    classifyBackendError(new Error('Backend API error 403: {"error":"x"}')).kind,
    'auth'
  )
  assert.equal(classifyBackendError(new Error('Backend API error 500: boom')).kind, 'server')
})
