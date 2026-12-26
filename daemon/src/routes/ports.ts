import type { Hono } from "hono"

import {
  developmentPortSchema,
  managedServiceBrowserUrl,
  openPortBrowserSchema,
  terminationConfirmationSchema,
} from "../../../lib/contracts/ports.ts"
import { PortManagementError, type PortManager } from "../ports/manager.ts"
import { ProcessControlError } from "../process/errors.ts"
import { launchOnDesktop } from "../services/desktop-launch.ts"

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

function status(error: PortManagementError) {
  if (
    [
      "CONFIRMATION_INVALID",
      "CONFIRMATION_EXPIRED",
      "CONFIRMATION_USED",
      "LISTENER_CHANGED",
      "PROCESS_CHANGED",
      "TERMINATION_BUSY",
    ].includes(error.code)
  )
    return 409 as const
  if (error.code === "TERMINATION_DENIED") return 403 as const
  if (
    [
      "PORT_INSPECTION_FAILED",
      "TERMINATION_TIMEOUT",
      "TERMINATION_UNVERIFIED",
    ].includes(error.code)
  )
    return 503 as const
  return 400 as const
}

function portValue(value: string): number | null {
  if (!/^[1-9]\d{0,4}$/.test(value)) return null
  const port = Number(value)
  return port <= 65_535 ? port : null
}

export function registerPortRoutes(
  app: Hono,
  ports: PortManager,
  requestTimeoutMs: number
) {
  for (const path of [
    "/ports",
    "/ports/development",
    "/ports/development/:port",
    "/ports/open-browser",
    "/ports/inspect/:port",
    "/ports/terminate",
  ]) {
    app.use(path, async (context, next) => {
      if (new URL(context.req.url).search)
        return context.json(
          errorBody("INVALID_REQUEST", "Query parameters are not supported."),
          400
        )
      await next()
    })
  }
  app.get("/ports", async (context) => {
    try {
      return context.json({ ok: true as const, data: await ports.inventory() })
    } catch (error) {
      if (error instanceof PortManagementError)
        return context.json(errorBody(error.code, error.message), status(error))
      throw error
    }
  })

  for (const path of [
    "/ports/development",
    "/ports/development/:port",
  ] as const) {
    app.get(path, async (context) => {
      const value = context.req.param("port")
      const port = value === undefined ? undefined : portValue(value)
      if (port === null)
        return context.json(
          errorBody(
            "INVALID_PORT",
            "Port must be an integer from 1 through 65535."
          ),
          400
        )
      try {
        return context.json({
          ok: true as const,
          data: await ports.developmentInventory(port),
        })
      } catch (error) {
        if (error instanceof PortManagementError)
          return context.json(
            errorBody(error.code, error.message),
            status(error)
          )
        throw error
      }
    })
    app.all(path, (context) =>
      context.json(
        errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
        405,
        { Allow: "GET" }
      )
    )
  }

  app.post("/ports/open-browser", async (context) => {
    if (
      context.req.header("content-type")?.split(";", 1)[0] !==
      "application/json"
    )
      return context.json(
        errorBody("INVALID_REQUEST", "Content-Type must be application/json."),
        400
      )
    const input = openPortBrowserSchema.safeParse(
      await context.req.json().catch(() => null)
    )
    if (!input.success)
      return context.json(
        errorBody(
          "INVALID_REQUEST",
          "A valid listener identifier is required."
        ),
        400
      )
    const signal = AbortSignal.any([
      context.req.raw.signal,
      AbortSignal.timeout(Math.max(requestTimeoutMs, 12_000)),
    ])
    try {
      const { listeners } = await ports.developmentInventory()
      const listener = developmentPortSchema.safeParse(
        listeners.find((item) => item.id === input.data.listenerId)
      )
      const url = listener.success
        ? managedServiceBrowserUrl(listener.data)
        : null
      if (!url)
        return context.json(
          errorBody(
            "LISTENER_CHANGED",
            "The service web address is no longer available."
          ),
          409
        )
      signal.throwIfAborted()
      await launchOnDesktop(url)
      return context.json({
        ok: true as const,
        data: { opened: true as const },
      })
    } catch (error) {
      if (error instanceof PortManagementError)
        return context.json(errorBody(error.code, error.message), status(error))
      return context.json(
        errorBody(
          "DESKTOP_LAUNCH_FAILED",
          "Windows could not open the service in the default browser."
        ),
        503
      )
    }
  })
  app.all("/ports/open-browser", (context) =>
    context.json(
      errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405,
      { Allow: "POST" }
    )
  )

  app.get("/ports/inspect/:port", async (context) => {
    const port = portValue(context.req.param("port"))
    if (port === null)
      return context.json(
        errorBody(
          "INVALID_PORT",
          "Port must be an integer from 1 through 65535."
        ),
        400
      )
    try {
      return context.json({
        ok: true as const,
        data: await ports.inspect(port),
      })
    } catch (error) {
      if (error instanceof PortManagementError)
        return context.json(errorBody(error.code, error.message), status(error))
      throw error
    }
  })

  app.post("/ports/terminate", async (context) => {
    if (
      context.req.header("content-type")?.split(";", 1)[0] !==
      "application/json"
    ) {
      return context.json(
        errorBody("INVALID_REQUEST", "Content-Type must be application/json."),
        400
      )
    }
    let input: unknown
    try {
      input = await context.req.json()
    } catch {
      return context.json(
        errorBody("INVALID_REQUEST", "The request body must be valid JSON."),
        400
      )
    }
    const parsed = terminationConfirmationSchema.safeParse(input)
    if (!parsed.success)
      return context.json(
        errorBody(
          "VALIDATION_ERROR",
          "The termination confirmation is invalid."
        ),
        400
      )
    const signal = AbortSignal.any([
      context.req.raw.signal,
      AbortSignal.timeout(requestTimeoutMs),
    ])
    try {
      return context.json({
        ok: true as const,
        data: await ports.terminate(parsed.data.confirmationId, signal),
      })
    } catch (error) {
      if (error instanceof PortManagementError)
        return context.json(errorBody(error.code, error.message), status(error))
      if (error instanceof ProcessControlError) {
        const code =
          error.code === "PROCESS_OWNERSHIP_CHANGED"
            ? "PROCESS_CHANGED"
            : "TERMINATION_UNVERIFIED"
        return context.json(
          errorBody(
            code,
            "The managed stop could not be verified. Inspect again."
          ),
          409
        )
      }
      throw error
    }
  })

  app.all("/ports", (context) =>
    context.json(
      errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405,
      { Allow: "GET" }
    )
  )
  app.all("/ports/terminate", (context) =>
    context.json(
      errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405,
      { Allow: "POST" }
    )
  )
  app.all("/ports/inspect/:port", (context) =>
    context.json(
      errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405,
      { Allow: "GET" }
    )
  )
}
