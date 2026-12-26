import type { Hono } from "hono"
import {
  sourceErrors,
  sourceRequestSchema,
  sourceResponseSchema,
  type Repository,
  type SourceState,
} from "../../../lib/contracts/source-control.ts"
import { getApplicationDatabase } from "../../../lib/persistence/application-database.ts"
import {
  scanWorkspace,
  type WorkspaceInventory,
} from "../discovery/workspace-scanner.ts"
import type { ProcessManager } from "../process/manager.ts"
import { ProcessControlError } from "../process/errors.ts"
import { inspectRegisteredProjectRoot } from "../services/filesystem.ts"
import {
  gitExecutable,
  GitFailure,
  owner,
  readRepository,
  switchBranch,
  checkRunning,
} from "../services/source-control.ts"

export function registerSourceControl(
  app: Hono,
  manager: Pick<ProcessManager, "withBranchSwitch">,
  resolveGit = gitExecutable
) {
  const cache = new Map<
    string,
    { inventory: WorkspaceInventory; expires: number }
  >()
  let active = 0
  app.post("/source-control", async (context) => {
    const req = context.req
    const body =
      req.header("content-type")?.split(";")[0] === "application/json" &&
      !new URL(req.url).search
        ? await req.json().catch(() => null)
        : null
    const parsed = sourceRequestSchema.safeParse(body)
    if (!parsed.success)
      return context.json(
        {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "Invalid repository request.",
          },
        },
        400
      )
    if (active >= 2)
      return context.json(
        {
          ok: false,
          error: { code: "GIT_BUSY", message: sourceErrors.GIT_BUSY },
        },
        409
      )
    active++
    const signal = AbortSignal.any([req.raw.signal, AbortSignal.timeout(35000)])
    try {
      const input = parsed.data
      const db = getApplicationDatabase()
      const where = { id: input.projectId }
      const project = await db.project.findUniqueOrThrow({
        where,
        select: {
          rootPath: true,
          services: {
            select: { id: true, name: true, workingDirectory: true },
          },
        },
      })
      const rootPath = await inspectRegisteredProjectRoot(project.rootPath)
      const exe = await resolveGit(signal)
      const data: SourceState = {
        available: !!exe,
        partial: false,
        repositories: [],
      }
      if (!exe) {
        if (input.action === "switch") throw new GitFailure("GIT_UNAVAILABLE")
        return context.json({ ok: true, data })
      }
      const previous = cache.get(rootPath)
      let inventory: WorkspaceInventory
      if (
        input.action === "status" &&
        !input.refresh &&
        previous &&
        previous.expires > Date.now()
      )
        inventory = previous.inventory
      else {
        inventory = await scanWorkspace({ rootPath, depth: 16 }, signal)
        if (cache.size >= 16) cache.delete(cache.keys().next().value!)
        cache.set(rootPath, { inventory, expires: Date.now() + 60000 })
      }
      data.partial = inventory.status === "partial"
      const roots = inventory.repositories.map((r) => ({ root: r.rootPath }))
      const verified = new Map<string, Repository>()
      const queue = [...roots]
      async function worker(executable: string) {
        while (queue.length) {
          signal.throwIfAborted()
          const { root } = queue.shift()!
          try {
            verified.set(root, await readRepository(executable, root, signal))
          } catch {
            signal.throwIfAborted()
            data.partial = true
          }
        }
      }
      await Promise.all([worker(exe), worker(exe)])
      for (const { root } of roots) {
        const repo = verified.get(root)
        if (!repo) continue
        repo.applications = inventory.candidates
          .filter((c) => c.repository === root && !c.documentation)
          .map((c) => c.directory)
        repo.services = project.services
          .filter((s) => owner(roots, s.workingDirectory)?.root === root)
          .map(({ id, name }) => ({ id, name }))
        data.repositories.push(repo)
      }
      if (input.action === "switch") {
        if (data.partial) throw new GitFailure("GIT_PARTIAL")
        const repo = data.repositories.find((r) => r.id === input.repository)
        if (!repo || repo.revision !== input.revision)
          throw new GitFailure("GIT_STALE")
        const switched = await manager.withBranchSwitch(async (ids) => {
          const running = await db.service.findMany({
            where: { id: { in: ids } },
            select: { workingDirectory: true },
          })
          if (running.length !== ids.length) throw new GitFailure("GIT_ACTIVE")
          await checkRunning(
            repo.root,
            running.map((s) => s.workingDirectory)
          )
          const current = await db.project.findUnique({
            where,
            select: { rootPath: true },
          })
          if (current?.rootPath !== rootPath) throw new GitFailure("GIT_STALE")
          await inspectRegisteredProjectRoot(rootPath)
          return switchBranch(exe, repo.root, input, signal)
        })
        Object.assign(repo, switched, {
          applications: repo.applications,
          services: repo.services,
        })
        cache.clear()
      }
      while (Buffer.byteLength(JSON.stringify(data)) > 250000) {
        data.partial = true
        data.repositories.pop()
      }
      return context.json(sourceResponseSchema.parse({ ok: true, data }))
    } catch (error) {
      const code =
        error instanceof GitFailure
          ? error.code
          : error instanceof ProcessControlError
            ? "GIT_ACTIVE"
            : "GIT_FAILED"
      return context.json(
        { ok: false, error: { code, message: sourceErrors[code] } },
        409
      )
    } finally {
      active--
    }
  })
}
