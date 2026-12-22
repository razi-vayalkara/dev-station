import { randomUUID } from "node:crypto"
import type {
  WorkspaceImport,
  WorkspacePreview,
} from "../contracts/workspace-import.ts"
import { getApplicationDatabase } from "./application-database.ts"
import { normalizeWindowsProjectPath } from "./paths.ts"
import { ProjectPersistenceError } from "./projects.ts"

export function snapshot(app: WorkspacePreview["applications"][number]) {
  return {
    id: app.id,
    directory: app.directory,
    repositoryId: app.repositoryId,
    kind: app.kind,
    technologies: app.technologies.map((t) => t.id),
    configuration: app.configurationRevision,
    commands: app.commands.map(({ id, fingerprint, name }) => ({
      id,
      fingerprint,
      name,
    })),
  }
}

export class ImportConflict extends Error {}

export async function previousImport(requestId: string, requestDigest: string) {
  const row = await getApplicationDatabase().workspaceImport.findUnique({
    where: { requestId },
    select: { projectId: true, requestDigest: true },
  })
  if (row && row.requestDigest !== requestDigest) throw new ImportConflict()
  return row?.projectId
}

export async function saveWorkspace(
  input: WorkspaceImport,
  preview: WorkspacePreview,
  requestDigest: string
) {
  const serviceRows = input.manualServices.map((configuration) => ({
    id: randomUUID(),
    configuration,
  }))
  const applications = input.applications.map((selection) => {
    const app = preview.applications.find(
      (a) => a.id === selection.applicationId
    )
    if (!app) throw new ImportConflict()
    const services = selection.services.map(
      ({ suggestionId, configuration }) => {
        const suggestion = app.suggestions.find((s) => s.id === suggestionId)
        if (!suggestion) throw new ImportConflict()
        const id = randomUUID()
        serviceRows.push({ id, configuration })
        return {
          id,
          commandId: suggestion.commandId,
          detected: suggestion.configuration,
        }
      }
    )
    return {
      ...snapshot(app),
      services,
    }
  })
  const repositories = preview.repositories
    .filter((r) => applications.some((a) => a.repositoryId === r.id))
    .map(({ id, rootPath }) => ({ id, rootPath }))
  try {
    // Prisma nested writes commit the registration, receipt and every service atomically.
    const project = await getApplicationDatabase().project.create({
      data: {
        ...input.project,
        ...normalizeWindowsProjectPath(preview.rootPath),
        workspaceImport: {
          create: {
            requestId: input.requestId,
            requestDigest,
            revision: preview.revision,
            baseline: { applications, repositories },
          },
        },
        services: {
          create: serviceRows.map(
            ({ id, configuration: { preCommands, ...config } }) => ({
              id,
              ...config,
              preCommands: {
                create: preCommands.map((command, position) => ({
                  ...command,
                  position,
                })),
              },
            })
          ),
        },
      },
      select: { id: true },
    })
    return project.id
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "P2002"
    ) {
      const previous = await previousImport(input.requestId, requestDigest)
      if (previous) return previous
      throw new ProjectPersistenceError(
        "PROJECT_ALREADY_EXISTS",
        "That directory is already registered."
      )
    }
    throw error
  }
}
