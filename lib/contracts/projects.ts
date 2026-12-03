import { z } from "zod"

import { successEnvelopeSchema } from "./api.ts"

export const projectIdSchema = z.uuid()
export const projectNameSchema = z.string().trim().min(1).max(120)
export const projectDescriptionSchema = z.string().trim().max(2_000).nullable()
export const windowsAbsolutePathSchema = z
  .string()
  .trim()
  .min(3)
  .max(32_767)
  .refine((value) => !value.includes("\0"), "Path contains an invalid null byte.")
  .refine(
    (value) => /^[A-Za-z]:[\\/]/.test(value),
    "A drive-qualified absolute Windows path is required."
  )
  .refine(
    (value) => !/^(?:[\\/]{2}|[\\/][.?][\\/])/.test(value),
    "Network and device namespace paths are not supported."
  )

export const directoryAvailabilitySchema = z.enum([
  "available",
  "missing",
  "inaccessible",
  "unsupported",
])

export const projectSummarySchema = z.object({
  id: projectIdSchema,
  name: projectNameSchema,
  description: projectDescriptionSchema,
  rootPath: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  serviceCount: z.number().int().nonnegative(),
})

export const projectDetailsSchema = projectSummarySchema.extend({
  directoryAvailability: directoryAvailabilitySchema,
})

export const projectListResponseSchema = successEnvelopeSchema(
  z.object({ projects: z.array(projectSummarySchema) })
)
export const projectResponseSchema = successEnvelopeSchema(projectDetailsSchema)
export const projectCreateSchema = z.object({
  name: projectNameSchema,
  description: projectDescriptionSchema.optional().default(null),
  rootPath: windowsAbsolutePathSchema,
}).strict()
export const projectUpdateSchema = z
  .object({
    name: projectNameSchema.optional(),
    description: projectDescriptionSchema.optional(),
    rootPath: windowsAbsolutePathSchema.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "At least one update is required.")

export const projectRemovalResponseSchema = successEnvelopeSchema(
  z.object({ id: projectIdSchema, removed: z.literal(true) })
)

export const filesystemRootSchema = z.object({ path: z.string(), label: z.string() })
export const filesystemRootsResponseSchema = successEnvelopeSchema(
  z.object({ roots: z.array(filesystemRootSchema) })
)
export const directoryEntrySchema = z.object({ name: z.string(), path: z.string() })
export const directoryListingQuerySchema = z.object({
  path: windowsAbsolutePathSchema,
  limit: z.coerce.number().int().min(1).max(500).default(200),
})
export const directoryListingResponseSchema = successEnvelopeSchema(
  z.object({
    currentPath: z.string(),
    parentPath: z.string().nullable(),
    directories: z.array(directoryEntrySchema),
    truncated: z.boolean(),
    limit: z.number().int().positive(),
  })
)
export const directoryValidationSchema = z.object({ path: windowsAbsolutePathSchema }).strict()
export const directoryValidationResponseSchema = successEnvelopeSchema(
  z.object({
    displayPath: z.string(),
    exists: z.boolean(),
    accessible: z.boolean(),
    supported: z.boolean(),
    isDirectory: z.boolean(),
    suggestedName: z.string(),
  })
)

export type ProjectSummary = z.infer<typeof projectSummarySchema>
export type ProjectDetails = z.infer<typeof projectDetailsSchema>
export type ProjectCreateInput = z.input<typeof projectCreateSchema>
export type ProjectUpdateInput = z.input<typeof projectUpdateSchema>
export type DirectoryListing = z.infer<typeof directoryListingResponseSchema>["data"]
export type DirectoryValidation = z.infer<typeof directoryValidationResponseSchema>["data"]
