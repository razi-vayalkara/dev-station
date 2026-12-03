import { z } from "zod"

import { successEnvelopeSchema } from "./api.ts"
import {
  directoryAvailabilitySchema,
  projectIdSchema,
  windowsAbsolutePathSchema,
} from "./projects.ts"

export const PORT_PLACEHOLDER = "{{port}}"
export const serviceIdSchema = z.uuid()
export const serviceCategorySchema = z.enum([
  "FRONTEND",
  "BACKEND",
  "DATABASE",
  "WORKER",
  "CUSTOM",
])
export const portStrategySchema = z.enum([
  "ENVIRONMENT_VARIABLE",
  "COMMAND_ARGUMENT",
  "MONITOR_ONLY",
])
export const serviceNameSchema = z.string().trim().min(1).max(120)
export const serviceArgumentSchema = z
  .string()
  .max(4_096)
  .refine(
    (value) => !value.includes("\0"),
    "Arguments cannot contain null bytes."
  )
export const serviceArgumentsSchema = z.array(serviceArgumentSchema).max(128)
export const portArgumentsSchema = z.array(serviceArgumentSchema).max(32)
export const configuredPortSchema = z
  .number()
  .int()
  .min(1)
  .max(65_535)
  .nullable()
export const portEnvironmentVariableSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .max(120)
  .nullable()
export const executableSchema = z
  .string()
  .trim()
  .min(1)
  .max(32_767)
  .superRefine((value, context) => {
    if (/[\u0000-\u001f\u007f]/.test(value)) {
      context.addIssue({
        code: "custom",
        message: "Executable contains an invalid control character.",
      })
      return
    }
    if (/^[A-Za-z]:[\\/]/.test(value)) {
      if (!windowsAbsolutePathSchema.safeParse(value).success)
        context.addIssue({
          code: "custom",
          message: "Executable path is not supported.",
        })
      return
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
      context.addIssue({
        code: "custom",
        message:
          "Use an executable name or an absolute Windows executable path.",
      })
    }
  })

export const MAX_PRE_COMMANDS = 12
export const PRE_COMMAND_START_BLOCKED =
  "Pre-command execution is not available yet. Services with configured pre-commands cannot start."

const preCommandFields = {
  executable: executableSchema,
  arguments: z.array(serviceArgumentSchema).max(32),
}
const newPreCommandSchema = z.strictObject(preCommandFields)
const savedPreCommandSchema = newPreCommandSchema.extend({ id: z.uuid() })
const preCommandInputSchema = newPreCommandSchema.extend({
  id: z
    .uuid()
    .transform((value) => value.toLowerCase())
    .optional(),
})
function boundedCommands<T extends z.ZodType>(command: T) {
  return z
    .array(command)
    .max(MAX_PRE_COMMANDS)
    .refine(
      (commands) =>
        new TextEncoder().encode(JSON.stringify(commands)).length <= 16 * 1024,
      "Pre-commands must fit within 16 KiB."
    )
}
export const newPreCommandsSchema = boundedCommands(newPreCommandSchema)
export const preCommandsUpdateSchema = boundedCommands(
  preCommandInputSchema
).superRefine((commands, context) => {
  const ids = new Set<string>()
  commands.forEach(({ id }, index) => {
    if (!id) return
    if (ids.has(id))
      context.addIssue({
        code: "custom",
        path: [index, "id"],
        message: "Pre-command identifiers must be unique.",
      })
    ids.add(id)
  })
})

const serviceFields = {
  name: serviceNameSchema,
  category: serviceCategorySchema,
  workingDirectory: windowsAbsolutePathSchema,
  executable: executableSchema,
  arguments: serviceArgumentsSchema,
  configuredPort: configuredPortSchema,
  portStrategy: portStrategySchema,
  portEnvironmentVariable: portEnvironmentVariableSchema,
  portArguments: portArgumentsSchema,
}

