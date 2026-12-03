import { z } from "zod"

import { successEnvelopeSchema } from "./api.ts"
import { projectIdSchema } from "./projects.ts"
import { serviceIdSchema } from "./services.ts"

export const logSourceSchema = z.enum(["stdout", "stderr", "system"])
export const EMPTY_LOG_EXECUTION = "00000000-0000-4000-8000-000000000000"

export const logRecordSchema = z.object({
  projectId: projectIdSchema,
  serviceId: serviceIdSchema,
  executionId: z.string().uuid(),
  sequence: z.number().int().positive(),
  capturedAt: z.iso.datetime(),
  source: logSourceSchema,
  text: z.string().max(16 * 1024),
})

export const logCursorSchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:0|[1-9]\d{0,15})$/i
  )

export const logExecutionSchema = z.object({
  executionId: z.string().uuid(),
  startedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
  earliestSequence: z.number().int().positive().nullable(),
  latestSequence: z.number().int().nonnegative(),
  retainedBytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
  records: z.array(logRecordSchema).max(5_000),
})

export const logSnapshotSchema = z.object({
  daemonInstanceId: z.string().uuid(),
  projectId: projectIdSchema,
  serviceId: serviceIdSchema,
  execution: logExecutionSchema.nullable(),
  historyUnavailable: z.boolean().optional(),
})

export const logSnapshotResponseSchema =
  successEnvelopeSchema(logSnapshotSchema)

const streamIdentitySchema = z.object({
  daemonInstanceId: z.string().uuid(),
  projectId: projectIdSchema,
  serviceId: serviceIdSchema,
})

export const logStreamEventSchema = z.discriminatedUnion("type", [
  streamIdentitySchema.extend({
    type: z.literal("metadata"),
    executionId: z.string().uuid().nullable(),
    earliestSequence: z.number().int().positive().nullable(),
    latestSequence: z.number().int().nonnegative(),
    historyUnavailable: z.boolean().optional(),
  }),
  z.object({ type: z.literal("record"), record: logRecordSchema }),
  z.object({
    type: z.literal("gap"),
    executionId: z.string().uuid(),
    requestedSequence: z.number().int().nonnegative(),
    earliestSequence: z.number().int().positive(),
  }),
  streamIdentitySchema.extend({
    type: z.literal("reset"),
    reason: z.enum([
      "DAEMON_REPLACED",
      "EXECUTION_REPLACED",
      "HISTORY_UNAVAILABLE",
    ]),
    executionId: z.string().uuid().nullable(),
  }),
  z.object({ type: z.literal("heartbeat"), capturedAt: z.iso.datetime() }),
])

export type LogSource = z.infer<typeof logSourceSchema>
export type LogRecord = z.infer<typeof logRecordSchema>
export type LogSnapshot = z.infer<typeof logSnapshotSchema>
export type LogStreamEvent = z.infer<typeof logStreamEventSchema>

export const logExecutionIdSchema = z.string().uuid()

export function logQueryParameters(url: URL, stream: boolean) {
  const allowed = stream ? ["cursor", "execution"] : ["execution"]
  if (
    [...url.searchParams.keys()].some(
      (key) => !allowed.includes(key) || url.searchParams.getAll(key).length > 1
    )
  )
    return null
  return {
    cursor: url.searchParams.get("cursor") ?? undefined,
    execution: url.searchParams.get("execution") ?? undefined,
  }
}
