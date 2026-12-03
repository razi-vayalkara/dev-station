import { z } from "zod"
import { successEnvelopeSchema } from "./api.ts"
import { projectIdSchema } from "./projects.ts"

export const terminalIdSchema = z.uuid()
export const terminalNameSchema = z.string().trim().min(1).max(80)
export const terminalStatusSchema = z.enum([
  "STARTING",
  "RUNNING",
  "DETACHED",
  "TERMINATING",
  "EXITED",
  "FAILED",
  "UNKNOWN",
])
export const terminalDimensionsSchema = z
  .object({
    columns: z.number().int().min(2).max(500),
    rows: z.number().int().min(1).max(200),
  })
  .strict()
export const terminalSessionSchema = z.object({
  id: terminalIdSchema,
  instanceId: z.uuid(),
  name: terminalNameSchema,
  projectId: projectIdSchema.nullable(),
  startingDirectory: z.string(),
  shell: z.literal("WINDOWS_POWERSHELL"),
  status: terminalStatusSchema,
  createdAt: z.iso.datetime(),
  lastActivityAt: z.iso.datetime(),
  attached: z.boolean(),
  dimensions: terminalDimensionsSchema,
  exit: z
    .object({
      code: z.number().int(),
      at: z.iso.datetime(),
      cleanupVerified: z.boolean(),
    })
    .nullable(),
})
export const terminalCreateSchema = z
  .object({
    name: terminalNameSchema.optional(),
    projectId: projectIdSchema.optional(),
    dimensions: terminalDimensionsSchema.optional(),
  })
  .strict()
export const terminalUpdateSchema = z
  .object({ name: terminalNameSchema })
  .strict()
export const terminalListResponseSchema = successEnvelopeSchema(
  z.object({ terminals: z.array(terminalSessionSchema) })
)
export const terminalResponseSchema = successEnvelopeSchema(
  terminalSessionSchema
)
export const terminalRemovalResponseSchema = successEnvelopeSchema(
  z.object({ id: terminalIdSchema, terminated: z.literal(true) })
)
export const terminalAttachTicketResponseSchema = successEnvelopeSchema(
  z.object({
    ticket: z.string().min(32).max(2048),
    expiresAt: z.iso.datetime(),
  })
)

export const terminalClientMessageSchema = z.discriminatedUnion("type", [
  z
    .object({
      v: z.literal(1),
      type: z.literal("input"),
      attachmentId: z.uuid(),
      data: z.string().max(90_000),
    })
    .strict(),
  z
    .object({
      v: z.literal(1),
      type: z.literal("resize"),
      attachmentId: z.uuid(),
      columns: z.number().int().min(2).max(500),
      rows: z.number().int().min(1).max(200),
    })
    .strict(),
  z
    .object({
      v: z.literal(1),
      type: z.literal("ack"),
      attachmentId: z.uuid(),
      sequence: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      v: z.literal(1),
      type: z.literal("heartbeat"),
      attachmentId: z.uuid(),
    })
    .strict(),
])

export type TerminalSession = z.infer<typeof terminalSessionSchema>
export type TerminalCreateInput = z.infer<typeof terminalCreateSchema>
