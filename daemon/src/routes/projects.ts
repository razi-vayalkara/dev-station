import type { Hono } from "hono"
import { projectActionSchema } from "../../../lib/contracts/project-actions.ts"

import {
  directoryListingQuerySchema,
  directoryValidationSchema,
  projectCreateSchema,
  projectIdSchema,
  projectUpdateSchema,
} from "../../../lib/contracts/projects.ts"
import {
  createProject,
  getProject,
  listProjects,
  ProjectPersistenceError,
  removeProject,
  updateProject,
  type ProjectRecord,
} from "../../../lib/persistence/projects.ts"
import {
  FilesystemError,
  getDirectoryAvailability,
  inspectDirectory,
  listDirectories,
  listFilesystemRoots,
} from "../services/filesystem.ts"
import { TerminalManagerError, type TerminalManager } from "../terminals/manager.ts"
import { listEditors, openProjectRoot, ProjectActionError } from "../services/project-actions.ts"

function errorBody(code: string, message: string, details?: Array<{ path: string; message: string }>) {
  return { ok: false as const, error: { code, message, ...(details ? { details } : {}) } }
}

function issues(error: { issues: Array<{ path: PropertyKey[]; message: string }> }) {
  return error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }))
}

function summary(project: ProjectRecord) {
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    rootPath: project.rootPath,
    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
    serviceCount: project._count.services,
  }
}

function statusFor(error: FilesystemError | ProjectPersistenceError) {
  if (error.code === "PROJECT_NOT_FOUND" || error.code === "DIRECTORY_NOT_FOUND") return 404 as const
  if (error.code === "PROJECT_ALREADY_EXISTS" || error.code === "PROJECT_HAS_SERVICES") return 409 as const
  if (error.code === "DIRECTORY_NOT_ACCESSIBLE") return 403 as const
  return 400 as const
}

async function readJson(request: Request): Promise<unknown> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]
  if (contentType !== "application/json") throw new FilesystemError("INVALID_PROJECT_DIRECTORY", "Content-Type must be application/json.")
  try {
    return await request.json()
  } catch {
    throw new FilesystemError("INVALID_PROJECT_DIRECTORY", "The request body must be valid JSON.")
  }
}

