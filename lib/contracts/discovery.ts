import { z } from "zod"
import { successEnvelopeSchema } from "./api.ts"
import { projectIdSchema } from "./projects.ts"
import { serviceIdSchema } from "./services.ts"

export const DISCOVERY_RESPONSE_BYTES = 256 * 1024
export const discoveryLimits = {
  technologies: 80,
  files: 100,
  commands: 96,
  warnings: 32,
  packages: 24,
  composeServices: 24,
  path: 1024,
  version: 120,
} as const

const text = (size: number) =>
  z
    .string()
    .min(1)
    .max(size)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u)
const relative = text(discoveryLimits.path).refine(
  (value) =>
    value === "." ||
    value
      .split("/")
      .every(
        (part) =>
          part !== "" && part !== "." && part !== ".." && !/[:\\]/.test(part)
      )
)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const scope = z.enum(["service", "workspace"])
const confidence = z.enum(["declared", "inferred", "ambiguous"])
const manager = z.enum(["npm", "pnpm", "yarn", "bun"])
export const technologyCategorySchema = z.enum([
  "language",
  "framework",
  "runtime",
  "package-manager",
  "library",
  "data",
  "tooling",
  "container",
])

const technology = z.strictObject({
  id: text(64),
  name: text(120),
  category: technologyCategorySchema,
  version: text(discoveryLimits.version).nullable(),
  versionSource: text(80).nullable(),
  source: relative,
  confidence,
})

const file = z.strictObject({
  path: relative,
  type: text(80),
  scope,
  status: z.enum(["parsed", "presence", "unreadable", "malformed"]),
  fingerprint: digest.nullable(),
})

const invocation = z.strictObject({
  executable: text(256),
  args: z
    .array(
      z
        .string()
        .max(512)
        .regex(/^[^\p{Cc}\p{Cf}]*$/u)
    )
    .max(24),
})

const command = z
  .strictObject({
    id: digest,
    category: z.enum(["configured", "declared", "suggested"]),
    name: text(256),
    task: text(256).nullable(),
    scope,
    source: relative.nullable(),
    cwd: relative,
    packageManager: text(32).nullable(),
    confidence,
    fingerprint: digest.nullable(),
    invocation: invocation.nullable(),
    preview: text(1024).nullable(),
    reason: text(180).nullable(),
  })
  .superRefine((value, context) => {
    if (
      (value.invocation === null) !== (value.reason !== null) ||
      (value.preview && !value.invocation)
    ) {
      context.addIssue({ code: "custom", message: "Inconsistent invocation." })
    }
  })

export const discoveryResultSchema = z.strictObject({
  projectId: projectIdSchema,
  serviceId: serviceIdSchema,
  projectRevision: z.iso.datetime(),
  serviceRevision: z.iso.datetime(),
  scannedAt: z.iso.datetime(),
  status: z.enum(["complete", "partial", "unknown"]),
  technologies: z.array(technology).max(discoveryLimits.technologies),
  packageManagers: z
    .array(
      z.strictObject({
        cwd: relative,
        status: z.enum(["detected", "assumed", "ambiguous"]),
        manager: manager.nullable(),
        version: text(discoveryLimits.version).nullable(),
        evidence: z
          .array(
            z.strictObject({
              manager,
              source: relative,
              kind: z.enum(["declaration", "lockfile", "workspace"]),
            })
          )
          .max(24),
      })
    )
    .max(2),
  packages: z
    .array(
      z.strictObject({
        name: text(256),
        version: text(discoveryLimits.version).nullable(),
        source: relative,
        scope,
      })
    )
    .max(discoveryLimits.packages),
  composeServices: z
    .array(z.strictObject({ name: text(64), source: relative }))
    .max(discoveryLimits.composeServices),
  files: z.array(file).max(discoveryLimits.files),
  commands: z.array(command).max(discoveryLimits.commands),
  warnings: z
    .array(z.strictObject({ code: text(64), source: relative.nullable() }))
    .max(discoveryLimits.warnings),
})
export const discoveryResponseSchema = successEnvelopeSchema(
  discoveryResultSchema
)
export type DiscoveryResult = z.infer<typeof discoveryResultSchema>
export type DiscoveryCommand = z.infer<typeof command>
