import { z } from "zod"
import { successEnvelopeSchema } from "./api.ts"
import { projectIdSchema, windowsAbsolutePathSchema } from "./projects.ts"
import { serviceIdSchema } from "./services.ts"

export const DISCOVERY_RESPONSE_BYTES = 256 * 1024
export const DISCOVERED_RUN_STARTUP_MS = 4_000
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
    powerShellReview: digest.optional(),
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

export const discoveredRunInputSchema = z.strictObject({
  commandId: digest,
  review: digest,
  confirmationId: z.uuid(),
})
export type DiscoveredRunInput = z.infer<typeof discoveredRunInputSchema>

export const directoryDiscoveryInputSchema = z.strictObject({
  workingDirectory: windowsAbsolutePathSchema,
})

export const configurationExecutables = [
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "node",
  "python",
  "uv",
  "poetry",
  "flutter",
  "dart",
  "docker",
  "go",
  "cargo",
  "dotnet",
  "mvn",
  "gradle",
  "composer",
] as const
const executableAvailability = z.strictObject({
  executable: z.enum(configurationExecutables),
  status: z.enum(["resolvable", "missing", "unsupported", "unverified"]),
  kind: z.enum(["native", "node-wrapper"]).nullable(),
})

const directoryDiscoveryEvidenceSchema = discoveryResultSchema
  .pick({
    projectId: true,
    projectRevision: true,
    technologies: true,
    packageManagers: true,
    commands: true,
    warnings: true,
  })
  .extend({
    workingDirectory: windowsAbsolutePathSchema,
    cwd: relative,
    executables: z
      .array(executableAvailability)
      .max(configurationExecutables.length),
  })
export const runCommandRecommendationsSchema = z.strictObject({
  FRONTEND: digest.nullable(),
  BACKEND: digest.nullable(),
  DATABASE: digest.nullable(),
  WORKER: digest.nullable(),
  CUSTOM: digest.nullable(),
})
export const directoryDiscoveryResultSchema = directoryDiscoveryEvidenceSchema
  .extend({
    recommendations: runCommandRecommendationsSchema,
  })
  .superRefine(({ commands, recommendations, cwd, executables }, context) => {
    const resolvable = new Set<string>(
      executables
        .filter(({ status }) => status === "resolvable")
        .map(({ executable }) => executable)
    )
    const applicable = new Set(
      commands
        .filter(
          (command) =>
            command.cwd === cwd &&
            command.category !== "configured" &&
            command.invocation &&
            resolvable.has(command.invocation.executable)
        )
        .map(({ id }) => id)
    )
    for (const [category, id] of Object.entries(recommendations)) {
      if (id !== null && !applicable.has(id))
        context.addIssue({
          code: "custom",
          path: ["recommendations", category],
          message: "Recommendation must reference a returned command.",
        })
    }
  })
export const directoryDiscoveryResponseSchema = successEnvelopeSchema(
  directoryDiscoveryResultSchema
)
export type DirectoryDiscoveryResult = z.infer<
  typeof directoryDiscoveryResultSchema
>
export type DirectoryDiscoveryEvidence = z.infer<
  typeof directoryDiscoveryEvidenceSchema
>
