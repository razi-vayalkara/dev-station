import type { Hono } from "hono"
import type { HttpBindings } from "@hono/node-server"
import { streamSSE } from "hono/streaming"

import {
  logCursorSchema,
  logExecutionIdSchema,
  logQueryParameters,
} from "../../../lib/contracts/logs.ts"
import { projectIdSchema } from "../../../lib/contracts/projects.ts"
import { serviceIdSchema } from "../../../lib/contracts/services.ts"
import { LogManagerError } from "../logs/manager.ts"
import type { ProcessManager } from "../process/manager.ts"
import { ProcessControlError } from "../process/errors.ts"
import { LogAdmissionError } from "../../../lib/log-admission.ts"

function errorBody(code: string, message: string) {
  return { ok: false as const, error: { code, message } }
}

function identifiers(projectId: string, serviceId: string) {
  const project = projectIdSchema.safeParse(projectId)
  const service = serviceIdSchema.safeParse(serviceId)
  return project.success && service.success
    ? {
        projectId: project.data.toLowerCase(),
        serviceId: service.data.toLowerCase(),
      }
    : null
}

function status(error: ProcessControlError): 400 | 404 {
  return error.code === "PROJECT_NOT_FOUND" ||
    error.code === "SERVICE_NOT_FOUND"
    ? 404
    : 400
}

const admissionStatus = {
  LOG_ESTABLISHMENT_LIMIT: 429,
  LOG_ESTABLISHMENT_TIMEOUT: 504,
  LOG_REQUEST_CANCELLED: 408,
  LOG_SHUTTING_DOWN: 503,
  SERVICE_NOT_FOUND: 404,
  SERVICE_BUSY: 503,
} as const

export function registerLogRoutes(
  app: Hono,
  processManager: ProcessManager,
  timeoutMs: number
) {
  app.get("/projects/:projectId/services/:serviceId/logs", async (context) => {
    const ids = identifiers(
      context.req.param("projectId"),
      context.req.param("serviceId")
    )
    if (!ids)
      return context.json(
        errorBody(
          "INVALID_REQUEST",
          "Project or service identifier is invalid."
        ),
        400
      )
    const parameters = logQueryParameters(new URL(context.req.url), false)
    if (
      !parameters ||
      (parameters.execution !== undefined &&
        !logExecutionIdSchema.safeParse(parameters.execution).success)
    )
      return context.json(
        errorBody("INVALID_REQUEST", "The log request scope is invalid."),
        400
      )
    try {
      const data = await processManager.withLogAccess(
        ids.projectId,
        ids.serviceId,
        context.req.raw.signal,
        timeoutMs,
        (executionId) => {
          const snapshot = processManager.logs.snapshot(
            ids.projectId,
            ids.serviceId,
            parameters.execution
          )
          return {
            ...snapshot,
            historyUnavailable:
              !!(parameters.execution ?? executionId) && !snapshot.execution,
          }
        }
      )
      return context.json({ ok: true as const, data })
    } catch (error) {
      if (error instanceof ProcessControlError)
        return context.json(errorBody(error.code, error.message), status(error))
      if (error instanceof LogAdmissionError)
        return context.json(
          errorBody(error.code, "Log history could not be established."),
          admissionStatus[error.code]
        )
      throw error
    }
  })

  app.get(
    "/projects/:projectId/services/:serviceId/logs/stream",
    async (context) => {
      const ids = identifiers(
        context.req.param("projectId"),
        context.req.param("serviceId")
      )
      if (!ids)
        return context.json(
          errorBody(
            "INVALID_REQUEST",
            "Project or service identifier is invalid."
          ),
          400
        )
      const parameters = logQueryParameters(new URL(context.req.url), true)
      if (
        !parameters ||
        (parameters.execution !== undefined &&
          !logExecutionIdSchema.safeParse(parameters.execution).success)
      )
        return context.json(
          errorBody("INVALID_REQUEST", "The log request scope is invalid."),
          400
        )
      const { cursor, execution } = parameters
      if (cursor !== undefined && !logCursorSchema.safeParse(cursor).success)
        return context.json(
          errorBody("INVALID_CURSOR", "The log replay cursor is invalid."),
          400
        )
      try {
        const signal = context.req.raw.signal
        const subscription = await processManager.withLogAccess(
          ids.projectId,
          ids.serviceId,
          signal,
          timeoutMs,
          (executionId) => {
            const registered = processManager.logs.subscribe(
              ids.projectId,
              ids.serviceId,
              cursor,
              !!(execution ?? executionId),
              execution
            )
            const abort = () => registered.close()
            signal.addEventListener("abort", abort, { once: true })
            registered.onClosed(() =>
              signal.removeEventListener("abort", abort)
            )
            if (signal.aborted) {
              registered.close()
              throw new LogAdmissionError("LOG_REQUEST_CANCELLED")
            }
            return registered
          }
        )
        if (signal.aborted || !subscription.isActive()) {
          subscription.close()
          return context.json(
            errorBody(
              "LOG_REQUEST_CANCELLED",
              "The log stream was closed before establishment."
            ),
            408
          )
        }
        context.header("Cache-Control", "no-store, no-transform")
        context.header("X-Accel-Buffering", "no")
        return streamSSE(
          context,
          async (stream) => {
            const heartbeat = setInterval(() => {
              subscription.push({
                type: "heartbeat",
                capturedAt: new Date().toISOString(),
              })
            }, 15_000)
            heartbeat.unref()
            stream.onAbort(() => subscription.close())
            subscription.onClosed(() => {
              clearInterval(heartbeat)
              stream.abort()
              const outgoing = (context.env as HttpBindings | undefined)
                ?.outgoing
              // The Node adapter stops pulling while its socket is backpressured.
              // Cancelling the Web stream alone cannot wake that drain wait.
              if (outgoing?.writableNeedDrain) outgoing.destroy()
            })
            if (signal.aborted) subscription.close()
            try {
              for await (const event of subscription) {
                if (stream.aborted) break
                const deadline = setTimeout(() => subscription.close(), 30_000)
                deadline.unref()
                try {
                  await stream.writeSSE({
                    event: event.type,
                    data: JSON.stringify(event),
                    ...(event.type === "record"
                      ? { id: processManager.logs.cursor(event.record) }
                      : {}),
                  })
                } finally {
                  clearTimeout(deadline)
                }
              }
            } finally {
              clearInterval(heartbeat)
              subscription.close()
            }
          },
          () => {
            subscription.close()
          }
        )
      } catch (error) {
        if (error instanceof ProcessControlError)
          return context.json(
            errorBody(error.code, error.message),
            status(error)
          )
        if (error instanceof LogAdmissionError)
          return context.json(
            errorBody(error.code, "The log stream could not be established."),
            admissionStatus[error.code]
          )
        if (error instanceof LogManagerError) {
          return context.json(
            errorBody(error.code, error.message),
            error.code === "SUBSCRIBER_LIMIT" ? 429 : 400
          )
        }
        throw error
      }
    }
  )

  app.all("/projects/:projectId/services/:serviceId/logs", (context) =>
    context.json(
      errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405,
      { Allow: "GET" }
    )
  )
  app.all("/projects/:projectId/services/:serviceId/logs/stream", (context) =>
    context.json(
      errorBody("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
      405,
      { Allow: "GET" }
    )
  )
}
