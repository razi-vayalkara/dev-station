import type { z } from "zod"

import { projectIdSchema } from "../contracts/projects.ts"
import {
  serviceCreateSchema,
  serviceIdSchema,
  serviceListResponseSchema,
  serviceRemovalResponseSchema,
  serviceResponseSchema,
  serviceUpdateSchema,
} from "../contracts/services.ts"
import { validateDaemonEnvironment, type Environment } from "../../daemon/src/config/environment.ts"
import { DaemonClient, DaemonClientError, type DaemonFetch } from "./client.ts"

export type ServiceGatewayOperation =
  | { kind: "service-list"; projectId: string }
  | { kind: "service-create"; projectId: string }
  | { kind: "service-detail"; projectId: string; serviceId: string }
  | { kind: "service-update"; projectId: string; serviceId: string }
  | { kind: "service-remove"; projectId: string; serviceId: string }

function failure(code: string, message: string, status: number) {
  return Response.json({ ok: false, error: { code, message } }, { status, headers: { "Cache-Control": "no-store" } })
}

async function jsonInput<T>(request: Request, schema: z.ZodType<T>) {
  if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") return null
  try { return schema.safeParse(await request.json()) } catch { return null }
}

function validateRequest(request: Request, mutation: boolean): Response | undefined {
  const url = new URL(request.url)
  const host = request.headers.get("host")
  if (!host || !/^(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(host)) return failure("INVALID_HOST", "The request Host is not allowed.", 400)
  const origin = request.headers.get("origin")
  if (origin && origin !== `${url.protocol}//${host}`) return failure("ORIGIN_NOT_ALLOWED", "The request origin is not allowed.", 403)
  if (url.search) return failure("INVALID_REQUEST", "Query parameters are not supported.", 400)
  if (mutation && request.headers.get("x-devstation-csrf") !== "1") return failure("CSRF_REJECTED", "The mutation request could not be verified.", 403)
}

export async function handleServiceGateway(
  request: Request,
  operation: ServiceGatewayOperation,
  environment: Environment = process.env,
  fetchImplementation: DaemonFetch = fetch
): Promise<Response> {
  const mutation = ["service-create", "service-update", "service-remove"].includes(operation.kind)
  const invalid = validateRequest(request, mutation)
  if (invalid) return invalid
  const projectId = projectIdSchema.safeParse(operation.projectId)
  const serviceId = "serviceId" in operation ? serviceIdSchema.safeParse(operation.serviceId) : undefined
  if (!projectId.success || (serviceId && !serviceId.success)) return failure("INVALID_REQUEST", "Project or service identifier is invalid.", 400)

  let client: DaemonClient
  try { client = new DaemonClient(validateDaemonEnvironment(environment), fetchImplementation) }
  catch { return failure("DAEMON_NOT_CONFIGURED", "Daemon connection is not configured.", 503) }

  try {
    let result: unknown
    let schema: z.ZodType
    if (operation.kind === "service-list") {
      result = await client.getServices(projectId.data); schema = serviceListResponseSchema
    } else if (operation.kind === "service-create") {
      const input = await jsonInput(request, serviceCreateSchema)
      if (!input?.success) return failure("VALIDATION_ERROR", "Service input is invalid.", 400)
      result = await client.createService(projectId.data, input.data); schema = serviceResponseSchema
    } else if (operation.kind === "service-detail") {
      result = await client.getService(projectId.data, serviceId!.data); schema = serviceResponseSchema
    } else if (operation.kind === "service-update") {
      const input = await jsonInput(request, serviceUpdateSchema)
      if (!input?.success) return failure("VALIDATION_ERROR", "Service update is invalid.", 400)
      result = await client.updateService(projectId.data, serviceId!.data, input.data); schema = serviceResponseSchema
    } else {
      result = await client.removeService(projectId.data, serviceId!.data); schema = serviceRemovalResponseSchema
    }
    if (!schema.safeParse(result).success) return failure("INVALID_UPSTREAM_RESPONSE", "The daemon returned an invalid response.", 502)
    return Response.json(result, { status: operation.kind === "service-create" ? 201 : 200, headers: { "Cache-Control": "no-store" } })
  } catch (error) {
    if (error instanceof DaemonClientError) {
      if (error.kind === "unreachable") return failure("DAEMON_UNAVAILABLE", "The daemon is unavailable.", 503)
      if (error.kind === "invalid_response") return failure("INVALID_UPSTREAM_RESPONSE", "The daemon returned an invalid response.", 502)
      const code = error.upstreamCode ?? "DAEMON_REJECTED"
      const status = code.endsWith("NOT_FOUND") ? 404 : ["SERVICE_ALREADY_EXISTS", "ACTIVE_SERVICE_CONFIGURATION_LOCKED"].includes(code) ? 409 : code === "DIRECTORY_NOT_ACCESSIBLE" ? 403 : 400
      const messages: Record<string, string> = {
        PROJECT_NOT_FOUND: "Project not found.", SERVICE_NOT_FOUND: "Service not found.", SERVICE_ALREADY_EXISTS: "A service with that name already exists in this project.",
        INVALID_SERVICE_DIRECTORY: "The service directory must be inside the registered project directory.", INVALID_PORT_CONFIGURATION: "The port configuration is invalid.",
        DIRECTORY_NOT_FOUND: "The directory does not exist.", DIRECTORY_NOT_ACCESSIBLE: "The directory is not accessible.", VALIDATION_ERROR: "The service input is invalid.", INVALID_REQUEST: "The request is invalid.",
        ACTIVE_SERVICE_CONFIGURATION_LOCKED: "Stop the service before changing its configuration.",
      }
      return failure(code, messages[code] ?? "The daemon could not complete the request.", status)
    }
    return failure("INTERNAL_ERROR", "The gateway could not complete the request.", 500)
  }
}
