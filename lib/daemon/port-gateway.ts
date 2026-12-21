import type { z } from "zod"

import {
  developmentPortResponseSchema,
  openPortBrowserResponseSchema,
  openPortBrowserSchema,
  portInspectionResponseSchema,
  portInventoryResponseSchema,
  portNumberSchema,
  portTerminationResponseSchema,
  terminationConfirmationSchema,
} from "../contracts/ports.ts"
import {
  validateDaemonEnvironment,
  type Environment,
} from "../../daemon/src/config/environment.ts"
import { DaemonClient, DaemonClientError, type DaemonFetch } from "./client.ts"
import { parseBoundedJson } from "./request-body.ts"

export type PortGatewayOperation =
  | { kind: "inventory" }
  | { kind: "development"; port?: string }
  | { kind: "inspection"; port: string }
  | { kind: "open-browser" }
  | { kind: "termination" }

function failure(code: string, message: string, status: number) {
  return Response.json(
    { ok: false, error: { code, message } },
    { status, headers: { "Cache-Control": "no-store" } }
  )
}

function validateRequest(
  request: Request,
  mutation: boolean
): Response | undefined {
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
  if (url.search)
    return failure(
      "INVALID_REQUEST",
      "Query parameters are not supported.",
      400
    )
  if (mutation && request.headers.get("x-devstation-csrf") !== "1")
    return failure(
      "CSRF_REJECTED",
      "The mutation request could not be verified.",
      403
    )
}

export async function handlePortGateway(
  request: Request,
  operation: PortGatewayOperation,
  environment: Environment = process.env,
  fetchImplementation: DaemonFetch = fetch
): Promise<Response> {
  const mutation =
    operation.kind === "termination" || operation.kind === "open-browser"
  if (request.method !== (mutation ? "POST" : "GET"))
    return failure(
      "METHOD_NOT_ALLOWED",
      "The HTTP method is not supported.",
      405
    )
  const invalid = validateRequest(request, mutation)
  if (invalid) return invalid
  let port: number | undefined
  if (
    (operation.kind === "inspection" || operation.kind === "development") &&
    operation.port !== undefined
  ) {
    if (!/^[1-9]\d{0,4}$/.test(operation.port))
      return failure(
        "INVALID_PORT",
        "Port must be an integer from 1 through 65535.",
        400
      )
    const parsed = portNumberSchema.safeParse(Number(operation.port))
    if (!parsed.success)
      return failure(
        "INVALID_PORT",
        "Port must be an integer from 1 through 65535.",
        400
      )
    port = parsed.data
  }
  let mutationId: string | undefined
  if (mutation) {
    if (
      request.headers.get("content-type")?.split(";", 1)[0] !==
      "application/json"
    )
      return failure(
        "INVALID_REQUEST",
        "Content-Type must be application/json.",
        400
      )
    const parsed =
      operation.kind === "open-browser"
        ? await parseBoundedJson(request, openPortBrowserSchema)
        : await parseBoundedJson(request, terminationConfirmationSchema)
    if (!parsed) {
      return failure(
        "INVALID_REQUEST",
        "The request body must be valid JSON.",
        400
      )
    }
    if (!parsed.success)
      return failure(
        "VALIDATION_ERROR",
        operation.kind === "open-browser"
          ? "A valid listener identifier is required."
          : "The termination confirmation is invalid.",
        400
      )
    mutationId =
      "listenerId" in parsed.data
        ? parsed.data.listenerId
        : parsed.data.confirmationId
  }
  let client: DaemonClient
  try {
    const config = validateDaemonEnvironment(environment)
    const host = request.headers.get("host")!
    if (!host.endsWith(`:${config.webPort}`))
      return failure(
        "INVALID_HOST",
        "The port gateway requires the configured Local Station web address.",
        400
      )
    client = new DaemonClient(config, fetchImplementation)
  } catch {
    return failure(
      "DAEMON_NOT_CONFIGURED",
      "Daemon connection is not configured.",
      503
    )
  }
  try {
    let result: unknown
    let schema: z.ZodType
    if (operation.kind === "inventory") {
      result = await client.getPortInventory(request.signal)
      schema = portInventoryResponseSchema
    } else if (operation.kind === "development") {
      result = await client.getDevelopmentPorts(port, request.signal)
      schema = developmentPortResponseSchema
    } else if (operation.kind === "inspection") {
      result = await client.inspectPort(port!, request.signal)
      schema = portInspectionResponseSchema
    } else if (operation.kind === "open-browser") {
      result = await client.openPortBrowser(mutationId!, request.signal)
      schema = openPortBrowserResponseSchema
    } else {
      result = await client.terminatePort(mutationId!, request.signal)
      schema = portTerminationResponseSchema
    }
    const parsed = schema.safeParse(result)
    if (!parsed.success)
      return failure(
        "INVALID_UPSTREAM_RESPONSE",
        "The daemon returned an invalid response.",
        502
      )
    return Response.json(parsed.data, {
      headers: { "Cache-Control": "no-store" },
    })
  } catch (error) {
    if (!(error instanceof DaemonClientError))
      return failure(
        "INTERNAL_ERROR",
        "The gateway could not complete the request.",
        500
      )
    if (error.kind === "unreachable")
      return failure("DAEMON_UNAVAILABLE", "The daemon is unavailable.", 503)
    if (error.kind === "invalid_response")
      return failure(
        "INVALID_UPSTREAM_RESPONSE",
        "The daemon returned an invalid response.",
        502
      )
    const code = error.upstreamCode ?? "DAEMON_REJECTED"
    const conflicts = [
      "CONFIRMATION_INVALID",
      "CONFIRMATION_EXPIRED",
      "CONFIRMATION_USED",
      "LISTENER_CHANGED",
      "PROCESS_CHANGED",
      "TERMINATION_BUSY",
    ]
    const status = conflicts.includes(code)
      ? 409
      : code === "TERMINATION_DENIED"
        ? 403
        : [
              "PORT_INSPECTION_FAILED",
              "DESKTOP_LAUNCH_FAILED",
              "TERMINATION_TIMEOUT",
              "TERMINATION_UNVERIFIED",
            ].includes(code)
          ? 503
          : 400
    const messages: Record<string, string> = {
      INVALID_PORT: "Port must be an integer from 1 through 65535.",
      PORT_INSPECTION_FAILED: "Local listener inspection failed.",
      DESKTOP_LAUNCH_FAILED:
        "Windows could not open the service in the default browser.",
      CONFIRMATION_INVALID:
        "The confirmation is invalid. Inspect the port again.",
      CONFIRMATION_EXPIRED: "The confirmation expired. Inspect the port again.",
      CONFIRMATION_USED:
        "The confirmation was already used. Inspect the port again.",
      LISTENER_CHANGED:
        "The inspected listener changed. Inspect the port again.",
      PROCESS_CHANGED: "The listener owner changed. Inspect the port again.",
      PROCESS_PROTECTED: "This process is protected.",
      PROCESS_UNKNOWN: "This process cannot be safely identified.",
      TERMINATION_DENIED: "Windows denied process termination.",
      TERMINATION_TIMEOUT: "Process termination timed out and was not retried.",
      TERMINATION_UNVERIFIED: "Process termination could not be verified.",
      TERMINATION_BUSY:
        "A stop is already in progress. Inspect the port again.",
    }
    return failure(
      code,
      (code === "LISTENER_CHANGED" && operation.kind === "open-browser"
        ? "The service web address is no longer available."
        : messages[code]) ??
        "The daemon could not complete the port operation.",
      status
    )
  }
}
