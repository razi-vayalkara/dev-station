import { workspaceEnvironmentSchema } from "./workspace-environment.ts"
import { z } from "zod"
import { successEnvelopeSchema } from "./api.ts"
import { discoveryLimits, discoveryResultSchema } from "./discovery.ts"
import { projectCreateSchema, windowsAbsolutePathSchema } from "./projects.ts"
import { serviceCreateSchema } from "./services.ts"

export const workspaceScanSchema = z.strictObject({
  rootPath: windowsAbsolutePathSchema,
  depth: z.int().min(0).max(16).default(6),
})

const id = z.uuid().toLowerCase()
const revision = z.string().regex(/^[a-f0-9]{64}$/)
const label = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u)
const relative = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (value) =>
      value === "." ||
      value
        .split("/")
        .every(
          (segment) =>
            segment.length > 0 &&
            !/[. ]$|[\\:<>"|?*\p{Cc}\p{Cf}]/u.test(segment)
        )
  )
const review = { scanId: id, revision }
const evidence = discoveryResultSchema.shape
const application = z.strictObject({
  id,
  name: label,
  directory: relative,
  repositoryId: id.nullable(),
  kind: z.enum([
    "application",
    "library",
    "infrastructure",
    "documentation",
    "configuration",
    "uncertain",
  ]),
  confidence: z.enum(["declared", "inferred", "ambiguous"]),
  environment: workspaceEnvironmentSchema.optional(),
  configurationRevision: revision.optional(),
  technologies: evidence.technologies,
  packageManagers: evidence.packageManagers,
  commands: z
    .array(
      evidence.commands.element.safeExtend({
        purpose: z.enum([
          "development",
          "production",
          "build",
          "test",
          "lint",
          "format",
          "migration",
          "seed",
          "install",
          "custom",
        ]),
        mode: z.enum(["service", "task"]),
      })
    )
    .max(discoveryLimits.commands),
  suggestions: z
    .array(
      z.strictObject({
        id,
        commandId: revision,
        configuration: serviceCreateSchema,
      })
    )
    .max(16),
})
const repository = z.strictObject({
  id,
  rootPath: windowsAbsolutePathSchema,
  kind: z.enum(["standard", "worktree", "submodule", "unknown"]),
  branch: z.string().min(1).max(512).nullable(),
})
function unique(values: string[]) {
  return new Set(values).size === values.length
}

export const workspacePreviewSchema = z
  .strictObject({
    ...review,
    rescan: z
      .strictObject({
        projectId: id,
        revision,
        changes: z.array(z.string().max(4096)).max(256),
        eligible: z.array(id).max(4096),
      })
      .optional(),
    rootPath: windowsAbsolutePathSchema,
    name: label,
    structure: z.enum([
      "single",
      "multi-repository",
      "monorepo",
      "workspace",
      "unknown",
    ]),
    status: z.enum(["complete", "partial"]),
    warnings: evidence.warnings,
    repositories: z.array(repository).max(128),
    applications: z.array(application).max(256),
  })
  .refine((value) => {
    const repos = new Set(value.repositories.map((r) => r.id))
    return (
      repos.size === value.repositories.length &&
      unique(value.applications.map((a) => a.id)) &&
      unique(
        value.applications.flatMap((a) => a.suggestions.map((s) => s.id))
      ) &&
      (value.status === "complete" || value.warnings.length > 0) &&
      value.applications.every(
        (a) =>
          (!a.repositoryId || repos.has(a.repositoryId)) &&
          unique(a.commands.map((c) => c.id)) &&
          (!a.suggestions.length ||
            (["application", "infrastructure"].includes(a.kind) &&
              a.confidence !== "ambiguous" &&
              a.suggestions.every((s) =>
                a.commands.some(
                  (c) =>
                    c.id === s.commandId &&
                    c.mode === "service" &&
                    c.invocation &&
                    c.invocation.executable === s.configuration.executable &&
                    c.invocation.args.length ===
                      s.configuration.arguments.length &&
                    c.invocation.args.every(
                      (arg, index) => arg === s.configuration.arguments[index]
                    ) &&
                    c.confidence !== "ambiguous"
                )
              )))
      )
    )
  }, "Invalid workspace references or unsupported service suggestion.")

export const workspacePreviewResponseSchema = successEnvelopeSchema(
  workspacePreviewSchema
)

export const workspaceImportSchema = z
  .strictObject({
    ...review,
    requestId: id,
    project: projectCreateSchema,
    applications: z
      .array(
        z.strictObject({
          applicationId: id,
          services: z
            .array(
              z.strictObject({
                suggestionId: id,
                configuration: serviceCreateSchema,
              })
            )
            .max(16),
        })
      )
      .max(256),
    manualServices: z.array(serviceCreateSchema).max(128),
  })
  .refine((input) => {
    const selected = input.applications.flatMap((a) => a.services)
    const services = [
      ...input.manualServices,
      ...selected.map((s) => s.configuration),
    ]
    return (
      unique(input.applications.map((a) => a.applicationId)) &&
      unique(selected.map((s) => s.suggestionId)) &&
      unique(services.map((s) => s.name.toLowerCase()))
    )
  }, "Duplicate application, suggestion or service name.")

export const scanRequestSchema = z.union([
  workspaceScanSchema,
  z.strictObject({ projectId: id }),
])
export const workspaceApplySchema = z.strictObject({
  ...review,
  projectId: id,
  baselineRevision: revision,
  suggestions: z.array(id).max(128).refine(unique),
})
export const saveRequestSchema = z.union([
  workspaceImportSchema,
  workspaceApplySchema,
])
export const installRequestSchema = z.strictObject({
  ...review,
  projectId: id,
  applicationId: id,
  commandId: revision,
})
export type WorkspaceApply = z.infer<typeof workspaceApplySchema>
export type InstallRequest = z.infer<typeof installRequestSchema>
export type WorkspaceScan = z.infer<typeof workspaceScanSchema>
export type WorkspacePreview = z.infer<typeof workspacePreviewSchema>
export type WorkspaceImport = z.infer<typeof workspaceImportSchema>
