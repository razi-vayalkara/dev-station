import type { Hono } from "hono"
import { z } from "zod"
import { hasRequestBody } from "../../../lib/contracts/empty-request.ts"

import { projectIdSchema } from "../../../lib/contracts/projects.ts"
import { serviceEnvironmentSchema } from "../../../lib/contracts/service-environments.ts"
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
import type { ProcessManager } from "../process/manager.ts"
import { ProcessControlError } from "../process/errors.ts"

function errorBody(
  code: string,
  message: string,
  details?: Array<{ path: string; message: string }>
) {
  return {
    ok: false as const,
    error: { code, message, ...(details ? { details } : {}) },
  }
}

function issues(error: {
  issues: Array<{ path: PropertyKey[]; message: string }>
}) {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }))
}

async function readJson(request: Request): Promise<unknown> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0] !== "application/json"
  ) {
    throw new FilesystemError(
      "INVALID_SERVICE_DIRECTORY",
      "Content-Type must be application/json."
    )
  }
  try {
    return await request.json()
  } catch {
    throw new FilesystemError(
      "INVALID_SERVICE_DIRECTORY",
      "The request body must be valid JSON."
    )
  }
}

function statusFor(error: ServicePersistenceError | FilesystemError) {
  if (
    error.code === "PROJECT_NOT_FOUND" ||
    error.code === "SERVICE_NOT_FOUND" ||
    error.code === "DIRECTORY_NOT_FOUND"
  )
    return 404 as const
  if (
    error.code === "SERVICE_ALREADY_EXISTS" ||
    error.code === "PROJECT_ROOT_CHANGED"
  )
    return 409 as const
  if (error.code === "DIRECTORY_NOT_ACCESSIBLE") return 403 as const
  return 400 as const
}

function processStatus(error: ProcessControlError) {
  if (error.code === "PROJECT_NOT_FOUND" || error.code === "SERVICE_NOT_FOUND")
    return 404 as const
  if (
    [
      "SERVICE_ALREADY_RUNNING",
      "SERVICE_BUSY",
      "PORT_CONFLICT",
      "ACTIVE_SERVICE_CONFIGURATION_LOCKED",
      "PROCESS_TERMINATION_UNVERIFIED",
    ].includes(error.code)
  )
    return 409 as const
  if (
    error.code === "DAEMON_SHUTTING_DOWN" ||
    error.code === "PREPARATION_CAPACITY"
  )
    return 503 as const
  if (error.code === "START_ADMISSION_TIMEOUT") return 504 as const
  return 400 as const
}

async function responseService(
  service: Awaited<ReturnType<typeof getService>>
) {
  return {
    ...service,
    createdAt: service.createdAt.toISOString(),
    updatedAt: service.updatedAt.toISOString(),
    directoryAvailability: await getDirectoryAvailability(
      service.workingDirectory
    ),
  }
}

