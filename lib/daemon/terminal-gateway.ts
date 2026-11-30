import type { z } from "zod"
import {
  terminalCreateSchema,
  terminalIdSchema,
  terminalListResponseSchema,
  terminalRemovalResponseSchema,
  terminalResponseSchema,
  terminalUpdateSchema,
} from "../contracts/terminals.ts"
import {
  validateDaemonEnvironment,
  type Environment,
} from "../../daemon/src/config/environment.ts"
import { DaemonClient, DaemonClientError, type DaemonFetch } from "./client.ts"
import { issueTerminalTicket } from "./terminal-ticket.ts"

type Operation =
  | { kind: "list" }
  | { kind: "create" }
  | { kind: "get" | "rename" | "terminate" | "attach"; id: string }
const failure = (code: string, message: string, status: number) =>
  Response.json(
    { ok: false, error: { code, message } },
    { status, headers: { "Cache-Control": "no-store" } }
  )
const terminalErrors: Record<string, { status: number; message: string }> = {
  TERMINAL_NOT_FOUND: {
    status: 404,
    message: "The terminal session is no longer available.",
  },
  PROJECT_NOT_FOUND: {
    status: 404,
    message: "The registered project no longer exists.",
  },
  TERMINAL_LIMIT: {
    status: 429,
    message: "The active terminal limit has been reached.",
  },
  PROJECT_TERMINAL_LIMIT: {
    status: 429,
    message: "This project has reached its active terminal limit.",
  },
  TERMINAL_CREATION_BUSY: {
    status: 429,
    message: "Too many terminals are starting. Try again shortly.",
  },
  DIRECTORY_UNAVAILABLE: {
    status: 409,
    message: "The terminal starting directory is unavailable.",
  },
  TERMINAL_CLEANUP_UNVERIFIED: {
    status: 409,
    message: "The terminal helper closed without confirming cleanup.",
  },
  TERMINAL_START_FAILED: {
    status: 503,
    message: "PowerShell startup did not complete.",
  },
  SHELL_UNAVAILABLE: {
    status: 503,
    message: "Windows PowerShell is unavailable.",
  },
}
async function input<T>(request: Request, schema: z.ZodType<T>) {
  if (
    request.headers.get("content-type")?.split(";", 1)[0] !== "application/json"
  )
    return
  const reader = request.body?.getReader()
  if (!reader) return
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true })
    let text = "",
      bytes = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 16 * 1024) {
        await reader.cancel()
        return
      }
      text += decoder.decode(value, { stream: true })
    }
    return schema.safeParse(JSON.parse(text + decoder.decode()))
  } catch {
    return
  } finally {
    reader.releaseLock()
  }
}
function validRequest(
  request: Request,
  mutation: boolean,
  environment: Environment
) {
  const host = `${environment.DEVSTATION_WEB_HOST ?? "127.0.0.1"}:${environment.DEVSTATION_WEB_PORT ?? "7700"}`
  if (request.headers.get("host") !== host)
    return failure("INVALID_HOST", "The request Host is not allowed.", 400)
  const origin = request.headers.get("origin")
  if ((mutation || origin) && origin !== `http://${host}`)
    return failure(
      "ORIGIN_NOT_ALLOWED",
      "The request origin is not allowed.",
      403
    )
  if (mutation && request.headers.get("x-devstation-csrf") !== "1")
    return failure(
      "CSRF_REJECTED",
      "The mutation request could not be verified.",
      403
    )
}

export async function handleTerminalGateway(
  request: Request,
  operation: Operation,
  environment: Environment = process.env,
  fetchImplementation: DaemonFetch = fetch
) {
  const invalid = validRequest(
    request,
    operation.kind !== "list" && operation.kind !== "get",
    environment
  )
  if (invalid) return invalid
  let client: DaemonClient, config
  try {
    config = validateDaemonEnvironment(environment)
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
    if (operation.kind === "list")
      result = await client.getTerminals(request.signal)
    else if (operation.kind === "create") {
      const parsed = await input(request, terminalCreateSchema)
      if (!parsed?.success)
        return failure("INVALID_REQUEST", "Terminal input is invalid.", 400)
      result = await client.createTerminal(parsed.data, request.signal)
    } else {
      const id = terminalIdSchema.safeParse(operation.id)
      if (!id.success)
        return failure(
          "INVALID_REQUEST",
          "Terminal identifier is invalid.",
          400
        )
      if (operation.kind === "get")
        result = await client.getTerminal(id.data, request.signal)
      else if (operation.kind === "rename") {
        const parsed = await input(request, terminalUpdateSchema)
        if (!parsed?.success)
          return failure("INVALID_REQUEST", "Terminal update is invalid.", 400)
        result = await client.renameTerminal(
          id.data,
          parsed.data.name,
          request.signal
        )
      } else if (operation.kind === "terminate")
        result = await client.terminateTerminal(id.data, request.signal)
      else {
        await client.getTerminal(id.data, request.signal)
        const ticket = issueTerminalTicket(id.data, environment)
        return Response.json(
          { ok: true, data: ticket },
          { headers: { "Cache-Control": "no-store" } }
        )
      }
    }
    const schema =
      operation.kind === "list"
        ? terminalListResponseSchema
        : operation.kind === "terminate"
          ? terminalRemovalResponseSchema
          : terminalResponseSchema
    return Response.json(schema.parse(result), {
      status: operation.kind === "create" ? 201 : 200,
      headers: { "Cache-Control": "no-store" },
    })
  } catch (error) {
    if (error instanceof DaemonClientError) {
      const details =
        error.upstreamCode && Object.hasOwn(terminalErrors, error.upstreamCode)
          ? terminalErrors[error.upstreamCode]
          : undefined
      if (details && error.upstreamCode)
        return failure(error.upstreamCode, details.message, details.status)
      return failure(
        error.upstreamCode ?? "DAEMON_UNAVAILABLE",
        error.kind === "rejected"
          ? "The daemon rejected the terminal request."
          : "The daemon is unavailable.",
        error.kind === "rejected" ? 409 : 503
      )
    }
    return failure("INTERNAL_ERROR", "The terminal request failed.", 500)
  }
}
