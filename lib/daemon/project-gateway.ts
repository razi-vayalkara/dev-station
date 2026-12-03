import type { z } from "zod"
import { folderPickerRequestSchema, folderPickerResponseSchema } from "../contracts/folder-picker.ts"

import {
  directoryListingQuerySchema,
  directoryListingResponseSchema,
  directoryValidationResponseSchema,
  directoryValidationSchema,
  filesystemRootsResponseSchema,
  projectCreateSchema,
  projectIdSchema,
  projectListResponseSchema,
  projectRemovalResponseSchema,
  projectResponseSchema,
  projectUpdateSchema,
} from "../contracts/projects.ts"
import { validateDaemonEnvironment, type Environment } from "../../daemon/src/config/environment.ts"
import { DaemonClient, DaemonClientError, type DaemonFetch } from "./client.ts"
import { parseBoundedJson } from "./request-body.ts"

type Operation =
  | { kind: "project-list" }
  | { kind: "project-create" }
  | { kind: "project-detail"; id: string }
  | { kind: "project-update"; id: string }
  | { kind: "project-remove"; id: string }
  | { kind: "filesystem-roots" }
  | { kind: "filesystem-directories" }
  | { kind: "filesystem-validate" }
  | { kind: "filesystem-select-folder" }

function failure(code: string, message: string, status: number) {
  return Response.json({ ok: false, error: { code, message } }, { status, headers: { "Cache-Control": "no-store" } })
}

