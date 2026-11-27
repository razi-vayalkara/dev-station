import { z } from "zod"

import { successEnvelopeSchema } from "./api.ts"

export const daemonVersionSchema = z.string().min(1).max(64)

export const livenessDataSchema = z.object({
  status: z.literal("live"),
  version: daemonVersionSchema,
})

export const livenessResponseSchema = successEnvelopeSchema(livenessDataSchema)

export const readinessDataSchema = z.object({
  status: z.literal("ready"),
  database: z.object({
    status: z.literal("available"),
    latencyMs: z.number().nonnegative().finite(),
  }),
})

export const readinessResponseSchema = successEnvelopeSchema(readinessDataSchema)

export const systemInfoDataSchema = z.object({
  version: daemonVersionSchema,
  platform: z.enum(["aix", "android", "darwin", "freebsd", "haiku", "linux", "openbsd", "sunos", "win32", "cygwin", "netbsd"]),
  uptimeSeconds: z.number().nonnegative().finite(),
})

export const systemInfoResponseSchema = successEnvelopeSchema(systemInfoDataSchema)

export const daemonConnectionStateSchema = z.enum([
  "not_configured",
  "connecting",
  "connected",
  "degraded",
  "disconnected",
])

export const daemonStatusDataSchema = z.object({
  state: daemonConnectionStateSchema,
  message: z.string().min(1),
  observedAt: z.iso.datetime(),
  version: daemonVersionSchema.optional(),
  platform: systemInfoDataSchema.shape.platform.optional(),
  uptimeSeconds: z.number().nonnegative().finite().optional(),
})

export const daemonStatusResponseSchema = successEnvelopeSchema(daemonStatusDataSchema)

export type LivenessData = z.infer<typeof livenessDataSchema>
export type ReadinessData = z.infer<typeof readinessDataSchema>
export type SystemInfoData = z.infer<typeof systemInfoDataSchema>
export type DaemonConnectionState = z.infer<typeof daemonConnectionStateSchema>
export type DaemonStatusData = z.infer<typeof daemonStatusDataSchema>
