import type { Hono } from "hono"
import {
  workspaceImportSchema,
  workspaceScanSchema,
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
export function registerWorkspaceRoutes(app: Hono) {
  const scans = new Map<
    string,
    { preview: WorkspacePreview; depth: number; expires: number }
  >()
  function expire() {
    for (const [id, scan] of scans)
      if (scan.expires <= Date.now()) scans.delete(id)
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
  for (const route of ["/workspace-scans", "/workspace-imports"]) {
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
          const parsed = workspaceScanSchema.safeParse(body)
          if (!parsed.success) return context.json(fail("INVALID_REQUEST"), 400)
          const preview = await planWorkspace(parsed.data, signal)
          expire()
          if (scans.size >= 16) scans.delete(scans.keys().next().value!)
          scans.set(preview.scanId, {
            preview,
            depth: parsed.data.depth,
            expires: Date.now() + 600000,
          })
          return context.json({ ok: true, data: preview })
        }
        const parsed = workspaceImportSchema.safeParse(body)
        if (!parsed.success) return context.json(fail("INVALID_REQUEST"), 400)
        const id = await register(parsed.data, signal)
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
