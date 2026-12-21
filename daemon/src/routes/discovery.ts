import type { Context, Hono } from "hono"
import {
  directoryDiscoveryInputSchema,
  discoveredRunInputSchema,
} from "../../../lib/contracts/discovery.ts"
import { projectIdSchema } from "../../../lib/contracts/projects.ts"
import { serviceIdSchema } from "../../../lib/contracts/services.ts"
import { ServicePersistenceError } from "../../../lib/persistence/services.ts"
import {
  DiscoveryError,
  DiscoveryService,
} from "../discovery/discovery.service.ts"
import { FilesystemError } from "../services/filesystem.ts"
import { DiscoveredRun } from "../discovery/discovered-run.ts"
import {
  TerminalManagerError,
  type TerminalManager,
} from "../terminals/manager.ts"

const route = "/projects/:projectId/services/:serviceId/discovery"
const directoryRoute = "/projects/:projectId/services/discovery"
const failure = (code: string, message: string) => ({
  ok: false as const,
  error: { code, message },
})

export function registerDiscoveryRoutes(
  app: Hono,
  discovery: DiscoveryService,
  terminals: TerminalManager,
  launchTimeoutMs: number
) {
  const launches = new DiscoveredRun(discovery, terminals)
  async function respond<T>(context: Context, discover: () => Promise<T>) {
    try {
      return context.json({ ok: true, data: await discover() })
    } catch (error) {
      if (error instanceof TerminalManagerError) {
        const status =
          error.status === 409 || error.status === 429 ? error.status : 503
        return context.json(failure(error.code, error.message), status)
      }
      if (
        error instanceof DOMException &&
        (error.name === "AbortError" || error.name === "TimeoutError")
      ) {
        return context.json(
          failure(
            "LAUNCH_INTERRUPTED",
            "Launch was interrupted. Check the terminal list before trying again."
          ),
          503
        )
      }
      if (error instanceof DiscoveryError) {
        return context.json(
          failure(error.code, error.message),
          error.code === "SCAN_TIMEOUT" ? 504 : 503
        )
      }
      if (error instanceof ServicePersistenceError) {
        return context.json(failure(error.code, error.message), 404)
      }
      if (error instanceof FilesystemError) {
        return context.json(
          failure(error.code, error.message),
          error.code === "DIRECTORY_NOT_FOUND"
            ? 404
            : error.code === "DIRECTORY_NOT_ACCESSIBLE"
              ? 403
              : error.code === "PROJECT_ROOT_CHANGED"
                ? 409
                : 400
        )
      }
      throw error
    }
  }

  app.post(`${route}/run`, async (context) => {
    const { req } = context
    const signal = AbortSignal.any([
      req.raw.signal,
      AbortSignal.timeout(launchTimeoutMs - 100),
    ])
    const project = projectIdSchema.safeParse(req.param("projectId"))
    const service = serviceIdSchema.safeParse(req.param("serviceId"))
    const input = discoveredRunInputSchema.safeParse(
      req.header("content-type")?.split(";", 1)[0] === "application/json"
        ? await req.json().catch(() => null)
        : null
    )
    if (
      !project.success ||
      !service.success ||
      !input.success ||
      new URL(req.url).search
    )
      return context.json(
        failure(
          "INVALID_REQUEST",
          "A reviewed command and confirmation ID are required."
        ),
        400
      )
    return respond(context, () =>
      launches.run(
        project.data.toLowerCase(),
        service.data.toLowerCase(),
        input.data,
        signal
      )
    )
  })
  app.all(`${route}/run`, (context) =>
    context.json(
      failure("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405,
      { Allow: "POST" }
    )
  )

  app.post(directoryRoute, async (context) => {
    const { req } = context
    const project = projectIdSchema.safeParse(req.param("projectId"))
    const input = directoryDiscoveryInputSchema.safeParse(
      req.header("content-type")?.split(";", 1)[0] === "application/json"
        ? await req.json().catch(() => null)
        : null
    )
    if (!project.success || !input.success || new URL(req.url).search)
      return context.json(
        failure(
          "INVALID_REQUEST",
          "A project and an absolute working directory are required."
        ),
        400
      )
    return respond(context, () =>
      discovery.discoverDirectory(
        project.data.toLowerCase(),
        input.data.workingDirectory,
        req.raw.signal
      )
    )
  })
  app.all(directoryRoute, (context) =>
    context.json(
      failure("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405,
      { Allow: "POST" }
    )
  )

  app.get(route, async (context) => {
    const { req } = context
    const project = projectIdSchema.safeParse(req.param("projectId"))
    const service = serviceIdSchema.safeParse(req.param("serviceId"))
    if (
      !project.success ||
      !service.success ||
      new URL(req.url).search ||
      req.raw.body
    ) {
      return context.json(
        failure(
          "INVALID_REQUEST",
          "Discovery accepts project and service identifiers."
        ),
        400
      )
    }
    return respond(context, () =>
      discovery.discover(
        project.data.toLowerCase(),
        service.data.toLowerCase(),
        req.raw.signal
      )
    )
  })
  app.all(route, (context) =>
    context.json(
      failure("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405,
      { Allow: "GET" }
    )
  )
}
