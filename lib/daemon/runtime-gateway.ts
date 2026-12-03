import type { z } from "zod"
import { z as zod } from "zod"

import { projectIdSchema } from "../contracts/projects.ts"
import { serviceIdSchema } from "../contracts/services.ts"
import { serviceEnvironmentSchema } from "../contracts/service-environments.ts"
import { hasRequestBody } from "../contracts/empty-request.ts"
import { parseBoundedJson } from "./request-body.ts"
import {
  projectRuntimeOperationResponseSchema,
  serviceRuntimeListResponseSchema,
  serviceRuntimeResponseSchema,
} from "../contracts/runtime.ts"
import {
  validateDaemonEnvironment,
  type Environment,
} from "../../daemon/src/config/environment.ts"
import { DaemonClient, DaemonClientError, type DaemonFetch } from "./client.ts"

export type RuntimeGatewayOperation =
  | { kind: "runtime-list"; projectId: string }
  | { kind: "runtime-detail"; projectId: string; serviceId: string }
  | {
      kind: "service-operation"
      projectId: string
      serviceId: string
      operation: "start" | "stop" | "restart"
    }
  | {
      kind: "project-operation"
      projectId: string
      operation: "start" | "stop"
    }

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

export async function handleRuntimeGateway(
  request: Request,
  operation: RuntimeGatewayOperation,
  environment: Environment = process.env,
  fetchImplementation: DaemonFetch = fetch
): Promise<Response> {
  const mutation = operation.kind.endsWith("operation")
  if (request.method !== (mutation ? "POST" : "GET"))
    return failure(
      "METHOD_NOT_ALLOWED",
      "The HTTP method is not supported.",
      405
    )
  const invalid = validateRequest(request, mutation)
  if (invalid) return invalid
  let selectedEnvironment: "DEVELOPMENT" | "TESTING" | undefined
  if (mutation && (await hasRequestBody(request.clone()))) {
    if (!("operation" in operation) || operation.operation !== "start")
      return failure(
        "INVALID_REQUEST",
        "This process operation does not accept a request body.",
        400
      )
    const parsed = await parseBoundedJson(
      request,
      zod.object({ environment: serviceEnvironmentSchema }).strict()
    )
    if (!parsed?.success)
      return failure(
        "VALIDATION_ERROR",
        "Execution environment is invalid.",
        400
      )
    selectedEnvironment = parsed.data.environment
  }
  const projectId = projectIdSchema.safeParse(operation.projectId)
  const serviceId =
    "serviceId" in operation
      ? serviceIdSchema.safeParse(operation.serviceId)
      : undefined
  if (!projectId.success || (serviceId && !serviceId.success))
    return failure(
      "INVALID_REQUEST",
      "Project or service identifier is invalid.",
      400
    )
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
    let schema: z.ZodType
    if (operation.kind === "runtime-list") {
      result = await client.getServiceRuntimes(projectId.data)
      schema = serviceRuntimeListResponseSchema
    } else if (operation.kind === "runtime-detail") {
      result = await client.getServiceRuntime(projectId.data, serviceId!.data)
      schema = serviceRuntimeResponseSchema
    } else if (operation.kind === "service-operation") {
      result = await client.operateService(
        projectId.data,
        serviceId!.data,
        operation.operation,
        selectedEnvironment
      )
      schema = serviceRuntimeResponseSchema
    } else {
      result = await client.operateProject(
        projectId.data,
        operation.operation,
        selectedEnvironment
      )
      schema = projectRuntimeOperationResponseSchema
    }
    if (!schema.safeParse(result).success)
      return failure(
        "INVALID_UPSTREAM_RESPONSE",
        "The daemon returned an invalid response.",
        502
      )
    return Response.json(result, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    })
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
        : [
              "SERVICE_ALREADY_RUNNING",
              "SERVICE_BUSY",
              "PORT_CONFLICT",
              "ACTIVE_SERVICE_CONFIGURATION_LOCKED",
              "PROCESS_TERMINATION_UNVERIFIED",
            ].includes(code)
          ? 409
          : ["DAEMON_SHUTTING_DOWN", "PREPARATION_CAPACITY"].includes(code)
            ? 503
            : code === "START_ADMISSION_TIMEOUT"
              ? 504
              : 400
      const messages: Record<string, string> = {
        PROJECT_NOT_FOUND: "Project not found.",
        SERVICE_NOT_FOUND: "Service not found.",
        SERVICE_ALREADY_RUNNING: "The service is already running.",
        SERVICE_BUSY: "The service is busy.",
        PORT_CONFLICT: "The configured port is unavailable.",
        ACTIVE_SERVICE_CONFIGURATION_LOCKED:
          "Stop the service before changing its configuration.",
        EXECUTABLE_NOT_FOUND: "The configured executable could not be found.",
        UNSUPPORTED_EXECUTABLE:
          "Configure a supported native executable or recognized package-manager wrapper. General Windows batch launchers are unsupported.",
        PROCESS_START_FAILED: "The service could not be started.",
        PREPARATION_CAPACITY:
          "Too many managed services are active or preparing. Try again shortly.",
        START_ADMISSION_TIMEOUT: "Service startup admission expired.",
        PROCESS_STOP_FAILED: "The service could not be stopped.",
        PROCESS_TERMINATION_UNVERIFIED:
          "Process termination could not be verified.",
        DAEMON_SHUTTING_DOWN: "The daemon is shutting down.",
        INVALID_RUNTIME_CONFIGURATION:
          "The stored runtime configuration is invalid.",
      }
      return failure(
        code,
        messages[code] ??
          "The daemon could not complete the process operation.",
        status
      )
    }
    return failure(
      "INTERNAL_ERROR",
      "The gateway could not complete the request.",
      500
    )
  }
}
