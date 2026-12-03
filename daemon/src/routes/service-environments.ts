import type { Hono } from "hono"
import { projectIdSchema } from "../../../lib/contracts/projects.ts"
import { serviceIdSchema } from "../../../lib/contracts/services.ts"
import {
  environmentProfileSaveSchema,
  serviceEnvironmentSchema,
} from "../../../lib/contracts/service-environments.ts"
import {
  getService,
  ServicePersistenceError,
} from "../../../lib/persistence/services.ts"
import {
  listServiceEnvironment,
  revealServiceEnvironmentValue,
  saveServiceEnvironment,
  setServiceEnvironmentLock,
  ServiceEnvironmentError,
} from "../../../lib/persistence/service-environments.ts"
import { EnvironmentKeyError } from "../../../lib/persistence/environment-crypto.ts"

const failure = (
  code: string,
  message: string,
  status: 400 | 404 | 409 | 500 | 503
) => ({ code, message, status })

export function registerServiceEnvironmentRoutes(app: Hono) {
  const base =
    "/projects/:projectId/services/:serviceId/environments/:environment"
  async function identify(context: {
    req: { param: (name: string) => string }
  }) {
    const projectId = projectIdSchema.safeParse(context.req.param("projectId"))
    const serviceId = serviceIdSchema.safeParse(context.req.param("serviceId"))
    const environment = serviceEnvironmentSchema.safeParse(
      context.req.param("environment")
    )
    if (!projectId.success || !serviceId.success || !environment.success)
      throw failure("INVALID_REQUEST", "Environment route is invalid.", 400)
    await getService(projectId.data, serviceId.data)
    return {
      projectId: projectId.data,
      serviceId: serviceId.data,
      environment: environment.data,
    }
  }
  function respondError(
    context: {
      json: (body: unknown, status: 400 | 404 | 409 | 500 | 503) => Response
    },
    error: unknown
  ) {
    if (error instanceof ServicePersistenceError)
      return context.json(
        { ok: false, error: { code: error.code, message: error.message } },
        404
      )
    if (error instanceof ServiceEnvironmentError)
      return context.json(
        { ok: false, error: { code: error.code, message: error.message } },
        error.code === "ENVIRONMENT_CONFLICT" || error.code === "LOCKED_ROW"
          ? 409
          : 400
      )
    if (error instanceof EnvironmentKeyError)
      return context.json(
        {
          ok: false,
          error: {
            code: "ENVIRONMENT_CRYPTO_UNAVAILABLE",
            message: "Environment encryption is unavailable.",
          },
        },
        503
      )
    if (
      error &&
      typeof error === "object" &&
      "status" in error &&
      "code" in error &&
      "message" in error
    ) {
      const known = error as ReturnType<typeof failure>
      return context.json(
        { ok: false, error: { code: known.code, message: known.message } },
        known.status
      )
    }
    return context.json(
      {
        ok: false,
        error: {
          code: "INTERNAL_ERROR",
          message: "The environment operation failed.",
        },
      },
      500
    )
  }
  app.get(base, async (context) => {
    try {
      const ids = await identify(context)
      return context.json({
        ok: true,
        data: await listServiceEnvironment(
          ids.projectId,
          ids.serviceId,
          ids.environment
        ),
      })
    } catch (error) {
      return respondError(context, error)
    }
  })
  app.put(base, async (context) => {
    try {
      const ids = await identify(context)
      if (
        context.req.header("content-type")?.split(";", 1)[0] !==
        "application/json"
      )
        throw failure("INVALID_REQUEST", "JSON input is required.", 400)
      const parsed = environmentProfileSaveSchema.safeParse(
        await context.req.json().catch(() => null)
      )
      if (!parsed.success)
        throw failure("VALIDATION_ERROR", "Environment input is invalid.", 400)
      return context.json({
        ok: true,
        data: await saveServiceEnvironment(
          ids.projectId,
          ids.serviceId,
          ids.environment,
          parsed.data
        ),
      })
    } catch (error) {
      return respondError(context, error)
    }
  })
  app.post(`${base}/:rowId/reveal`, async (context) => {
    try {
      const ids = await identify(context)
      const rowId = serviceIdSchema.safeParse(context.req.param("rowId"))
      if (!rowId.success)
        throw failure("INVALID_REQUEST", "Row identifier is invalid.", 400)
      return context.json({
        ok: true,
        data: await revealServiceEnvironmentValue(
          ids.projectId,
          ids.serviceId,
          ids.environment,
          rowId.data
        ),
      })
    } catch (error) {
      return respondError(context, error)
    }
  })
  app.post(`${base}/:rowId/lock`, async (context) => {
    try {
      const ids = await identify(context)
      const rowId = serviceIdSchema.safeParse(context.req.param("rowId"))
      const body = await context.req.json().catch(() => null)
      if (
        !rowId.success ||
        typeof body !== "object" ||
        body === null ||
        typeof body.locked !== "boolean" ||
        typeof body.revision !== "number" ||
        !Number.isSafeInteger(body.revision) ||
        body.revision < 0 ||
        Object.keys(body).length !== 2
      )
        throw failure("INVALID_REQUEST", "Lock input is invalid.", 400)
      return context.json({
        ok: true,
        data: await setServiceEnvironmentLock(
          ids.projectId,
          ids.serviceId,
          ids.environment,
          rowId.data,
          body.locked,
          body.revision
        ),
      })
    } catch (error) {
      return respondError(context, error)
    }
  })
  app.all(base, (context) =>
    context.json(
      {
        ok: false,
        error: {
          code: "METHOD_NOT_ALLOWED",
          message: "The HTTP method is not supported.",
        },
      },
      405
    )
  )
}
