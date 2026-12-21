import type { z } from "zod"
import {
  directoryDiscoveryInputSchema,
  directoryDiscoveryResponseSchema,
  discoveryResponseSchema,
  discoveredRunInputSchema,
} from "../contracts/discovery.ts"
import { terminalResponseSchema } from "../contracts/terminals.ts"

import { projectIdSchema } from "../contracts/projects.ts"
import {
  serviceCreateSchema,
  serviceIdSchema,
  serviceListResponseSchema,
  serviceRemovalResponseSchema,
  serviceResponseSchema,
  serviceUpdateSchema,
} from "../contracts/services.ts"
import {
  validateDaemonEnvironment,
  type Environment,
} from "../../daemon/src/config/environment.ts"
import { DaemonClient, DaemonClientError, type DaemonFetch } from "./client.ts"
import { parseBoundedJson } from "./request-body.ts"

export type ServiceGatewayOperation =
  | { kind: "service-list"; projectId: string }
  | { kind: "service-create"; projectId: string }
  | { kind: "service-detail"; projectId: string; serviceId: string }
  | { kind: "service-discovery"; projectId: string; serviceId: string }
  | { kind: "discovered-run"; projectId: string; serviceId: string }
  | { kind: "directory-discovery"; projectId: string }
  | { kind: "service-update"; projectId: string; serviceId: string }
  | { kind: "service-remove"; projectId: string; serviceId: string }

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

