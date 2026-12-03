import { z } from "zod"

import { successEnvelopeSchema } from "./api.ts"
import { projectIdSchema } from "./projects.ts"
import {
  configuredPortSchema,
  MAX_PRE_COMMANDS,
  serviceIdSchema,
} from "./services.ts"
import { serviceEnvironmentSchema } from "./service-environments.ts"

export const serviceRuntimeStatusSchema = z.enum([
  "STOPPED",
  "PREPARING",
  "STARTING",
  "RUNNING",
  "STOPPING",
  "FAILED",
  "UNKNOWN",
])

export const serviceRuntimeSchema = z.object({
  serviceId: serviceIdSchema,
  projectId: projectIdSchema,
  status: serviceRuntimeStatusSchema,
  executionId: z.string().uuid().nullable(),
  pid: z.number().int().positive().nullable(),
  startedAt: z.iso.datetime().nullable(),
  stoppedAt: z.iso.datetime().nullable(),
  uptimeMs: z.number().int().nonnegative().nullable(),
  exitCode: z.number().int().nullable(),
  terminationReason: z
    .enum([
      "REQUESTED",
      "EXITED",
      "CRASHED",
      "START_FAILED",
      "PREPARATION_FAILED",
      "TERMINATION_UNVERIFIED",
      "DAEMON_SHUTDOWN",
    ])
    .nullable(),
  lastError: z.string().max(1_024).nullable(),
  resolvedExecutable: z.string().max(32_767).nullable(),
  configuredPort: configuredPortSchema,
  launchEnvironment: serviceEnvironmentSchema.nullable().optional(),
  preparation: z
    .object({
      completedSteps: z.number().int().min(0).max(MAX_PRE_COMMANDS),
      totalSteps: z.number().int().min(1).max(MAX_PRE_COMMANDS),
      startedAt: z.iso.datetime(),
    })
    .optional(),
})

export const projectRuntimeSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  stopped: z.number().int().nonnegative(),
  preparing: z.number().int().nonnegative(),
  starting: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  stopping: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
})

export const serviceRuntimeListResponseSchema = successEnvelopeSchema(
  z.object({
    services: z.array(serviceRuntimeSchema),
    summary: projectRuntimeSummarySchema,
  })
)
export const serviceRuntimeResponseSchema =
  successEnvelopeSchema(serviceRuntimeSchema)

export const serviceOperationItemSchema = z
  .object({
    serviceId: serviceIdSchema,
    ok: z.boolean(),
    runtime: serviceRuntimeSchema.optional(),
    error: z
      .object({
        code: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
        message: z.string().min(1),
      })
      .optional(),
  })
  .superRefine((value, context) => {
    if (value.ok && !value.runtime)
      context.addIssue({
        code: "custom",
        message: "A successful operation requires runtime state.",
      })
    if (!value.ok && !value.error)
      context.addIssue({
        code: "custom",
        message: "A failed operation requires an error.",
      })
  })

export const projectRuntimeOperationResponseSchema = successEnvelopeSchema(
  z.object({
    projectId: projectIdSchema,
    results: z.array(serviceOperationItemSchema),
    summary: projectRuntimeSummarySchema,
  })
)

export type ServiceRuntimeStatus = z.infer<typeof serviceRuntimeStatusSchema>
export type ServiceRuntime = z.infer<typeof serviceRuntimeSchema>
export type ProjectRuntimeSummary = z.infer<typeof projectRuntimeSummarySchema>
export type ServiceOperationItem = z.infer<typeof serviceOperationItemSchema>