function identifiers(projectId: string, serviceId?: string) {
  const project = projectIdSchema.safeParse(projectId)
  const service =
    serviceId === undefined ? undefined : serviceIdSchema.safeParse(serviceId)
  if (!project.success || (service && !service.success)) return null
  return {
    projectId: project.data.toLowerCase(),
    serviceId: service?.data.toLowerCase(),
  }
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

export function registerServiceRoutes(
  app: Hono,
  processManager: ProcessManager,
  requestTimeoutMs: number
) {
  const startupAdmission = (request: Request) =>
    AbortSignal.any([
      request.signal,
      AbortSignal.timeout(Math.max(1, requestTimeoutMs - 100)),
    ])
  app.get("/projects/:projectId/services/runtime", async (context) => {
    const ids = identifiers(context.req.param("projectId"))
    if (!ids)
      return context.json(
        errorBody("INVALID_REQUEST", "Project identifier is invalid."),
        400
      )
    try {
      return context.json({
        ok: true as const,
        data: await processManager.getProjectRuntime(ids.projectId),
      })
    } catch (error) {
      if (error instanceof ProcessControlError)
        return context.json(
          errorBody(error.code, error.message),
          processStatus(error)
        )
      throw error
    }
  })

  app.get(
    "/projects/:projectId/services/:serviceId/runtime",
    async (context) => {
      const ids = identifiers(
        context.req.param("projectId"),
        context.req.param("serviceId")
      )
      if (!ids?.serviceId)
        return context.json(
          errorBody(
            "INVALID_REQUEST",
            "Project or service identifier is invalid."
          ),
          400
        )
      try {
        return context.json({
          ok: true as const,
          data: await processManager.getRuntime(ids.projectId, ids.serviceId),
        })
      } catch (error) {
        if (error instanceof ProcessControlError)
          return context.json(
            errorBody(error.code, error.message),
            processStatus(error)
          )
        throw error
      }
    }
  )

  for (const operation of ["start", "stop", "restart"] as const) {
    app.post(
      `/projects/:projectId/services/:serviceId/${operation}`,
      async (context) => {
        const ids = identifiers(
          context.req.param("projectId"),
          context.req.param("serviceId")
        )
        if (!ids?.serviceId)
          return context.json(
            errorBody(
              "INVALID_REQUEST",
              "Project or service identifier is invalid."
            ),
            400
          )
        let environment: "DEVELOPMENT" | "TESTING" = "DEVELOPMENT"
        if (
          operation === "start" &&
          (await hasRequestBody(context.req.raw.clone()))
        ) {
          const parsed = z
            .object({ environment: serviceEnvironmentSchema })
            .strict()
            .safeParse(await context.req.json().catch(() => null))
          if (!parsed.success)
            return context.json(
              errorBody(
                "VALIDATION_ERROR",
                "Execution environment is invalid."
              ),
              400
            )
          environment = parsed.data.environment
        } else if (
          operation !== "start" &&
          (await hasRequestBody(context.req.raw.clone()))
        )
          return context.json(
            errorBody(
              "INVALID_REQUEST",
              "This process operation does not accept a request body."
            ),
            400
          )
        try {
          return context.json({
            ok: true as const,
            data:
              operation === "start"
                ? await processManager.start(
                    ids.projectId,
                    ids.serviceId,
                    environment,
                    startupAdmission(context.req.raw)
                  )
                : operation === "restart"
                  ? await processManager.restart(
                      ids.projectId,
                      ids.serviceId,
                      startupAdmission(context.req.raw)
                    )
                  : await processManager.stop(ids.projectId, ids.serviceId),
          })
        } catch (error) {
          if (error instanceof ProcessControlError)
            return context.json(
              errorBody(error.code, error.message),
              processStatus(error)
            )
          throw error
        }
      }
    )
  }

  for (const operation of ["start", "stop"] as const) {
    app.post(`/projects/:projectId/${operation}`, async (context) => {
      const ids = identifiers(context.req.param("projectId"))
      if (!ids)
        return context.json(
          errorBody("INVALID_REQUEST", "Project identifier is invalid."),
          400
        )
      let environment: "DEVELOPMENT" | "TESTING" = "DEVELOPMENT"
      if (
        operation === "start" &&
        (await hasRequestBody(context.req.raw.clone()))
      ) {
        const parsed = z
          .object({ environment: serviceEnvironmentSchema })
          .strict()
          .safeParse(await context.req.json().catch(() => null))
        if (!parsed.success)
          return context.json(
            errorBody("VALIDATION_ERROR", "Execution environment is invalid."),
            400
          )
        environment = parsed.data.environment
      } else if (
        operation !== "start" &&
        (await hasRequestBody(context.req.raw.clone()))
      )
        return context.json(
          errorBody(
            "INVALID_REQUEST",
            "This process operation does not accept a request body."
          ),
          400
        )
      try {
        return context.json({
          ok: true as const,
          data: await processManager.operateProject(
            ids.projectId,
            operation,
            environment,
            operation === "start"
              ? startupAdmission(context.req.raw)
              : undefined
          ),
        })
      } catch (error) {
        if (error instanceof ProcessControlError)
          return context.json(
            errorBody(error.code, error.message),
            processStatus(error)
          )
        throw error
      }
    })
  }

  app.get("/projects/:projectId/services", async (context) => {
    const ids = identifiers(context.req.param("projectId"))
    if (!ids)
      return context.json(
        errorBody("INVALID_REQUEST", "Project identifier is invalid."),
        400
      )
    try {
      const services = await listServices(ids.projectId)
      return context.json({
        ok: true as const,
        data: { services: await Promise.all(services.map(responseService)) },
      })
    } catch (error) {
      if (error instanceof ServicePersistenceError)
        return context.json(
          errorBody(error.code, error.message),
          statusFor(error)
        )
      throw error
    }
  })

  app.post("/projects/:projectId/services", async (context) => {
    try {
      const ids = identifiers(context.req.param("projectId"))
      if (!ids)
        return context.json(
          errorBody("INVALID_REQUEST", "Project identifier is invalid."),
          400
        )
      const parsed = serviceCreateSchema.safeParse(
        await readJson(context.req.raw)
      )
      if (!parsed.success)
        return context.json(
          errorBody(
            "VALIDATION_ERROR",
            "Service input is invalid.",
            issues(parsed.error)
          ),
          400
        )
      const project = await getProject(ids.projectId)
      if (!project)
        throw new ServicePersistenceError(
          "PROJECT_NOT_FOUND",
          "Project not found."
        )
      const directory = await inspectServiceDirectory(
        project.rootPath,
        parsed.data.workingDirectory
      )
      const created = await createService(ids.projectId, {
        ...parsed.data,
        workingDirectory: directory.displayPath,
      })
      return context.json(
        { ok: true as const, data: await responseService(created) },
        201
      )
    } catch (error) {
      if (
        error instanceof ServicePersistenceError ||
        error instanceof FilesystemError
      )
        return context.json(
          errorBody(error.code, error.message),
          statusFor(error)
        )
      throw error
    }
  })

  app.get("/projects/:projectId/services/:serviceId", async (context) => {
    const ids = identifiers(
      context.req.param("projectId"),
      context.req.param("serviceId")
    )
    if (!ids?.serviceId)
      return context.json(
        errorBody(
          "INVALID_REQUEST",
          "Project or service identifier is invalid."
        ),
        400
      )
    try {
      return context.json({
        ok: true as const,
        data: await responseService(
          await getService(ids.projectId, ids.serviceId)
        ),
      })
    } catch (error) {
      if (error instanceof ServicePersistenceError)
        return context.json(
          errorBody(error.code, error.message),
          statusFor(error)
        )
      throw error
    }
  })

  app.patch("/projects/:projectId/services/:serviceId", async (context) => {
    try {
      const ids = identifiers(
        context.req.param("projectId"),
        context.req.param("serviceId")
      )
      if (!ids?.serviceId)
        return context.json(
          errorBody(
            "INVALID_REQUEST",
            "Project or service identifier is invalid."
          ),
          400
        )
      const serviceId = ids.serviceId
      const parsed = serviceUpdateSchema.safeParse(
        await readJson(context.req.raw)
      )
      if (!parsed.success)
        return context.json(
          errorBody(
            "VALIDATION_ERROR",
            "Service update is invalid.",
            issues(parsed.error)
          ),
          400
        )
      const updated = await processManager.withConfigurationMutation(
        ids.projectId,
        serviceId,
        async () => {
          const existing = await getService(ids.projectId, serviceId)
          const { preCommands, ...input } = parsed.data
          if (input.workingDirectory !== undefined) {
            const project = await getProject(ids.projectId)
            if (!project)
              throw new ServicePersistenceError(
                "PROJECT_NOT_FOUND",
                "Project not found."
              )
            input.workingDirectory = (
              await inspectServiceDirectory(
                project.rootPath,
                input.workingDirectory
              )
            ).displayPath
          }
          const complete = serviceConfigurationSchema.safeParse({
            ...configurationFields(existing),
            ...input,
          })
          if (!complete.success)
            throw new ServicePersistenceError(
              "INVALID_PORT_CONFIGURATION",
              "Port configuration is invalid."
            )
          return updateService(ids.projectId, serviceId, {
            ...input,
            preCommands,
          })
        }
      )
      return context.json({
        ok: true as const,
        data: await responseService(updated),
      })
    } catch (error) {
      if (error instanceof ProcessControlError)
        return context.json(
          errorBody(error.code, error.message),
          processStatus(error)
        )
      if (
        error instanceof ServicePersistenceError ||
        error instanceof FilesystemError
      )
        return context.json(
          errorBody(error.code, error.message),
          statusFor(error)
        )
      throw error
    }
  })

  app.delete("/projects/:projectId/services/:serviceId", async (context) => {
    const ids = identifiers(
      context.req.param("projectId"),
      context.req.param("serviceId")
    )
    if (!ids?.serviceId)
      return context.json(
        errorBody(
          "INVALID_REQUEST",
          "Project or service identifier is invalid."
        ),
        400
      )
    const serviceId = ids.serviceId
    try {
      await processManager.withConfigurationMutation(
        ids.projectId,
        serviceId,
        async () => {
          await removeService(ids.projectId, serviceId)
          processManager.forgetServiceLogs(serviceId)
        }
      )
      return context.json({
        ok: true as const,
        data: { id: serviceId, removed: true as const },
      })
    } catch (error) {
      if (error instanceof ProcessControlError)
        return context.json(
          errorBody(error.code, error.message),
          processStatus(error)
        )
      if (error instanceof ServicePersistenceError)
        return context.json(
          errorBody(error.code, error.message),
          statusFor(error)
        )
      throw error
    }
  })

  app.all("/projects/:projectId/services", (context) =>
    context.json(
      errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405
    )
  )
  app.all("/projects/:projectId/services/:serviceId", (context) =>
    context.json(
      errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405
    )
  )
  app.all("/projects/:projectId/services/runtime", (context) =>
    context.json(
      errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405
    )
  )
  app.all("/projects/:projectId/services/:serviceId/runtime", (context) =>
    context.json(
      errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405
    )
  )
  app.all("/projects/:projectId/services/:serviceId/:operation", (context) =>
    context.json(
      errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405
    )
  )
}
