import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, protectedProcedure } from '../trpc'
import { BackendApiError, createBackendClient, type AppResponse } from '../services/backend'

const platformSchema = z.enum(['vercel', 'railway', 'heroku', 'aws', 'gcp', 'azure', 'custom'])
const checkTypeSchema = z.enum(['http', 'tcp', 'keyword'])
const httpUrlSchema = z.string().trim().url().max(2048).refine((value) => {
  const parsed = new URL(value)
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password
}, 'Use an http or https URL without embedded credentials')

const healthResultSchema = z.object({
  status: z.string().min(1),
  statusCode: z.number().int().nullable(),
  latencyMs: z.number().nonnegative().nullable(),
  errorType: z.string().nullable(),
  errorDetail: z.string().nullable().default(null),
  checkedAt: z.string().min(1),
})

const appSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  url: httpUrlSchema,
  platform: platformSchema,
  checkType: checkTypeSchema,
  checkTarget: z.string().min(1),
  checkIntervalSec: z.number().int(),
  checkTimeoutSec: z.number().int(),
  enabled: z.boolean(),
  alertChannelId: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  latestHealth: healthResultSchema.nullable().optional(),
})

const monitorSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  source: z.string().min(1),
  enabled: z.boolean(),
  lastStatus: z.string().min(1),
  lastRun: z.string().min(1).nullable(),
})

const channelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.string().min(1),
  enabled: z.boolean(),
})

function monitoringError(error: unknown): TRPCError {
  if (error instanceof TRPCError) return error
  if (error instanceof BackendApiError) {
    switch (error.status) {
      case 400:
        return new TRPCError({ code: 'BAD_REQUEST', message: 'The backend rejected this configuration. Review the application URL, check target, and alert channel.' })
      case 401:
        return new TRPCError({ code: 'UNAUTHORIZED', message: 'Your session could not be verified. Sign in again before continuing.' })
      case 403:
        return new TRPCError({ code: 'FORBIDDEN', message: 'You do not have permission to change applications for this organization.' })
      case 404:
        return new TRPCError({ code: 'NOT_FOUND', message: 'The requested application or alert channel was not found.' })
      case 409:
        return new TRPCError({ code: 'CONFLICT', message: 'This application conflicts with an existing configuration.' })
      case 429:
        return new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'The backend asked you to wait before running another check.' })
      case 503:
      case 504:
        return new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'The monitoring service is temporarily unavailable. No new success was confirmed.' })
      default:
        return new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'The monitoring service did not complete the request.' })
    }
  }
  if (error instanceof TypeError) {
    return new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'The monitoring service could not be reached. No new success was confirmed.' })
  }
  return new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'The monitoring service returned an unusable response.' })
}

async function monitorRequest<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request()
  } catch (error) {
    throw monitoringError(error)
  }
}

function sanitizeApp(app: AppResponse): AppResponse {
  if (!app.latestHealth) return app
  return { ...app, latestHealth: { ...app.latestHealth, errorDetail: null } }
}

export const monitorsRouter = router({
  list: protectedProcedure
    .output(z.object({ monitors: z.array(monitorSchema), count: z.number().int().nonnegative() }))
    .query(({ ctx }) => monitorRequest(async () => {
      const { apps, count } = await createBackendClient(ctx.token).apps.list()
      return {
        monitors: apps.map((app) => ({
          id: app.id,
          name: app.name,
          source: app.platform,
          enabled: app.enabled,
          lastStatus: app.latestHealth?.status ?? 'not_tested',
          lastRun: app.latestHealth?.checkedAt ?? null,
        })),
        count,
      }
    })),

  detail: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .output(appSchema)
    .query(({ ctx, input }) => monitorRequest(async () => {
      const { app } = await createBackendClient(ctx.token).apps.get(input.id)
      return sanitizeApp(app)
    })),

  create: protectedProcedure
    .input(z.object({
      name: z.string().trim().min(1).max(120),
      url: httpUrlSchema,
      platform: platformSchema,
      checkType: checkTypeSchema,
      checkTarget: z.string().trim().min(1).max(2048),
      checkIntervalSec: z.number().int().min(10).max(86400),
      checkTimeoutSec: z.number().int().min(1).max(30),
      keyword: z.string().trim().min(1).max(256).optional(),
      enabled: z.literal(true),
      alertChannelId: z.string().trim().min(1),
    }))
    .output(appSchema)
    .mutation(({ ctx, input }) => monitorRequest(() => createBackendClient(ctx.token).apps.create(input).then(({ app }) => sanitizeApp(app)))),

  testCheck: protectedProcedure
    .input(z.object({ appId: z.string().min(1) }))
    .output(healthResultSchema)
    .mutation(({ ctx, input }) => monitorRequest(async () => {
      const { result } = await createBackendClient(ctx.token).apps.testCheck(input.appId)
      return { ...result, errorDetail: null }
    })),

  alertChannels: protectedProcedure
    .output(z.object({ channels: z.array(channelSchema), count: z.number().int().nonnegative() }))
    .query(({ ctx }) => monitorRequest(() => createBackendClient(ctx.token).notifications.listChannels())),

  createInAppChannel: protectedProcedure
    .input(z.object({ name: z.string().trim().min(1).max(120) }))
    .output(z.object({ success: z.literal(true), id: z.string().min(1), name: z.string().min(1), type: z.string().min(1) }))
    .mutation(({ ctx, input }) => monitorRequest(() => createBackendClient(ctx.token).notifications.createChannel({
      name: input.name,
      type: 'in-app-websocket',
      config: {},
    }))),
})