function validateRequest(request: Request, mutation: boolean): Response | undefined {
  const url = new URL(request.url)
  const host = request.headers.get("host")
  if (!host || !/^(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(host)) {
    return failure("INVALID_HOST", "The request Host is not allowed.", 400)
  }
  const origin = request.headers.get("origin")
  if (origin && origin !== `${url.protocol}//${host}`) return failure("ORIGIN_NOT_ALLOWED", "The request origin is not allowed.", 403)
  if (mutation && request.headers.get("x-devstation-csrf") !== "1") {
    return failure("CSRF_REJECTED", "The mutation request could not be verified.", 403)
  }
}

export async function handleProjectGateway(
  request: Request,
  operation: Operation,
  environment: Environment = process.env,
  fetchImplementation: DaemonFetch = fetch
): Promise<Response> {
  const nativePicker = operation.kind === "filesystem-select-folder"
  const mutation = nativePicker || ["project-create", "project-update", "project-remove", "filesystem-validate"].includes(operation.kind)
  if (nativePicker) {
    const host = `${environment.DEVSTATION_WEB_HOST ?? "127.0.0.1"}:${environment.DEVSTATION_WEB_PORT ?? "7700"}`
    if (request.headers.get("host") !== host) return failure("INVALID_HOST", "The request Host is not allowed.", 400)
    if (request.headers.get("origin") !== `http://${host}`) return failure("ORIGIN_NOT_ALLOWED", "The request origin is not allowed.", 403)
    if (request.method !== "POST" || new URL(request.url).search) return failure("INVALID_REQUEST", "Folder picker request is invalid.", 400)
  }
  const invalid = validateRequest(request, mutation)
  if (invalid) return invalid

  let client: DaemonClient
  try { client = new DaemonClient(validateDaemonEnvironment(environment), fetchImplementation) }
  catch { return failure("DAEMON_NOT_CONFIGURED", "Daemon connection is not configured.", 503) }

  try {
    let result: unknown
    let schema: z.ZodType
    if (nativePicker) {
      const input = await parseBoundedJson(request, folderPickerRequestSchema)
      if (!input?.success) return failure("INVALID_REQUEST", "Folder picker input is invalid.", 400)
      result = await client.selectFolder(input.data, request.signal)
      schema = folderPickerResponseSchema
    } else if (operation.kind === "project-list") {
      if (new URL(request.url).search) return failure("INVALID_REQUEST", "Query parameters are not supported.", 400)
      result = await client.getProjects(); schema = projectListResponseSchema
    } else if (operation.kind === "project-create") {
      const input = await parseBoundedJson(request, projectCreateSchema)
      if (!input?.success) return failure("INVALID_REQUEST", "Project input is invalid.", 400)
      result = await client.createProject(input.data); schema = projectResponseSchema
    } else if (operation.kind === "project-detail") {
      const id = projectIdSchema.safeParse(operation.id)
      if (!id.success) return failure("INVALID_REQUEST", "Project identifier is invalid.", 400)
      result = await client.getProject(id.data); schema = projectResponseSchema
    } else if (operation.kind === "project-update") {
      const id = projectIdSchema.safeParse(operation.id)
      const input = await parseBoundedJson(request, projectUpdateSchema)
      if (!id.success || !input?.success) return failure("INVALID_REQUEST", "Project update is invalid.", 400)
      result = await client.updateProject(id.data, input.data); schema = projectResponseSchema
    } else if (operation.kind === "project-remove") {
      const id = projectIdSchema.safeParse(operation.id)
      if (!id.success) return failure("INVALID_REQUEST", "Project identifier is invalid.", 400)
      result = await client.removeProject(id.data); schema = projectRemovalResponseSchema
    } else if (operation.kind === "filesystem-roots") {
      result = await client.getFilesystemRoots(); schema = filesystemRootsResponseSchema
    } else if (operation.kind === "filesystem-directories") {
      const url = new URL(request.url)
      const query = directoryListingQuerySchema.safeParse({ path: url.searchParams.get("path"), limit: url.searchParams.get("limit") ?? undefined })
      if (!query.success || [...url.searchParams.keys()].some((key) => !["path", "limit"].includes(key))) return failure("INVALID_REQUEST", "Directory query is invalid.", 400)
      result = await client.getDirectories(query.data.path, query.data.limit); schema = directoryListingResponseSchema
    } else {
      const input = await parseBoundedJson(request, directoryValidationSchema)
      if (!input?.success) return failure("INVALID_REQUEST", "Directory path is invalid.", 400)
      result = await client.validateDirectory(input.data.path); schema = directoryValidationResponseSchema
    }
    if (!schema.safeParse(result).success) return failure("INVALID_UPSTREAM_RESPONSE", "The daemon returned an invalid response.", 502)
    return Response.json(result, { status: operation.kind === "project-create" ? 201 : 200, headers: { "Cache-Control": "no-store" } })
  } catch (error) {
    if (error instanceof DaemonClientError) {
      if (error.kind === "unreachable") return failure("DAEMON_UNAVAILABLE", "The daemon is unavailable.", 503)
      if (error.kind === "invalid_response") return failure("INVALID_UPSTREAM_RESPONSE", "The daemon returned an invalid response.", 502)
      const code = error.upstreamCode ?? "DAEMON_REJECTED"
      const status = code.endsWith("NOT_FOUND") || code === "DIRECTORY_NOT_FOUND" ? 404 : ["PROJECT_ALREADY_EXISTS", "PROJECT_HAS_SERVICES", "PROJECT_HAS_TERMINALS"].includes(code) ? 409 : code === "DIRECTORY_NOT_ACCESSIBLE" ? 403 : 400
      const messages: Record<string, string> = {
        PROJECT_NOT_FOUND: "Project not found.",
        PROJECT_ALREADY_EXISTS: "That directory is already registered.",
        PROJECT_HAS_SERVICES: "Remove configured services before changing or removing this project.",
        PROJECT_HAS_TERMINALS: "Terminate associated terminals before removing this project.",
        DIRECTORY_NOT_FOUND: "The directory does not exist.",
        DIRECTORY_NOT_ACCESSIBLE: "The directory is not accessible.",
        INVALID_PROJECT_DIRECTORY: "The selected path is not a directory.",
        UNSUPPORTED_PATH: "The path format is not supported.",
        INVALID_REQUEST: "The request is invalid.",
      }
      return failure(code, messages[code] ?? "The daemon could not complete the request.", status)
    }
    return failure("INTERNAL_ERROR", "The gateway could not complete the request.", 500)
  }
}
