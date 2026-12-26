import type { z } from "zod"
import { folderPickerRequestSchema, folderPickerResponseSchema } from "../contracts/folder-picker.ts"
import { editorListResponseSchema, projectActionResponseSchema, projectActionSchema } from "../contracts/project-actions.ts"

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
import { terminalResponseSchema } from "../contracts/terminals.ts"
import { profileRequest, profileResponse, profileErrors } from "../contracts/run-profiles.ts"
import { sourceRequestSchema, sourceResponseSchema, sourceErrors } from "../contracts/source-control.ts"
import { workspacePreviewResponseSchema, scanRequestSchema, saveRequestSchema, installRequestSchema } from "../contracts/workspace-import.ts"

type Operation =
  | { kind: "workspace-install" }
  | { kind: "run-profiles" }
  | { kind: "source-control" }
  | { kind: "workspace-scan" }
  | { kind: "workspace-import" }
  | { kind: "project-list" }
  | { kind: "project-create" }
  | { kind: "project-detail"; id: string }
  | { kind: "project-update"; id: string }
  | { kind: "project-remove"; id: string }
  | { kind: "editor-list" }
  | { kind: "project-open"; id: string }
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
  const nativeLaunch = operation.kind === "project-open"
  const workspace = operation.kind === "run-profiles" || operation.kind === "source-control" || operation.kind === "workspace-install" || operation.kind === "workspace-scan" || operation.kind === "workspace-import"
  const mutation = workspace || nativePicker || nativeLaunch || ["project-create", "project-update", "project-remove", "filesystem-validate"].includes(operation.kind)
  if (workspace && (request.method !== "POST" || new URL(request.url).search || !request.headers.get("origin"))) return failure("INVALID_REQUEST", "Invalid workspace request.", 400)
  if (nativePicker || nativeLaunch) {
    const host = `${environment.DEVSTATION_WEB_HOST ?? "127.0.0.1"}:${environment.DEVSTATION_WEB_PORT ?? "7700"}`
    if (request.headers.get("host") !== host) return failure("INVALID_HOST", "The request Host is not allowed.", 400)
    if (request.headers.get("origin") !== `http://${host}`) return failure("ORIGIN_NOT_ALLOWED", "The request origin is not allowed.", 403)
    if (request.method !== "POST" || new URL(request.url).search) return failure("INVALID_REQUEST", "The native action request is invalid.", 400)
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
    } else if (operation.kind === "editor-list") {
      if (new URL(request.url).search) return failure("INVALID_REQUEST", "Query parameters are not supported.", 400)
      result = await client.getProjectEditors(request.signal)
      schema = editorListResponseSchema
    } else if (operation.kind === "project-open") {
      const id = projectIdSchema.safeParse(operation.id)
      const input = await parseBoundedJson(request, projectActionSchema)
      if (!id.success || !input?.success) return failure("INVALID_REQUEST", "Project quick action input is invalid.", 400)
      result = await client.openProject(id.data, input.data, request.signal)
      schema = projectActionResponseSchema
    } else if (operation.kind === "run-profiles") {
      const input = await parseBoundedJson(request, profileRequest)
      if (!input?.success) return failure("PROFILE_INVALID", profileErrors.PROFILE_INVALID, 400)
      result = await client.runProfiles(input.data, request.signal)
      schema = profileResponse
    } else if (operation.kind === "source-control") {
      const input = await parseBoundedJson(request, sourceRequestSchema)
      if (!input?.success) return failure("INVALID_REQUEST", "Invalid repository request.", 400)
      result = await client.sourceControl(input.data, request.signal)
      schema = sourceResponseSchema
    } else if (operation.kind === "workspace-scan") {
      const input = await parseBoundedJson(request, scanRequestSchema)
      if (!input?.success) return failure("INVALID_REQUEST", "Choose a local project directory.", 400)
      result = await client.scanWorkspace(input.data, request.signal)
      schema = workspacePreviewResponseSchema
    } else if (operation.kind === "workspace-install") {
      const input = await parseBoundedJson(request, installRequestSchema)
      if (!input?.success) return failure("INVALID_REQUEST", "Review the installation command.", 400)
      result = await client.installDependencies(input.data, request.signal)
      schema = terminalResponseSchema
    } else if (operation.kind === "workspace-import") {
      const input = await parseBoundedJson(request, saveRequestSchema)
      if (!input?.success) return failure("INVALID_REQUEST", "Check service names, paths, commands and the number of selected services.", 400)
      result = await client.importWorkspace(input.data, request.signal)
      schema = projectResponseSchema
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
      if (Object.hasOwn(profileErrors, code)) return failure(code, profileErrors[code as keyof typeof profileErrors], 409)
      if (Object.hasOwn(sourceErrors, code)) return failure(code, sourceErrors[code as keyof typeof sourceErrors], 409)
      if (code === "STALE_WORKSPACE") return failure(code, "This preview expired or the workspace changed. Rescan before importing.", 409)
      if (code === "WORKSPACE_UNAVAILABLE") return failure(code, "Workspace unavailable. Retry or register manually.", 503)
      const status = code.endsWith("NOT_FOUND") ? 404 : ["PROJECT_ALREADY_EXISTS", "PROJECT_HAS_SERVICES", "PROJECT_HAS_TERMINALS", "PROJECT_ROOT_CHANGED"].includes(code) ? 409 : code === "DIRECTORY_NOT_ACCESSIBLE" ? 403 : code === "DESKTOP_LAUNCH_FAILED" ? 500 : 400
      const messages: Record<string, string> = {
        INVALID_SERVICE_DIRECTORY: "Choose a working directory inside this project.",
        PROJECT_NOT_FOUND: "Project not found.",
        PROJECT_ALREADY_EXISTS: "That directory is already registered.",
        PROJECT_HAS_SERVICES: "Remove configured services before changing or removing this project.",
        PROJECT_HAS_TERMINALS: "Terminate associated terminals before removing this project.",
        DIRECTORY_NOT_FOUND: "The directory does not exist.",
        DIRECTORY_NOT_ACCESSIBLE: "The directory is not accessible.",
        INVALID_PROJECT_DIRECTORY: "The selected path is not a directory.",
        UNSUPPORTED_PATH: "The path format is not supported.",
        PROJECT_ROOT_CHANGED: "The registered project folder now resolves to a different location.",
        WINDOWS_REQUIRED: "Project quick actions require Windows.",
        EDITOR_NOT_FOUND: "The selected editor is no longer available. Refresh the editor list and choose an installed editor.",
        DESKTOP_LAUNCH_FAILED: "Windows could not open the project. Check that the app can open normally and try again.",
        INVALID_REQUEST: "The request is invalid.",
      }
      return failure(code, messages[code] ?? "The daemon could not complete the request.", status)
    }
    return failure("INTERNAL_ERROR", "The gateway could not complete the request.", 500)
  }
}
