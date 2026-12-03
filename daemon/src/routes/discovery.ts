import type { Hono } from "hono"
import { projectIdSchema } from "../../../lib/contracts/projects.ts"
import { serviceIdSchema } from "../../../lib/contracts/services.ts"
import { ServicePersistenceError } from "../../../lib/persistence/services.ts"
import {
  DiscoveryError,
  DiscoveryService,
} from "../discovery/discovery.service.ts"
import { FilesystemError } from "../services/filesystem.ts"

const route = "/projects/:projectId/services/:serviceId/discovery"
const failure = (code: string, message: string) => ({
  ok: false as const,
  error: { code, message },
})

export function registerDiscoveryRoutes(
  app: Hono,
  discovery: DiscoveryService
) {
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
    try {
      const data = await discovery.discover(
        project.data.toLowerCase(),
        service.data.toLowerCase(),
        req.raw.signal
      )
      return context.json({ ok: true, data })
    } catch (error) {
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
  })
  app.all(route, (context) =>
    context.json(
      failure("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405,
      { Allow: "GET" }
    )
  )
}
