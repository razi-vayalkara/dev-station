import type { Hono } from "hono"

import { projectIdSchema } from "../../../lib/contracts/projects.ts"
import {
  serviceConfigurationSchema,
  serviceCreateSchema,
  serviceIdSchema,
  serviceUpdateSchema,
} from "../../../lib/contracts/services.ts"
import {
  createService,
  getService,
  listServices,
  removeService,
  ServicePersistenceError,
  updateService,
} from "../../../lib/persistence/services.ts"
import { getProject } from "../../../lib/persistence/projects.ts"
import {
  FilesystemError,
  getDirectoryAvailability,
  inspectServiceDirectory,
} from "../services/filesystem.ts"

function errorBody(code: string, message: string, details?: Array<{ path: string; message: string }>) {
  return { ok: false as const, error: { code, message, ...(details ? { details } : {}) } }
}

function issues(error: { issues: Array<{ path: PropertyKey[]; message: string }> }) {
  return error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }))
}

async function readJson(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
    throw new FilesystemError("INVALID_SERVICE_DIRECTORY", "Content-Type must be application/json.")
  }
  try {
    return await request.json()
  } catch {
    throw new FilesystemError("INVALID_SERVICE_DIRECTORY", "The request body must be valid JSON.")
  }
}

function statusFor(error: ServicePersistenceError | FilesystemError) {
  if (error.code === "PROJECT_NOT_FOUND" || error.code === "SERVICE_NOT_FOUND" || error.code === "DIRECTORY_NOT_FOUND") return 404 as const
  if (error.code === "SERVICE_ALREADY_EXISTS") return 409 as const
  if (error.code === "DIRECTORY_NOT_ACCESSIBLE") return 403 as const
  return 400 as const
}

async function responseService(service: Awaited<ReturnType<typeof getService>>) {
  return {
    ...service,
    createdAt: service.createdAt.toISOString(),
    updatedAt: service.updatedAt.toISOString(),
    directoryAvailability: await getDirectoryAvailability(service.workingDirectory),
  }
}

function identifiers(projectId: string, serviceId?: string) {
  const project = projectIdSchema.safeParse(projectId)
  const service = serviceId === undefined ? undefined : serviceIdSchema.safeParse(serviceId)
  if (!project.success || (service && !service.success)) return null
  return { projectId: project.data, serviceId: service?.data }
}

function configurationFields(service: Awaited<ReturnType<typeof getService>>) {
  return {
    name: service.name,
    category: service.category,
    workingDirectory: service.workingDirectory,
    executable: service.executable,
    arguments: service.arguments,
    configuredPort: service.configuredPort,
    portStrategy: service.portStrategy,
    portEnvironmentVariable: service.portEnvironmentVariable,
    portArguments: service.portArguments,
  }
}

export function registerServiceRoutes(app: Hono) {
  app.get("/projects/:projectId/services", async (context) => {
    const ids = identifiers(context.req.param("projectId"))
    if (!ids) return context.json(errorBody("INVALID_REQUEST", "Project identifier is invalid."), 400)
    try {
      const services = await listServices(ids.projectId)
      return context.json({ ok: true as const, data: { services: await Promise.all(services.map(responseService)) } })
    } catch (error) {
      if (error instanceof ServicePersistenceError) return context.json(errorBody(error.code, error.message), statusFor(error))
      throw error
    }
  })

  app.post("/projects/:projectId/services", async (context) => {
    try {
      const ids = identifiers(context.req.param("projectId"))
      if (!ids) return context.json(errorBody("INVALID_REQUEST", "Project identifier is invalid."), 400)
      const parsed = serviceCreateSchema.safeParse(await readJson(context.req.raw))
      if (!parsed.success) return context.json(errorBody("VALIDATION_ERROR", "Service input is invalid.", issues(parsed.error)), 400)
      const project = await getProject(ids.projectId)
      if (!project) throw new ServicePersistenceError("PROJECT_NOT_FOUND", "Project not found.")
      const directory = await inspectServiceDirectory(project.rootPath, parsed.data.workingDirectory)
      const created = await createService(ids.projectId, { ...parsed.data, workingDirectory: directory.displayPath })
      return context.json({ ok: true as const, data: await responseService(created) }, 201)
    } catch (error) {
      if (error instanceof ServicePersistenceError || error instanceof FilesystemError) return context.json(errorBody(error.code, error.message), statusFor(error))
      throw error
    }
  })

  app.get("/projects/:projectId/services/:serviceId", async (context) => {
    const ids = identifiers(context.req.param("projectId"), context.req.param("serviceId"))
    if (!ids?.serviceId) return context.json(errorBody("INVALID_REQUEST", "Project or service identifier is invalid."), 400)
    try {
      return context.json({ ok: true as const, data: await responseService(await getService(ids.projectId, ids.serviceId)) })
    } catch (error) {
      if (error instanceof ServicePersistenceError) return context.json(errorBody(error.code, error.message), statusFor(error))
      throw error
    }
  })

  app.patch("/projects/:projectId/services/:serviceId", async (context) => {
    try {
      const ids = identifiers(context.req.param("projectId"), context.req.param("serviceId"))
      if (!ids?.serviceId) return context.json(errorBody("INVALID_REQUEST", "Project or service identifier is invalid."), 400)
      const parsed = serviceUpdateSchema.safeParse(await readJson(context.req.raw))
      if (!parsed.success) return context.json(errorBody("VALIDATION_ERROR", "Service update is invalid.", issues(parsed.error)), 400)
      const existing = await getService(ids.projectId, ids.serviceId)
      const input = { ...parsed.data }
      if (input.workingDirectory !== undefined) {
        const project = await getProject(ids.projectId)
        if (!project) throw new ServicePersistenceError("PROJECT_NOT_FOUND", "Project not found.")
        input.workingDirectory = (await inspectServiceDirectory(project.rootPath, input.workingDirectory)).displayPath
      }
      const complete = serviceConfigurationSchema.safeParse({ ...configurationFields(existing), ...input })
      if (!complete.success) return context.json(errorBody("INVALID_PORT_CONFIGURATION", "Port configuration is invalid.", issues(complete.error)), 400)
      const updated = await updateService(ids.projectId, ids.serviceId, input)
      return context.json({ ok: true as const, data: await responseService(updated) })
    } catch (error) {
      if (error instanceof ServicePersistenceError || error instanceof FilesystemError) return context.json(errorBody(error.code, error.message), statusFor(error))
      throw error
    }
  })

  app.delete("/projects/:projectId/services/:serviceId", async (context) => {
    const ids = identifiers(context.req.param("projectId"), context.req.param("serviceId"))
    if (!ids?.serviceId) return context.json(errorBody("INVALID_REQUEST", "Project or service identifier is invalid."), 400)
    try {
      await removeService(ids.projectId, ids.serviceId)
      return context.json({ ok: true as const, data: { id: ids.serviceId, removed: true as const } })
    } catch (error) {
      if (error instanceof ServicePersistenceError) return context.json(errorBody(error.code, error.message), statusFor(error))
      throw error
    }
  })

  app.all("/projects/:projectId/services", (context) => context.json(errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."), 405))
  app.all("/projects/:projectId/services/:serviceId", (context) => context.json(errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."), 405))
}