export async function handleServiceGateway(
  request: Request,
  operation: ServiceGatewayOperation,
  environment: Environment = process.env,
  fetchImplementation: DaemonFetch = fetch
): Promise<Response> {
  const mutation = [
    "service-create",
    "service-update",
    "service-remove",
    "directory-discovery",
    "discovered-run",
  ].includes(operation.kind)
  const invalid = validateRequest(request, mutation)
  if (invalid) return invalid
  if (
    (operation.kind === "directory-discovery" ||
      operation.kind === "discovered-run") &&
    request.method !== "POST"
  )
    return failure(
      "METHOD_NOT_ALLOWED",
      "The HTTP method is not supported.",
      405
    )
  if (operation.kind === "service-discovery") {
    if (request.method !== "GET")
      return failure(
        "METHOD_NOT_ALLOWED",
        "The HTTP method is not supported.",
        405
      )
    if (request.body)
      return failure(
        "INVALID_REQUEST",
        "Discovery does not accept a request body.",
        400
      )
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
    if (operation.kind === "service-list") {
      result = await client.getServices(projectId.data)
      schema = serviceListResponseSchema
    } else if (operation.kind === "service-create") {
      const input = await parseBoundedJson(request, serviceCreateSchema)
      if (!input?.success)
        return failure("VALIDATION_ERROR", "Service input is invalid.", 400)
      result = await client.createService(projectId.data, input.data)
      schema = serviceResponseSchema
    } else if (operation.kind === "service-detail") {
      result = await client.getService(projectId.data, serviceId!.data)
      schema = serviceResponseSchema
    } else if (operation.kind === "service-discovery") {
      const discovery = await client.getServiceDiscovery(
        projectId.data,
        serviceId!.data,
        request.signal
      )
      if (
        discovery.data.projectId !== projectId.data.toLowerCase() ||
        discovery.data.serviceId !== serviceId!.data.toLowerCase()
      )
        return failure(
          "INVALID_UPSTREAM_RESPONSE",
          "The daemon returned an invalid response.",
          502
        )
      result = discovery
      schema = discoveryResponseSchema
    } else if (operation.kind === "discovered-run") {
      const input = await parseBoundedJson(request, discoveredRunInputSchema)
      if (!input?.success)
        return failure(
          "INVALID_REQUEST",
          "A reviewed command and confirmation ID are required.",
          400
        )
      const session = await client.runDiscoveredCommand(
        projectId.data,
        serviceId!.data,
        input.data,
        request.signal
      )
      if (session.data.projectId !== projectId.data.toLowerCase())
        return failure(
          "INVALID_UPSTREAM_RESPONSE",
          "The daemon returned an invalid response.",
          502
        )
      result = session
      schema = terminalResponseSchema
    } else if (operation.kind === "directory-discovery") {
      const input = await parseBoundedJson(
        request,
        directoryDiscoveryInputSchema
      )
      if (!input?.success)
        return failure(
          "INVALID_SERVICE_DIRECTORY",
          "An absolute working directory is required.",
          400
        )
      const discovery = await client.getDirectoryDiscovery(
        projectId.data,
        input.data.workingDirectory,
        request.signal
      )
      if (
        discovery.data.projectId !== projectId.data.toLowerCase() ||
        discovery.data.workingDirectory !== input.data.workingDirectory
      )
        return failure(
          "INVALID_UPSTREAM_RESPONSE",
          "The daemon returned an invalid response.",
          502
        )
      result = discovery
      schema = directoryDiscoveryResponseSchema
    } else if (operation.kind === "service-update") {
      const input = await parseBoundedJson(request, serviceUpdateSchema)
      if (!input?.success)
        return failure("VALIDATION_ERROR", "Service update is invalid.", 400)
      result = await client.updateService(
        projectId.data,
        serviceId!.data,
        input.data
      )
      schema = serviceResponseSchema
    } else {
      result = await client.removeService(projectId.data, serviceId!.data)
      schema = serviceRemovalResponseSchema
    }
    if (!schema.safeParse(result).success)
      return failure(
        "INVALID_UPSTREAM_RESPONSE",
        "The daemon returned an invalid response.",
        502
      )
    return Response.json(result, {
      status: operation.kind === "service-create" ? 201 : 200,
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
      if (
        operation.kind === "service-discovery" ||
        operation.kind === "directory-discovery" ||
        operation.kind === "discovered-run"
      ) {
        const known: Record<string, [number, string]> = {
          PROJECT_NOT_FOUND: [404, "Project not found."],
          SERVICE_NOT_FOUND: [404, "Service not found."],
          PROJECT_ROOT_CHANGED: [
            409,
            "The saved project directory resolves to a different location.",
          ],
          DIRECTORY_NOT_FOUND: [
            404,
            "The service or project directory does not exist.",
          ],
          DIRECTORY_NOT_ACCESSIBLE: [
            403,
            "The service or project directory is not accessible.",
          ],
          INVALID_SERVICE_DIRECTORY: [
            400,
            "The service directory is outside the supported discovery scope.",
          ],
          INVALID_PROJECT_DIRECTORY: [
            400,
            "The project or service path is not a directory.",
          ],
          UNSUPPORTED_PATH: [
            400,
            "The directory path format is not supported.",
          ],
          SCAN_CAPACITY: [503, "Discovery is busy. Try again shortly."],
          SCAN_CANCELLED: [503, "Discovery was cancelled."],
          SCAN_TIMEOUT: [504, "Discovery exceeded its deadline."],
          REQUEST_TIMEOUT: [504, "Discovery exceeded its deadline."],
        }
        if (operation.kind === "discovered-run") {
          Object.assign(known, {
            REQUEST_TIMEOUT: [
              504,
              "The launch timed out. Check the terminal list before trying again.",
            ],
            STALE_DISCOVERED_COMMAND: [
              409,
              "The command changed. Review the refreshed discovery result.",
            ],
            NPM_LAUNCHER_UNAVAILABLE: [
              503,
              "Local Station could not find a supported npm installation on PATH.",
            ],
            DISCOVERED_RUN_BUSY: [
              429,
              "Too many recent launches. Try again shortly.",
            ],
            TERMINAL_LIMIT: [
              429,
              "Close another terminal before running this command.",
            ],
            PROJECT_TERMINAL_LIMIT: [
              429,
              "Close another terminal for this project before running this command.",
            ],
            TERMINAL_CREATION_BUSY: [
              429,
              "Too many terminals are starting. Try again shortly.",
            ],
            PROJECT_REMOVING: [409, "The project is being removed."],
            DAEMON_SHUTTING_DOWN: [503, "The daemon is shutting down."],
            SHELL_UNAVAILABLE: [503, "Windows PowerShell is unavailable."],
            TERMINAL_START_FAILED: [
              503,
              "PowerShell startup did not complete. Check the terminal list before trying again.",
            ],
            LAUNCH_INTERRUPTED: [
              503,
              "Launch was interrupted. Check the terminal list before trying again.",
            ],
          } satisfies Record<string, [number, string]>)
        }
        const [status, message] = known[code] ?? [
          502,
          operation.kind === "discovered-run"
            ? "The launch result is unavailable. Check the terminal list before trying again."
            : "The daemon could not complete discovery.",
        ]
        return failure(code, message, status)
      }
      const status = code.endsWith("NOT_FOUND")
        ? 404
        : [
              "SERVICE_ALREADY_EXISTS",
              "ACTIVE_SERVICE_CONFIGURATION_LOCKED",
              "PROJECT_ROOT_CHANGED",
            ].includes(code)
          ? 409
          : code === "DIRECTORY_NOT_ACCESSIBLE"
            ? 403
            : 400
      const messages: Record<string, string> = {
        PROJECT_NOT_FOUND: "Project not found.",
        SERVICE_NOT_FOUND: "Service not found.",
        SERVICE_ALREADY_EXISTS:
          "A service with that name already exists in this project.",
        INVALID_SERVICE_DIRECTORY:
          "The service directory must be inside the registered project directory.",
        INVALID_PORT_CONFIGURATION: "The port configuration is invalid.",
        INVALID_PRE_COMMANDS:
          "The pre-command collection is invalid for this service.",
        DIRECTORY_NOT_FOUND: "The directory does not exist.",
        DIRECTORY_NOT_ACCESSIBLE: "The directory is not accessible.",
        PROJECT_ROOT_CHANGED:
          "The saved project directory resolves to a different location.",
        VALIDATION_ERROR: "The service input is invalid.",
        INVALID_REQUEST: "The request is invalid.",
        ACTIVE_SERVICE_CONFIGURATION_LOCKED:
          "Stop the service before changing its configuration.",
      }
      return failure(
        code,
        messages[code] ?? "The daemon could not complete the request.",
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