export function registerProjectRoutes(app: Hono, terminalManager?: TerminalManager) {
  app.get("/projects", async (context) => {
    const projects = await listProjects()
    return context.json({ ok: true as const, data: { projects: projects.map(summary) } })
  })

  app.post("/projects", async (context) => {
    try {
      const parsed = projectCreateSchema.safeParse(await readJson(context.req.raw))
      if (!parsed.success) return context.json(errorBody("INVALID_REQUEST", "Project input is invalid.", issues(parsed.error)), 400)
      const directory = await inspectDirectory(parsed.data.rootPath)
      const created = await createProject({ ...parsed.data, rootPath: directory.displayPath })
      const stored = await getProject(created.id)
      return context.json({ ok: true as const, data: { ...summary(stored!), directoryAvailability: "available" as const } }, 201)
    } catch (error) {
      if (error instanceof FilesystemError || error instanceof ProjectPersistenceError) {
        return context.json(errorBody(error.code, error.message), statusFor(error))
      }
      throw error
    }
  })

  app.get("/projects/:id", async (context) => {
    const id = projectIdSchema.safeParse(context.req.param("id"))
    if (!id.success) return context.json(errorBody("INVALID_REQUEST", "Project identifier is invalid."), 400)
    const project = await getProject(id.data)
    if (!project) return context.json(errorBody("PROJECT_NOT_FOUND", "Project not found."), 404)
    const directoryAvailability = await getDirectoryAvailability(project.rootPath)
    return context.json({ ok: true as const, data: { ...summary(project), directoryAvailability } })
  })

  app.get("/project-editors", async (context) => {
    if (new URL(context.req.url).search) return context.json(errorBody("INVALID_REQUEST", "Query parameters are not supported."), 400)
    try {
      return context.json({ ok: true as const, data: await listEditors() })
    } catch (error) {
      if (error instanceof ProjectActionError) return context.json(errorBody(error.code, error.message), 400)
      throw error
    }
  })

  app.post("/projects/:id/open", async (context) => {
    const id = projectIdSchema.safeParse(context.req.param("id"))
    const input = projectActionSchema.safeParse(
      context.req.header("content-type")?.split(";", 1)[0] === "application/json"
        ? await context.req.json().catch(() => null)
        : null
    )
    if (!id.success || !input.success || new URL(context.req.url).search) {
      return context.json(errorBody("INVALID_REQUEST", "Project quick action input is invalid."), 400)
    }
    const project = await getProject(id.data)
    if (!project) return context.json(errorBody("PROJECT_NOT_FOUND", "Project not found."), 404)
    try {
      await openProjectRoot(project.rootPath, input.data)
      return context.json({ ok: true as const, data: { opened: true as const } })
    } catch (error) {
      if (error instanceof FilesystemError) return context.json(errorBody(error.code, error.message), statusFor(error))
      if (error instanceof ProjectActionError) {
        const status = error.code === "EDITOR_NOT_FOUND" ? 404 : error.code === "DESKTOP_LAUNCH_FAILED" ? 500 : 400
        return context.json(errorBody(error.code, error.message), status)
      }
      throw error
    }
  })

  app.patch("/projects/:id", async (context) => {
    try {
      const id = projectIdSchema.safeParse(context.req.param("id"))
      if (!id.success) return context.json(errorBody("INVALID_REQUEST", "Project identifier is invalid."), 400)
      const parsed = projectUpdateSchema.safeParse(await readJson(context.req.raw))
      if (!parsed.success) return context.json(errorBody("INVALID_REQUEST", "Project update is invalid.", issues(parsed.error)), 400)
      const input = { ...parsed.data }
      if (input.rootPath) input.rootPath = (await inspectDirectory(input.rootPath)).displayPath
      const project = await updateProject(id.data, input)
      return context.json({ ok: true as const, data: { ...summary(project), directoryAvailability: await getDirectoryAvailability(project.rootPath) } })
    } catch (error) {
      if (error instanceof FilesystemError || error instanceof ProjectPersistenceError) {
        return context.json(errorBody(error.code, error.message), statusFor(error))
      }
      throw error
    }
  })

  app.delete("/projects/:id", async (context) => {
    const id = projectIdSchema.safeParse(context.req.param("id"))
    if (!id.success) return context.json(errorBody("INVALID_REQUEST", "Project identifier is invalid."), 400)
    try {
      if (terminalManager) await terminalManager.withProjectRemoval(id.data, () => removeProject(id.data))
      else await removeProject(id.data)
      return context.json({ ok: true as const, data: { id: id.data, removed: true as const } })
    } catch (error) {
      if (error instanceof TerminalManagerError) return context.json(errorBody(error.code, error.message), 409)
      if (error instanceof ProjectPersistenceError) return context.json(errorBody(error.code, error.message), statusFor(error))
      throw error
    }
  })

  app.get("/filesystem/roots", async (context) =>
    context.json({ ok: true as const, data: { roots: await listFilesystemRoots() } })
  )
  app.get("/filesystem/directories", async (context) => {
    const parsed = directoryListingQuerySchema.safeParse({ path: context.req.query("path"), limit: context.req.query("limit") })
    if (!parsed.success) return context.json(errorBody("INVALID_REQUEST", "Directory query is invalid.", issues(parsed.error)), 400)
    try {
      return context.json({ ok: true as const, data: await listDirectories(parsed.data.path, parsed.data.limit) })
    } catch (error) {
      if (error instanceof FilesystemError) return context.json(errorBody(error.code, error.message), statusFor(error))
      throw error
    }
  })
  app.post("/filesystem/validate", async (context) => {
    try {
      const parsed = directoryValidationSchema.safeParse(await readJson(context.req.raw))
      if (!parsed.success) return context.json(errorBody("INVALID_REQUEST", "Directory path is invalid.", issues(parsed.error)), 400)
      return context.json({ ok: true as const, data: await inspectDirectory(parsed.data.path) })
    } catch (error) {
      if (error instanceof FilesystemError) return context.json(errorBody(error.code, error.message), statusFor(error))
      throw error
    }
  })

  for (const route of ["/projects", "/project-editors", "/projects/:id/open", "/filesystem/roots", "/filesystem/directories", "/filesystem/validate"]) {
    app.all(route, (context) => context.json(errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."), 405))
  }
  app.all("/projects/:id", (context) => context.json(errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."), 405))
}