export function validatePortConfiguration(
  value: {
    configuredPort: number | null
    portStrategy: z.infer<typeof portStrategySchema>
    portEnvironmentVariable: string | null
    portArguments: string[]
  },
  context: z.RefinementCtx
) {
  const placeholderCount = value.portArguments.reduce(
    (count, argument) => count + argument.split(PORT_PLACEHOLDER).length - 1,
    0
  )
  if (value.portStrategy === "ENVIRONMENT_VARIABLE") {
    if (value.configuredPort === null)
      context.addIssue({
        code: "custom",
        path: ["configuredPort"],
        message: "A port is required for environment-variable configuration.",
      })
    if (value.portEnvironmentVariable === null)
      context.addIssue({
        code: "custom",
        path: ["portEnvironmentVariable"],
        message: "An environment variable is required.",
      })
    if (value.portArguments.length)
      context.addIssue({
        code: "custom",
        path: ["portArguments"],
        message: "Port arguments are not allowed for this strategy.",
      })
  } else if (value.portStrategy === "COMMAND_ARGUMENT") {
    if (value.configuredPort === null)
      context.addIssue({
        code: "custom",
        path: ["configuredPort"],
        message: "A port is required for command-argument configuration.",
      })
    if (value.portEnvironmentVariable !== null)
      context.addIssue({
        code: "custom",
        path: ["portEnvironmentVariable"],
        message: "An environment variable is not allowed for this strategy.",
      })
    if (placeholderCount !== 1)
      context.addIssue({
        code: "custom",
        path: ["portArguments"],
        message: `Port arguments must contain exactly one ${PORT_PLACEHOLDER} placeholder.`,
      })
  } else {
    if (value.portEnvironmentVariable !== null)
      context.addIssue({
        code: "custom",
        path: ["portEnvironmentVariable"],
        message:
          "An environment variable is not allowed for monitoring-only ports.",
      })
    if (value.portArguments.length)
      context.addIssue({
        code: "custom",
        path: ["portArguments"],
        message: "Port arguments are not allowed for monitoring-only ports.",
      })
  }
}

export const serviceConfigurationSchema = z
  .object(serviceFields)
  .strict()
  .superRefine(validatePortConfiguration)
export const serviceCreateSchema = z
  .object({
    name: serviceNameSchema,
    category: serviceCategorySchema,
    workingDirectory: windowsAbsolutePathSchema,
    executable: executableSchema,
    arguments: serviceArgumentsSchema.optional().default([]),
    configuredPort: configuredPortSchema.optional().default(null),
    portStrategy: portStrategySchema.optional().default("MONITOR_ONLY"),
    portEnvironmentVariable: portEnvironmentVariableSchema
      .optional()
      .default(null),
    portArguments: portArgumentsSchema.optional().default([]),
    preCommands: newPreCommandsSchema.optional().default([]),
  })
  .strict()
  .superRefine(validatePortConfiguration)

export const serviceUpdateSchema = z
  .object({
    name: serviceNameSchema.optional(),
    category: serviceCategorySchema.optional(),
    workingDirectory: windowsAbsolutePathSchema.optional(),
    executable: executableSchema.optional(),
    arguments: serviceArgumentsSchema.optional(),
    configuredPort: configuredPortSchema.optional(),
    portStrategy: portStrategySchema.optional(),
    portEnvironmentVariable: portEnvironmentVariableSchema.optional(),
    portArguments: portArgumentsSchema.optional(),
    preCommands: preCommandsUpdateSchema.optional(),
  })
  .strict()
  .refine(
    (value) => Object.keys(value).length > 0,
    "At least one update is required."
  )

export const serviceSummarySchema = z.object({
  id: serviceIdSchema,
  projectId: projectIdSchema,
  ...serviceFields,
  preCommands: z.array(savedPreCommandSchema).max(MAX_PRE_COMMANDS).default([]),
  directoryAvailability: directoryAvailabilitySchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})
export const serviceDetailsSchema = serviceSummarySchema
export const serviceListResponseSchema = successEnvelopeSchema(
  z.object({ services: z.array(serviceSummarySchema) })
)
export const serviceResponseSchema = successEnvelopeSchema(serviceDetailsSchema)
export const serviceRemovalResponseSchema = successEnvelopeSchema(
  z.object({ id: serviceIdSchema, removed: z.literal(true) })
)

export type ServiceCategory = z.infer<typeof serviceCategorySchema>
export type PortStrategy = z.infer<typeof portStrategySchema>
export type ServiceSummary = z.infer<typeof serviceSummarySchema>
export type ServiceCreateInput = z.input<typeof serviceCreateSchema>
export type ServiceUpdateInput = z.input<typeof serviceUpdateSchema>
export type ServiceConfiguration = z.infer<typeof serviceConfigurationSchema>
export type PreCommandInput = z.infer<typeof preCommandInputSchema>
