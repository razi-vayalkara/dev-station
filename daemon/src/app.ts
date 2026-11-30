import { Hono } from "hono"
import { bodyLimit } from "hono/body-limit"
import { HTTPException } from "hono/http-exception"
import { secureHeaders } from "hono/secure-headers"
import { timeout } from "hono/timeout"

import type { DaemonConfig } from "./config/environment.ts"
import { DAEMON_VERSION } from "./config/environment.ts"
import { securityMiddleware } from "./middleware/security.ts"
import { registerProjectRoutes } from "./routes/projects.ts"
import { registerServiceRoutes } from "./routes/services.ts"
import { ProcessManager } from "./process/manager.ts"
import { PortManager } from "./ports/manager.ts"
import { registerPortRoutes } from "./routes/ports.ts"
import { registerLogRoutes } from "./routes/logs.ts"
import { registerTerminalRoutes } from "./routes/terminals.ts"
import { TerminalManager } from "./terminals/manager.ts"
import {
  createDatabaseReadinessCheck,
  type ReadinessResult,
} from "./services/readiness.ts"

export interface DaemonAppDependencies {
  checkReadiness?: () => Promise<ReadinessResult>
  uptime?: () => number
  platform?: () => NodeJS.Platform
  processManager?: ProcessManager
  portManager?: PortManager
  terminalManager?: TerminalManager
}

function errorBody(code: string, message: string) {
  return { ok: false as const, error: { code, message } }
}

export function createDaemonApp(
  config: DaemonConfig,
  dependencies: DaemonAppDependencies = {}
) {
  const app = new Hono()
  const checkReadiness =
    dependencies.checkReadiness ??
    createDatabaseReadinessCheck(undefined, config.databaseTimeoutMs)
  const uptime = dependencies.uptime ?? (() => process.uptime())
  const platform = dependencies.platform ?? (() => process.platform)
  const processManager = dependencies.processManager ?? new ProcessManager({ protectedPorts: new Set([config.port]) })
  const portManager = dependencies.portManager ?? new PortManager(processManager, { protectedPorts: new Set([config.port, config.webPort ?? 7700]) })
  const terminalManager = dependencies.terminalManager ?? new TerminalManager()

  app.use("*", secureHeaders())
  app.use("*", async (context, next) => {
    await next()
    context.header("Cache-Control", "no-store")
  })
  const requestTimeout = timeout(
    config.requestTimeoutMs,
    new HTTPException(504, { message: "The request exceeded its deadline." })
  )
  app.use("*", (context, next) => context.req.method === "GET" &&
    /^\/projects\/[^/]+\/services\/[^/]+\/logs(?:\/stream)?$/.test(context.req.path)
    ? next()
    : requestTimeout(context, next))
  app.use("*", securityMiddleware(config))
  app.use(
    "*",
    bodyLimit({
      maxSize: 16 * 1024,
      onError: (context) =>
        context.json(errorBody("PAYLOAD_TOO_LARGE", "The request body is too large."), 413),
    })
  )
  app.get("/health/live", (context) =>
    context.json({ ok: true, data: { status: "live", version: DAEMON_VERSION } })
  )

  app.get("/health/ready", async (context) => {
    const readiness = await checkReadiness()
    if (!readiness.ready) {
      return context.json(
        errorBody(
          "DATABASE_UNAVAILABLE",
          readiness.reason === "timeout"
            ? "Database readiness check timed out."
            : "Database is unavailable."
        ),
        503
      )
    }

    return context.json({
      ok: true,
      data: {
        status: "ready",
        database: { status: "available", latencyMs: readiness.latencyMs },
      },
    })
  })

  app.get("/system/info", (context) =>
    context.json({
      ok: true,
      data: {
        version: DAEMON_VERSION,
        platform: platform(),
        uptimeSeconds: Math.max(0, Math.round(uptime() * 10) / 10),
      },
    })
  )

  registerLogRoutes(app, processManager, config.requestTimeoutMs)
  registerTerminalRoutes(app, terminalManager)
  registerServiceRoutes(app, processManager)
  registerPortRoutes(app, portManager, config.requestTimeoutMs)
  registerProjectRoutes(app, terminalManager)

  for (const route of ["/health/live", "/health/ready", "/system/info"]) {
    app.all(route, (context) =>
      context.json(errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."), 405, {
        Allow: "GET",
      })
    )
  }

  app.notFound((context) =>
    context.json(errorBody("NOT_FOUND", "The requested daemon route does not exist."), 404)
  )

  app.onError((error, context) => {
    if (error instanceof HTTPException && error.status === 504) {
      return context.json(errorBody("REQUEST_TIMEOUT", "The request exceeded its deadline."), 504)
    }
    return context.json(errorBody("INTERNAL_ERROR", "The daemon could not complete the request."), 500)
  })

  return app
}
