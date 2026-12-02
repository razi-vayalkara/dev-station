import { z } from "zod"
import { successEnvelopeSchema } from "./api.ts"
import { serviceIdSchema } from "./services.ts"

export const serviceEnvironmentSchema = z.enum(["DEVELOPMENT", "TESTING"])
export type ServiceEnvironment = z.infer<typeof serviceEnvironmentSchema>
export const environmentKeySchema = z
  .string()
  .min(1)
  .max(120)
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]*$/,
    "Use letters, digits, and underscores; start with a letter or underscore."
  )
export const environmentValueSchema = z
  .string()
  .max(8_192)
  .refine(
    (value) =>
      !value.includes("\0") && new TextEncoder().encode(value).length <= 8_192,
    "Values cannot contain null bytes or exceed 8 KiB."
  )

// These names control the daemon, its credentials, or Windows process loading.
export function isProtectedEnvironmentKey(key: string): boolean {
  const name = key.toUpperCase()
  return (
    (name.startsWith("DEVSTATION_") && name !== "DEVSTATION_TEST_PROFILE") ||
    name.startsWith("DAEMON_") ||
    [
      "DATABASE_URL",
      "TEST_DATABASE_URL",
      "PGPASSWORD",
      "PATH",
      "PATHEXT",
      "SYSTEMROOT",
      "WINDIR",
      "COMSPEC",
      "TEMP",
      "TMP",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "PROGRAMFILES",
      "PROGRAMFILES(X86)",
      "NODE_OPTIONS",
    ].includes(name)
  )
}

export const environmentRowInputSchema = z
  .object({
    id: serviceIdSchema.optional(),
    key: environmentKeySchema,
    value: environmentValueSchema.optional(),
    locked: z.boolean(),
    sensitive: z.boolean(),
  })
  .strict()

export const environmentProfileSaveSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    rows: z.array(environmentRowInputSchema).max(64),
  })
  .strict()
  .superRefine((profile, context) => {
    const seen = new Set<string>()
    let bytes = 0
    profile.rows.forEach((row, index) => {
      const normalized = row.key.toUpperCase()
      if (seen.has(normalized))
        context.addIssue({
          code: "custom",
          path: ["rows", index, "key"],
          message: "Variable names must be unique within this environment.",
        })
      seen.add(normalized)
      if (isProtectedEnvironmentKey(row.key))
        context.addIssue({
          code: "custom",
          path: ["rows", index, "key"],
          message: "This variable name is reserved.",
        })
      bytes +=
        new TextEncoder().encode(row.key).length +
        new TextEncoder().encode(row.value ?? "").length
    })
    if (bytes > 64 * 1024)
      context.addIssue({
        code: "custom",
        path: ["rows"],
        message: "The environment profile exceeds 64 KiB.",
      })
  })

export const environmentRowSchema = z.object({
  id: serviceIdSchema,
  key: environmentKeySchema,
  locked: z.boolean(),
  sensitive: z.boolean(),
  position: z.number().int().nonnegative(),
  value: z.string().optional(),
})
export const environmentProfileResponseSchema = successEnvelopeSchema(
  z.object({
    environment: serviceEnvironmentSchema,
    revision: z.number().int().nonnegative(),
    rows: z.array(environmentRowSchema),
  })
)
export const environmentRevealResponseSchema = successEnvelopeSchema(
  z.object({ value: z.string() })
)
