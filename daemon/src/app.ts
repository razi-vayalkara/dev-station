import { randomUUID } from "node:crypto"
import { Hono } from "hono"
import { bodyLimit } from "hono/body-limit"
import { HTTPException } from "hono/http-exception"
import { secureHeaders } from "hono/secure-headers"
import { timeout } from "hono/timeout"

import type { DaemonConfig } from "./config/environment.ts"
import { DAEMON_VERSION } from "./config/environment.ts"
import { readBuildIdentity } from "../../lib/build-identity.ts"
import { securityMiddleware } from "./middleware/security.ts"
import { registerProjectRoutes } from "./routes/projects.ts"
import { registerProfiles } from "./routes/run-profiles.ts"
import { registerSourceControl } from "./routes/source-control.ts"
import { registerWorkspaceRoutes } from "./routes/workspace-import.ts"
import { FolderPicker } from "./services/folder-picker.ts"
import {
  FOLDER_PICKER_ROUTE,
  folderPickerRequestSchema,
} from "../../lib/contracts/folder-picker.ts"
import { registerServiceRoutes } from "./routes/services.ts"
import { registerServiceEnvironmentRoutes } from "./routes/service-environments.ts"
import { registerDiscoveryRoutes } from "./routes/discovery.ts"
import { DISCOVERED_RUN_STARTUP_MS } from "../../lib/contracts/discovery.ts"
import { DiscoveryService } from "./discovery/discovery.service.ts"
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
  folderPicker?: FolderPicker
  discovery?: DiscoveryService
  instanceId?: string
  nodeVersion?: () => string
  architecture?: () => string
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
  const processManager =
    dependencies.processManager ??
    new ProcessManager({ protectedPorts: new Set([config.port]) })
  const portManager =
    dependencies.portManager ??
    new PortManager(processManager, {
      protectedPorts: new Set([config.port, config.webPort ?? 7700]),
    })
  const terminalManager = dependencies.terminalManager ?? new TerminalManager()
  const folderPicker = dependencies.folderPicker ?? new FolderPicker()
  const instanceId = dependencies.instanceId ?? randomUUID()
  const nodeVersion = dependencies.nodeVersion ?? (() => process.version)
  const architecture = dependencies.architecture ?? (() => process.arch)

  app.use("*", secureHeaders())
  app.use("*", async (context, next) => {
    await next()
    context.header("Cache-Control", "no-store")
  })
  const requestTimeout = timeout(
    config.requestTimeoutMs,
    new HTTPException(504, { message: "The request exceeded its deadline." })
  )
  const launchTimeoutMs = config.requestTimeoutMs + DISCOVERED_RUN_STARTUP_MS
  const launchTimeout = timeout(
    launchTimeoutMs,
    new HTTPException(504, { message: "The launch exceeded its deadline." })
  )
  const profileTimeout = timeout(120000, new HTTPException(504, { message: "Profile request timed out." }))
  const workspaceTimeout = timeout(40000, new HTTPException(504, { message: "Workspace request timed out." }))
  app.use("*", (context, next) => {
    const { method, path } = context.req
    if (method === "POST" && path === "/run-profiles") return profileTimeout(context, next)
    if(method==="POST" && ["/source-control","/workspace-scans","/workspace-imports","/workspace-installs"].includes(path))return workspaceTimeout(context,next)
    if (
      (method === "GET" &&
        /^\/projects\/[^/]+\/services\/[^/]+\/logs(?:\/stream)?$/.test(path)) ||
      (method === "POST" && path === FOLDER_PICKER_ROUTE)
    )
      return next()
    if (
      method === "POST" &&
      /^\/projects\/[^/]+\/services\/[^/]+\/discovery\/run$/.test(path)
    )
      return launchTimeout(context, next)
    return requestTimeout(context, next)
  })
  app.use("*", securityMiddleware(config))
  app.use(
    "*",
    bodyLimit({
      maxSize: 80 * 1024,
      onError: (context) =>
        context.json(
          errorBody("PAYLOAD_TOO_LARGE", "The request body is too large."),
          413
        ),
    })
  )
  app.get("/health/live", (context) =>
    context.json({
      ok: true,
      data: { status: "live", version: DAEMON_VERSION },
    })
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

  app.get("/system/diagnostics", (context) =>
    context.json({
      ok: true,
      data: {
        instanceId,
        nodeVersion: nodeVersion(),
        architecture: architecture(),
        activeManagedServices: processManager.activeCount(),
        activeTerminalSessions: terminalManager.activeCount(),
        build: readBuildIdentity(),
      },
    })
  )

  registerLogRoutes(app, processManager, config.requestTimeoutMs)
  registerTerminalRoutes(app, terminalManager)
  registerDiscoveryRoutes(
    app,
    dependencies.discovery ?? new DiscoveryService(config.requestTimeoutMs),
    terminalManager,
    launchTimeoutMs
  )
  registerServiceRoutes(app, processManager, config.requestTimeoutMs)
  registerServiceEnvironmentRoutes(app)
  registerPortRoutes(app, portManager, config.requestTimeoutMs)
  registerProjectRoutes(app, terminalManager)
  registerWorkspaceRoutes(app, terminalManager)
  registerSourceControl(app, processManager)
  registerProfiles(app, processManager)
  app.post(FOLDER_PICKER_ROUTE, async (context) => {
    if (
      context.req.header("content-type")?.split(";", 1)[0] !==
        "application/json" ||
      new URL(context.req.url).search
    ) {
      return context.json(
        errorBody("INVALID_REQUEST", "Folder picker input is invalid."),
        400
      )
    }
    const input = folderPickerRequestSchema.safeParse(
      await context.req.json().catch(() => null)
    )
    if (!input.success)
      return context.json(
        errorBody("INVALID_REQUEST", "Folder picker input is invalid."),
        400
      )
    return context.json({
      ok: true,
      data: await folderPicker.select(input.data, context.req.raw.signal),
    })
  })
  app.all(FOLDER_PICKER_ROUTE, (context) =>
    context.json(
      errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405,
      { Allow: "POST" }
    )
  )

  for (const route of [
    "/health/live",
    "/health/ready",
    "/system/info",
    "/system/diagnostics",
  ]) {
    app.all(route, (context) =>
      context.json(
        errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
        405,
        {
          Allow: "GET",
        }
      )
    )
  }

  app.notFound((context) =>
    context.json(
      errorBody("NOT_FOUND", "The requested daemon route does not exist."),
      404
    )
  )

  app.onError((error, context) => {
    if (error instanceof HTTPException && error.status === 504) {
      return context.json(
        errorBody("REQUEST_TIMEOUT", "The request exceeded its deadline."),
        504
      )
    }
    return context.json(
      errorBody("INTERNAL_ERROR", "The daemon could not complete the request."),
      500
    )
  })

  return app
}
