import path from "node:path"
import { DISCOVERY_RESPONSE_BYTES } from "../../../lib/contracts/discovery.ts"
import type { TerminalManager } from "../terminals/manager.ts"
import { resolveExecutable } from "../process/executable.ts"
import {
  applyChanges,
  reviewChanges,
} from "../../../lib/persistence/workspace-rescan.ts"
import type { Hono } from "hono"
import {
  scanRequestSchema,
  saveRequestSchema,
  installRequestSchema,
  type WorkspaceApply,
  type InstallRequest,
  type WorkspacePreview,
  type WorkspaceImport,
} from "../../../lib/contracts/workspace-import.ts"
import {
  getProject,
  ProjectPersistenceError,
} from "../../../lib/persistence/projects.ts"
import {
  saveWorkspace,
  previousImport,
  ImportConflict,
} from "../../../lib/persistence/workspace-import.ts"
import { planWorkspace } from "../discovery/workspace-planner.ts"
import { digest } from "../discovery/manifest-reader.ts"
import {
  FilesystemError,
  inspectServiceDirectory,
  getDirectoryAvailability,
} from "../services/filesystem.ts"

const fail = (code: string) => ({
  ok: false as const,
  error: { code, message: "Workspace registration could not be completed." },
})
export function registerWorkspaceRoutes(
  app: Hono,
  terminals?: Pick<TerminalManager, "create">
) {
  const scans = new Map<
    string,
    { preview: WorkspacePreview; depth: number; expires: number }
  >()
  function expire() {
    for (const [id, scan] of scans)
      if (scan.expires <= Date.now()) scans.delete(id)
  }
  function reviewed(input: WorkspaceApply | InstallRequest) {
    expire()
    const scan = scans.get(input.scanId)
    if (
      !scan ||
      scan.preview.revision !== input.revision ||
      scan.preview.rescan?.projectId !== input.projectId ||
      scan.preview.status !== "complete"
    )
      throw new ImportConflict()
    return scan.preview
  }
  async function revalidate(preview: WorkspacePreview, signal: AbortSignal) {
    const project = await getProject(preview.rescan!.projectId)
    if (project?.rootPath !== preview.rootPath) throw new ImportConflict()
    const fresh = await planWorkspace({ rootPath: project.rootPath }, signal)
    expire()
    if (
      fresh.revision !== preview.revision ||
      fresh.status !== "complete" ||
      !scans.has(preview.scanId)
    )
      throw new ImportConflict()
    signal.throwIfAborted()
  }
  async function apply(input: WorkspaceApply, signal: AbortSignal) {
    const preview = reviewed(input)
    await revalidate(preview, signal)
    for (const app of preview.applications)
      for (const s of app.suggestions)
        if (input.suggestions.includes(s.id))
          await inspectServiceDirectory(
            preview.rootPath,
            s.configuration.workingDirectory
          )
    signal.throwIfAborted()
    return applyChanges(input, preview)
  }
  async function install(input: InstallRequest, signal: AbortSignal) {
    const preview = reviewed(input)
    const app = preview.applications.find((a) => a.id === input.applicationId)
    const c = app?.commands.find((c) => c.id === input.commandId)
    if (
      !terminals ||
      !app ||
      !c?.invocation ||
      c.category !== "suggested" ||
      c.purpose !== "install" ||
      c.cwd !== app.directory ||
      !/^(npm|pnpm|yarn|bun|python|uv|poetry|pipenv|composer|bundle|dotnet|flutter|dart|go|cargo)$/.test(
        c.invocation.executable
      )
    )
      throw new ImportConflict()
    const { executable, args } = c.invocation
    return terminals.create(
      { projectId: input.projectId, name: "Install dependencies" },
      signal,
      async (environment, launchSignal) => {
        const search = { ...environment }
        for (const [key, value] of Object.entries(search))
          if (key.toUpperCase() === "PATH")
            search[key] = (value ?? "")
              .split(path.delimiter)
              .filter((entry) => /^[a-z]:[\\/]/i.test(entry))
              .join(path.delimiter)
        const launcher = await resolveExecutable(
          executable,
          search,
          launchSignal
        )
        await revalidate(preview, launchSignal)
        const directory = await inspectServiceDirectory(
          preview.rootPath,
          path.join(preview.rootPath, app.directory)
        )
        if (!scans.delete(preview.scanId)) throw new ImportConflict()
        return {
          directory: directory.displayPath,
          executable: launcher.spawnPath,
          args: [...launcher.argumentPrefix, ...args],
        }
      }
    )
  }
  async function register(input: WorkspaceImport, signal: AbortSignal) {
    const hash = digest(JSON.stringify(input))
    const previous = await previousImport(input.requestId, hash)
    if (previous) return previous
    expire()
    const scan = scans.get(input.scanId)
    if (
      !scan ||
      scan.preview.rootPath !== input.project.rootPath ||
      scan.preview.revision !== input.revision
    )
      throw new ImportConflict()
    const current = await planWorkspace(
      { rootPath: scan.preview.rootPath, depth: scan.depth },
      signal
    )
    if (
      current.revision !== input.revision ||
      current.rootPath !== scan.preview.rootPath
    )
      throw new ImportConflict()
    const services = [
      ...input.manualServices,
      ...input.applications.flatMap((a) =>
        a.services.map((s) => s.configuration)
      ),
    ]
    for (const service of services) {
      signal.throwIfAborted()
      const directory = await inspectServiceDirectory(
        current.rootPath,
        service.workingDirectory
      )
      service.workingDirectory = directory.displayPath
    }
    signal.throwIfAborted()
    if (scan.expires <= Date.now()) throw new ImportConflict()
    return saveWorkspace(input, scan.preview, hash)
  }
  for (const route of [
    "/workspace-scans",
    "/workspace-imports",
    "/workspace-installs",
  ]) {
    app.post(route, async (context) => {
      const req = context.req
      if (
        new URL(req.url).search ||
        req.header("content-type")?.split(";", 1)[0] !== "application/json"
      )
        return context.json(fail("INVALID_REQUEST"), 400)
      const body = await req.json().catch(() => null)
      const signal = AbortSignal.any([
        req.raw.signal,
        AbortSignal.timeout(35000),
      ])
      try {
        if (route === "/workspace-scans") {
          const parsed = scanRequestSchema.safeParse(body)
          if (!parsed.success) return context.json(fail("INVALID_REQUEST"), 400)
          const input = parsed.data
          const request =
            "projectId" in input
              ? {
                  rootPath: (await getProject(input.projectId))?.rootPath,
                  depth: 6,
                }
              : input
          if (!request.rootPath) throw new ImportConflict()
          const preview = await planWorkspace(request, signal)
          if ("projectId" in input) {
            await reviewChanges(input.projectId, preview)
            if (
              Buffer.byteLength(JSON.stringify(preview)) >
              DISCOVERY_RESPONSE_BYTES - 128
            ) {
              preview.status = "partial"
              preview.rescan = {
                projectId: input.projectId,
                revision: preview.rescan!.revision,
                changes: ["Too many changes to review safely."],
                eligible: [],
              }
              preview.warnings = [
                { code: "RESPONSE_LIMIT", source: null },
                ...preview.warnings.slice(0, 31),
              ]
            }
          }
          expire()
          if (scans.size >= 16) scans.delete(scans.keys().next().value!)
          scans.set(preview.scanId, {
            preview,
            depth: request.depth,
            expires: Date.now() + 600000,
          })
          return context.json({ ok: true, data: preview })
        }
        if (route === "/workspace-installs") {
          const parsed = installRequestSchema.safeParse(body)
          if (!parsed.success) return context.json(fail("INVALID_REQUEST"), 400)
          return context.json(
            { ok: true, data: await install(parsed.data, signal) },
            201
          )
        }
        const parsed = saveRequestSchema.safeParse(body)
        if (!parsed.success) return context.json(fail("INVALID_REQUEST"), 400)
        const id =
          "projectId" in parsed.data
            ? await apply(parsed.data, signal)
            : await register(parsed.data, signal)
        const project = await getProject(id)
        if (!project) throw new ImportConflict()
        const { _count, ...fields } = project
        return context.json(
          {
            ok: true,
            data: {
              ...fields,
              serviceCount: _count.services,
              directoryAvailability: await getDirectoryAvailability(
                project.rootPath
              ),
            },
          },
          201
        )
      } catch (error) {
        if (error instanceof ImportConflict)
          return context.json(fail("STALE_WORKSPACE"), 409)
        if (error instanceof ProjectPersistenceError)
          return context.json(fail(error.code), 409)
        if (error instanceof FilesystemError)
          return context.json(fail(error.code), 400)
        return context.json(fail("WORKSPACE_UNAVAILABLE"), 503)
      }
    })
  }
}
