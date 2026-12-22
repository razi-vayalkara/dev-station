import { randomUUID, createHash } from "node:crypto"
import { z } from "zod"
import type {
  WorkspacePreview,
  WorkspaceApply,
} from "../contracts/workspace-import.ts"
import { serviceCreateSchema } from "../contracts/services.ts"
import { getApplicationDatabase } from "./application-database.ts"
import { ImportConflict, snapshot } from "./workspace-import.ts"

const baselineSchema = z.object({
  repositories: z.array(z.object({ id: z.string(), rootPath: z.string() })),
  applications: z.array(
    z.object({
      id: z.string(),
      directory: z.string(),
      kind: z.string(),
      repositoryId: z.string().nullable(),
      technologies: z.array(z.string()),
      configuration: z.string().optional(),
      commands: z.array(
        z.object({
          id: z.string(),
          fingerprint: z.string().nullable(),
          name: z.string().optional(),
        })
      ),
      services: z.array(
        z.object({
          id: z.string(),
          commandId: z.string(),
          detected: serviceCreateSchema,
        })
      ),
    })
  ),
})
function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}
const stateFields = {
  rootPath: true,
  workspaceImport: true,
  services: {
    select: { id: true, name: true, updatedAt: true },
    orderBy: { id: "asc" },
  },
} as const
async function readState(projectId: string) {
  const project = await getApplicationDatabase().project.findUniqueOrThrow({
    where: { id: projectId },
    select: stateFields,
  })
  return {
    project,
    revision: hash(project),
    baseline: baselineSchema.parse(
      project.workspaceImport?.baseline ?? {
        applications: [],
        repositories: [],
      }
    ),
  }
}

export async function reviewChanges(
  projectId: string,
  preview: WorkspacePreview
) {
  const { project, revision, baseline } = await readState(projectId)
  if (project.rootPath !== preview.rootPath) throw new ImportConflict()
  const changes: string[] = []
  const add = (message: string) => {
    if (changes.length < 255) changes.push(message)
    else if (changes.length === 255)
      changes.push("More changes omitted. Review all applications below.")
  }
  for (const repo of preview.repositories)
    if (!baseline.repositories.some((r) => r.rootPath === repo.rootPath))
      add("New repository · " + repo.rootPath)
  const eligible: string[] = []
  for (const app of preview.applications) {
    const old = baseline.applications.find((a) => a.directory === app.directory)
    if (!old) add("New application · " + app.directory)
    else {
      if (
        old.kind !== app.kind ||
        old.configuration !== app.configurationRevision ||
        hash(old.technologies) !== hash(app.technologies.map((t) => t.id))
      )
        add("Configuration or runtime evidence changed · " + app.directory)
      for (const command of app.commands) {
        const prior = old.commands.find((c) => c.id === command.id)
        if (!prior || prior.fingerprint !== command.fingerprint)
          add(
            (prior ? "Command source changed" : "New command") +
              " · " +
              app.directory +
              " · " +
              command.name
          )
      }
      if (preview.status === "complete")
        for (const c of old.commands)
          if (!app.commands.some((n) => n.id === c.id))
            add(
              "Command no longer detected · " +
                app.directory +
                " · " +
                (c.name ?? "previous command")
            )
    }
    for (const s of app.suggestions)
      if (
        !old?.services.some(
          (row) =>
            row.commandId === s.commandId &&
            project.services.some((service) => service.id === row.id)
        ) &&
        !project.services.some(
          (service) =>
            service.name.toLowerCase() === s.configuration.name.toLowerCase()
        )
      )
        eligible.push(s.id)
  }
  if (preview.status === "complete")
    for (const old of baseline.applications)
      if (!preview.applications.some((a) => a.directory === old.directory))
        add("No longer detected · " + old.directory)
  preview.rescan = { projectId, revision, changes, eligible }
}

export async function applyChanges(
  input: WorkspaceApply,
  preview: WorkspacePreview
) {
  const review = preview.rescan
  if (
    !review ||
    review.projectId !== input.projectId ||
    review.revision !== input.baselineRevision ||
    preview.status !== "complete" ||
    input.suggestions.some((id) => !review.eligible.includes(id))
  )
    throw new ImportConflict()
  const { baseline, revision } = await readState(input.projectId)
  if (revision !== review.revision) throw new ImportConflict()
  const rows: (Omit<z.infer<typeof serviceCreateSchema>, "preCommands"> & {
    id: string
  })[] = []
  const applications = []
  for (const app of preview.applications) {
    const old = baseline.applications.find((a) => a.directory === app.directory)
    const services = old?.services ?? []
    for (const suggestion of app.suggestions) {
      if (!input.suggestions.includes(suggestion.id)) continue
      const id = randomUUID()
      const { preCommands, ...config } = suggestion.configuration
      if (preCommands.length) throw new ImportConflict()
      rows.push({ id, ...config })
      services.push({
        id,
        commandId: suggestion.commandId,
        detected: suggestion.configuration,
      })
    }
    applications.push({ ...snapshot(app), id: old?.id ?? app.id, services })
  }
  const data = {
    revision: preview.revision,
    baseline: {
      applications,
      repositories: preview.repositories.map(({ id, rootPath }) => ({
        id,
        rootPath,
      })),
    },
  }
  const db = getApplicationDatabase()
  await db.$transaction(async (tx) => {
    const project = await tx.project.findUniqueOrThrow({
      where: { id: input.projectId },
      select: stateFields,
    })
    if (hash(project) !== revision) throw new ImportConflict()
    await tx.project.update({
      where: { id: input.projectId },
      data: {
        workspaceImport: {
          upsert: {
            create: {
              ...data,
              requestId: randomUUID(),
              requestDigest: revision,
            },
            update: data,
          },
        },
        services: { create: rows },
      },
    })
  })
  return input.projectId
}
