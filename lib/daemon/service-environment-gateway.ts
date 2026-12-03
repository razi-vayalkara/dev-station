import { projectIdSchema } from "../contracts/projects.ts"
import { serviceIdSchema } from "../contracts/services.ts"
import { hasRequestBody } from "../contracts/empty-request.ts"
import {
  environmentProfileResponseSchema,
  environmentProfileSaveSchema,
  environmentRevealResponseSchema,
  serviceEnvironmentSchema,
} from "../contracts/service-environments.ts"
import {
  validateDaemonEnvironment,
  type Environment,
} from "../../daemon/src/config/environment.ts"
import { DaemonClient, DaemonClientError, type DaemonFetch } from "./client.ts"
import { parseBoundedJson } from "./request-body.ts"

type Operation = "list" | "save" | "reveal" | "lock"
const failure = (code: string, message: string, status: number) =>
  Response.json(
    { ok: false, error: { code, message } },
    { status, headers: { "Cache-Control": "no-store" } }
  )

export async function handleServiceEnvironmentGateway(
  request: Request,
  ids: {
    projectId: string
    serviceId: string
    environment: string
    rowId?: string
  },
  operation: Operation,
  environment: Environment = process.env,
  fetchImplementation: DaemonFetch = fetch
): Promise<Response> {
  const expectedMethod =
    operation === "list" ? "GET" : operation === "save" ? "PUT" : "POST"
  if (request.method !== expectedMethod)
    return failure(
      "METHOD_NOT_ALLOWED",
      "The HTTP method is not supported.",
      405
    )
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
  if (operation !== "list" && request.headers.get("x-devstation-csrf") !== "1")
    return failure(
      "CSRF_REJECTED",
      "The mutation request could not be verified.",
      403
    )
  const projectId = projectIdSchema.safeParse(ids.projectId)
  const serviceId = serviceIdSchema.safeParse(ids.serviceId)
  const profile = serviceEnvironmentSchema.safeParse(ids.environment)
  const rowId =
    ids.rowId === undefined ? undefined : serviceIdSchema.safeParse(ids.rowId)
  if (
    !projectId.success ||
    !serviceId.success ||
    !profile.success ||
    (rowId && !rowId.success)
  )
    return failure("INVALID_REQUEST", "Environment route is invalid.", 400)
  let client: DaemonClient
  try {
    client = new DaemonClient(
      validateDaemonEnvironment(environment),
      fetchImplementation
    )
  } catch {
    return failure(
      "DAEMON_NOT_CONFIGURED",
      "Daemon connection is not configured.",
      503
    )
  }
  try {
    let result: unknown
    if (operation === "list")
      result = await client.getServiceEnvironment(
        projectId.data,
        serviceId.data,
        profile.data
      )
    else if (operation === "save") {
      const input = await parseBoundedJson(
        request,
        environmentProfileSaveSchema
      )
      if (!input?.success)
        return failure("VALIDATION_ERROR", "Environment input is invalid.", 400)
      result = await client.saveServiceEnvironment(
        projectId.data,
        serviceId.data,
        profile.data,
        input.data
      )
    } else if (operation === "reveal") {
      if (!rowId?.success || (await hasRequestBody(request.clone())))
        return failure("INVALID_REQUEST", "Reveal input is invalid.", 400)
      result = await client.revealServiceEnvironment(
        projectId.data,
        serviceId.data,
        profile.data,
        rowId.data
      )
    } else {
      if (!rowId?.success)
        return failure("INVALID_REQUEST", "Row identifier is invalid.", 400)
      const input = await parseBoundedJson(
        request,
        serviceEnvironmentLockRequestSchema
      )
      if (!input?.success)
        return failure("VALIDATION_ERROR", "Lock input is invalid.", 400)
      result = await client.setServiceEnvironmentLock(
        projectId.data,
        serviceId.data,
        profile.data,
        rowId.data,
        input.data.locked,
        input.data.revision
      )
    }
    const schema =
      operation === "reveal"
        ? environmentRevealResponseSchema
        : environmentProfileResponseSchema
    if (!schema.safeParse(result).success)
      return failure(
        "INVALID_UPSTREAM_RESPONSE",
        "The daemon returned an invalid response.",
        502
      )
    return Response.json(result, { headers: { "Cache-Control": "no-store" } })
  } catch (error) {
    if (error instanceof DaemonClientError) {
      if (error.kind === "unreachable")
        return failure("DAEMON_UNAVAILABLE", "The daemon is unavailable.", 503)
      if (error.kind === "invalid_response")
        return failure(
          "INVALID_UPSTREAM_RESPONSE",
          "The daemon returned an invalid response.",
          502
        )
      const code = error.upstreamCode ?? "DAEMON_REJECTED"
      const status = code.endsWith("NOT_FOUND")
        ? 404
        : ["ENVIRONMENT_CONFLICT", "LOCKED_ROW"].includes(code)
          ? 409
          : code === "ENVIRONMENT_CRYPTO_UNAVAILABLE"
            ? 503
            : 400
      const messages: Record<string, string> = {
        PROJECT_NOT_FOUND: "Project not found.",
        SERVICE_NOT_FOUND: "Service not found.",
        INVALID_ROW: "Environment variable not found.",
        ENVIRONMENT_CONFLICT:
          "This environment changed in another window. Reload and review before saving.",
        LOCKED_ROW: "Unlock the row before changing or removing it.",
        ENVIRONMENT_CRYPTO_UNAVAILABLE:
          "Environment encryption is unavailable.",
        VALIDATION_ERROR: "Environment input is invalid.",
      }
      return failure(
        code,
        messages[code] ?? "The environment operation failed.",
        status
      )
    }
    return failure("INTERNAL_ERROR", "The environment operation failed.", 500)
  }
}

import { z } from "zod"
const serviceEnvironmentLockRequestSchema = z
  .object({ locked: z.boolean(), revision: z.number().int().nonnegative() })
  .strict()
