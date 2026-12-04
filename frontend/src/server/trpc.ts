import { initTRPC, TRPCError } from '@trpc/server'
import { BackendApiError } from './services/backend'

export interface TRPCContext {
  userId: string | null
  token: string | null
}

const t = initTRPC.context<TRPCContext>().create()

export const router = t.router

/**
 * The refusal contract, carried through the tRPC layer.
 *
 * The backend client raises a typed `BackendApiError` with the status and the
 * backend's own code; without a mapping the tRPC layer treats every unknown
 * error as INTERNAL_SERVER_ERROR, so a backend 401 and a backend 403 both
 * reached the browser as HTTP 500 and the dashboard could not tell an expired
 * session from a broken server (NOC-457 F3).
 */
const refusalContract = t.middleware(async ({ next }) => {
  const result = await next()
  if (!result.ok) {
    const cause = result.error.cause
    if (cause instanceof BackendApiError) {
      throw new TRPCError({
        code: trpcCodeForStatus(cause.status),
        message: cause.message,
        cause,
      })
    }
  }
  return result
})

/** The tRPC code that carries the backend's status to the browser. */
function trpcCodeForStatus(status: number): TRPCError['code'] {
  if (status === 400 || status === 422) return 'BAD_REQUEST'
  if (status === 401) return 'UNAUTHORIZED'
  if (status === 403) return 'FORBIDDEN'
  if (status === 404) return 'NOT_FOUND'
  if (status === 409) return 'CONFLICT'
  return 'INTERNAL_SERVER_ERROR'
}

const baseProcedure = t.procedure.use(refusalContract)

export const publicProcedure = baseProcedure

export const protectedProcedure = baseProcedure.use(async ({ ctx, next }) => {
  if (!ctx.userId) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Authentication required' })
  }
  return next({ ctx: { ...ctx, userId: ctx.userId, token: ctx.token } })
})

// For procedures that proxy a protected backend call: an authenticated user
// without a bearer token can never reach the tenant-scoped backend, so the
// procedure fails closed instead of sending an anonymous request.
export const tokenProcedure = baseProcedure.use(async ({ ctx, next }) => {
  if (!ctx.userId || !ctx.token) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Authentication required' })
  }
  return next({ ctx: { ...ctx, userId: ctx.userId, token: ctx.token } })
})
