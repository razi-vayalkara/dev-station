import {
  validateDaemonEnvironment,
  type Environment,
} from "../../daemon/src/config/environment.ts"
import { errorEnvelopeSchema } from "../contracts/api.ts"
import {
  logCursorSchema,
  logExecutionIdSchema,
  logQueryParameters,
  logSnapshotResponseSchema,
} from "../contracts/logs.ts"
import { projectIdSchema } from "../contracts/projects.ts"
import { serviceIdSchema } from "../contracts/services.ts"
import { LogAdmission, LogAdmissionError } from "../log-admission.ts"
import type { DaemonFetch } from "./client.ts"

const admission = new LogAdmission(64, 8)

export interface LogGatewayOperation {
  projectId: string
  serviceId: string
  stream: boolean
}

function failure(
  code: string,
  message: string,
  status: number,
  headers?: HeadersInit
) {
  return Response.json(
    { ok: false, error: { code, message } },
    { status, headers: { "Cache-Control": "no-store", ...headers } }
  )
}

function validateBrowserRequest(
  request: Request,
  stream: boolean
): { cursor?: string; execution?: string } | Response {
  const url = new URL(request.url)
  const host = request.headers.get("host")
  if (!host || !/^(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(host))
    return failure("INVALID_HOST", "The request Host is not allowed.", 400)
  const origin = request.headers.get("origin")
  if (origin && origin !== `${url.protocol}//${host}`)
    return failure(
      "ORIGIN_NOT_ALLOWED",
      "The request origin is not allowed.",
      403
    )
  const parameters = logQueryParameters(url, stream)
  if (
    !parameters ||
    (parameters.execution !== undefined &&
      !logExecutionIdSchema.safeParse(parameters.execution).success)
  )
    return failure("INVALID_REQUEST", "The log request scope is invalid.", 400)
  const { cursor } = parameters
  if (cursor !== undefined && !logCursorSchema.safeParse(cursor).success)
    return failure("INVALID_CURSOR", "The log replay cursor is invalid.", 400)
  return parameters
}

function upstreamFailure(code: string, status: number) {
  const messages: Record<string, string> = {
    PROJECT_NOT_FOUND: "Project not found.",
    SERVICE_NOT_FOUND: "Service not found.",
    INVALID_CURSOR: "The log replay cursor is invalid.",
    LOG_ESTABLISHMENT_LIMIT:
      "Too many pending log requests. Try again shortly.",
    LOG_ESTABLISHMENT_TIMEOUT: "The daemon log request timed out.",
    LOG_SHUTTING_DOWN: "The daemon is shutting down.",
    SERVICE_BUSY: "A lifecycle operation is in progress. Try again shortly.",
    SUBSCRIBER_LIMIT: "Too many log viewers are connected. Try again shortly.",
  }
  return failure(
    code,
    messages[code] ?? "The daemon rejected the log request.",
    status
  )
}

export async function handleLogGateway(
  request: Request,
  operation: LogGatewayOperation,
  environment: Environment = process.env,
  fetchImplementation: DaemonFetch = fetch
): Promise<Response> {
  if (request.method !== "GET")
    return failure(
      "METHOD_NOT_ALLOWED",
      "The HTTP method is not supported.",
      405,
      { Allow: "GET" }
    )
  const validated = validateBrowserRequest(request, operation.stream)
  if (validated instanceof Response) return validated
  const project = projectIdSchema.safeParse(operation.projectId)
  const service = serviceIdSchema.safeParse(operation.serviceId)
  if (!project.success || !service.success)
    return failure(
      "INVALID_REQUEST",
      "Project or service identifier is invalid.",
      400
    )

  let config
  try {
    config = validateDaemonEnvironment(environment)
  } catch {
    return failure(
      "DAEMON_NOT_CONFIGURED",
      "Daemon connection is not configured.",
      503
    )
  }

  if (!request.headers.get("host")?.endsWith(`:${config.webPort}`)) {
    return failure(
      "INVALID_HOST",
      "The log gateway requires the configured Local Station web address.",
      400
    )
  }

  const path = `/projects/${encodeURIComponent(project.data)}/services/${encodeURIComponent(service.data)}/logs${operation.stream ? "/stream" : ""}`
  const upstreamUrl = new URL(path, config.url)
  if (validated.cursor) upstreamUrl.searchParams.set("cursor", validated.cursor)
  if (validated.execution)
    upstreamUrl.searchParams.set("execution", validated.execution)
  try {
    return await admission.run(
      service.data.toLowerCase(),
      request.signal,
      config.requestTimeoutMs,
      async (establishing) => {
        const signal = AbortSignal.any([request.signal, establishing])
        const upstream = await fetchImplementation(upstreamUrl, {
          method: "GET",
          headers: {
            Accept: operation.stream ? "text/event-stream" : "application/json",
            Authorization: `Bearer ${config.authToken}`,
            Host: config.expectedHost,
          },
          cache: "no-store",
          redirect: "error",
          signal,
        })
        if (signal.aborted) {
          await upstream.body?.cancel().catch(() => undefined)
          signal.throwIfAborted()
        }

        if (!upstream.ok) {
          let code = "DAEMON_REJECTED"
          try {
            const parsed = errorEnvelopeSchema.safeParse(
              await readJson(upstream, 16 * 1024, signal)
            )
            if (parsed.success) code = parsed.data.error.code
          } catch {
            /* Sanitized below. */
          }
          signal.throwIfAborted()
          return upstreamFailure(
            code,
            upstream.status >= 400 && upstream.status <= 599
              ? upstream.status
              : 502
          )
        }

        if (!operation.stream) {
          let value: unknown
          try {
            value = await readJson(upstream, 16 * 1024 * 1024, signal)
          } catch {
            signal.throwIfAborted()
            return failure(
              "INVALID_UPSTREAM_RESPONSE",
              "The daemon returned an invalid response.",
              502
            )
          }
          const parsed = logSnapshotResponseSchema.safeParse(value)
          return parsed.success &&
            parsed.data.data.projectId === project.data.toLowerCase() &&
            parsed.data.data.serviceId === service.data.toLowerCase() &&
            (!validated.execution ||
              !parsed.data.data.execution ||
              parsed.data.data.execution.executionId === validated.execution)
            ? Response.json(parsed.data, {
                headers: { "Cache-Control": "no-store" },
              })
            : failure(
                "INVALID_UPSTREAM_RESPONSE",
                "The daemon returned an invalid response.",
                502
              )
        }

        if (
          upstream.headers
            .get("content-type")
            ?.split(";")[0]
            .trim()
            .toLowerCase() !== "text/event-stream" ||
          !upstream.body
        ) {
          await upstream.body?.cancel().catch(() => undefined)
          return failure(
            "INVALID_UPSTREAM_RESPONSE",
            "The daemon returned an invalid stream.",
            502
          )
        }
        return forwardStream(upstream.body)
      }
    )
  } catch (error) {
    if (error instanceof LogAdmissionError) {
      if (error.code === "LOG_ESTABLISHMENT_LIMIT")
        return upstreamFailure(error.code, 429)
      if (error.code === "LOG_ESTABLISHMENT_TIMEOUT")
        return upstreamFailure(error.code, 504)
      if (error.code === "LOG_REQUEST_CANCELLED")
        return failure(error.code, "The log request was cancelled.", 408)
    }
    return failure(
      "DAEMON_UNAVAILABLE",
      "The daemon log service is unavailable.",
      503
    )
  }
}

async function readJson(
  response: Response,
  limit: number,
  signal: AbortSignal
): Promise<unknown> {
  if (!response.body) throw new Error("Missing response body.")
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const abort = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener("abort", abort, { once: true })
  let size = 0
  let json = ""
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) return JSON.parse(json + decoder.decode())
      size += value.byteLength
      if (size > limit) throw new Error("Log response exceeds its size limit.")
      json += decoder.decode(value, { stream: true })
    }
  } finally {
    signal.removeEventListener("abort", abort)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function forwardStream(upstream: ReadableStream<Uint8Array>) {
  const reader = upstream.getReader()
  let cancelled = false
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const result = await reader.read()
          if (cancelled) return
          if (!result.done) {
            controller.enqueue(result.value)
            return
          }
        } catch {
          /* EOF tells the viewer to resume from its accepted cursor. */
        }
        if (!cancelled) {
          reader.releaseLock()
          controller.close()
        }
      },
      async cancel() {
        cancelled = true
        try {
          await reader.cancel()
        } catch {
          /* Transport is already closed. */
        } finally {
          reader.releaseLock()
        }
      },
    },
    { highWaterMark: 0 }
  )
  return new Response(body, {
    status: 200,
    headers: {
      "Cache-Control": "no-store, no-transform",
      "Content-Type": "text/event-stream; charset=UTF-8",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    },
  })
}
