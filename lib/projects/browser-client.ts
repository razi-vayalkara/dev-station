import { errorEnvelopeSchema } from "../contracts/api"
import { editorListResponseSchema, projectActionResponseSchema, type ProjectAction } from "../contracts/project-actions"
import { FOLDER_PICKER_ROUTE, folderPickerResponseSchema, type FolderPickerRequest } from "../contracts/folder-picker"
import {
  directoryListingResponseSchema,
  directoryValidationResponseSchema,
  filesystemRootsResponseSchema,
  projectListResponseSchema,
  projectRemovalResponseSchema,
  projectResponseSchema,
  type ProjectCreateInput,
  type ProjectUpdateInput,
} from "../contracts/projects"
import type { z } from "zod"
import { terminalResponseSchema } from "../contracts/terminals"
import { profileResponse, type ProfileRequest } from "../contracts/run-profiles"
import { sourceResponseSchema, type SourceRequest } from "../contracts/source-control"
import { workspacePreviewResponseSchema, type WorkspaceImport, type WorkspaceApply, type InstallRequest } from "../contracts/workspace-import"

export async function runProfiles(input: ProfileRequest, signal?: AbortSignal) {
  return (await request("/api/run-profiles", profileResponse, { method: "POST", body: JSON.stringify(input), signal })).data
}

export async function sourceControl(input: SourceRequest, signal?: AbortSignal) {
  return (await request("/api/source-control", sourceResponseSchema, { method: "POST", body: JSON.stringify(input), signal })).data
}

export async function rescanWorkspace(projectId: string) {
  return (await request("/api/workspace-scans", workspacePreviewResponseSchema, { method: "POST", body: JSON.stringify({ projectId }) })).data
}

export async function applyWorkspace(input: WorkspaceApply) {
  return (await request("/api/workspace-imports", projectResponseSchema, { method: "POST", body: JSON.stringify(input) })).data
}

export async function installDependencies(input: InstallRequest) {
  return (await request("/api/workspace-installs", terminalResponseSchema, { method: "POST", body: JSON.stringify(input) })).data
}

export async function scanWorkspace(rootPath: string, signal: AbortSignal) {
  return (await request("/api/workspace-scans", workspacePreviewResponseSchema, { method: "POST", body: JSON.stringify({ rootPath }), signal })).data
}

export async function importWorkspace(input: WorkspaceImport) {
  return (await request("/api/workspace-imports", projectResponseSchema, { method: "POST", body: JSON.stringify(input) })).data
}

export class ProjectApiError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "ProjectApiError" }
}

async function request<T>(url: string, schema: z.ZodType<T>, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json", "X-DevStation-CSRF": "1" } : {}),
      ...init.headers,
    },
  })
  let body: unknown
  try { body = await response.json() } catch { throw new ProjectApiError("INVALID_RESPONSE", "Local Station returned an invalid response.") }
  if (!response.ok) {
    const parsed = errorEnvelopeSchema.safeParse(body)
    throw new ProjectApiError(parsed.success ? parsed.data.error.code : "REQUEST_FAILED", parsed.success ? parsed.data.error.message : "The request failed.")
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success) throw new ProjectApiError("INVALID_RESPONSE", "Local Station returned an invalid response.")
  return parsed.data
}

export const projectKeys = {
  all: ["projects"] as const,
  detail: (id: string) => ["projects", "detail", id] as const,
  roots: ["filesystem", "roots"] as const,
  directories: (path: string) => ["filesystem", "directories", path] as const,
}

export async function fetchProjects(signal?: AbortSignal) { return (await request("/api/projects", projectListResponseSchema, { signal })).data.projects }
export async function fetchProject(id: string, signal?: AbortSignal) { return (await request(`/api/projects/${encodeURIComponent(id)}`, projectResponseSchema, { signal })).data }
export async function createProject(input: ProjectCreateInput) { return (await request("/api/projects", projectResponseSchema, { method: "POST", body: JSON.stringify(input) })).data }
export async function updateProject(id: string, input: ProjectUpdateInput) { return (await request(`/api/projects/${encodeURIComponent(id)}`, projectResponseSchema, { method: "PATCH", body: JSON.stringify(input) })).data }
export async function removeProject(id: string) { return (await request(`/api/projects/${encodeURIComponent(id)}`, projectRemovalResponseSchema, { method: "DELETE", body: JSON.stringify({}) })).data }
export async function fetchRoots(signal?: AbortSignal) { return (await request("/api/filesystem/roots", filesystemRootsResponseSchema, { signal })).data.roots }
export async function fetchDirectories(path: string, signal?: AbortSignal) { const query = new URLSearchParams({ path, limit: "200" }); return (await request(`/api/filesystem/directories?${query}`, directoryListingResponseSchema, { signal })).data }
export async function validateDirectory(path: string) { return (await request("/api/filesystem/validate", directoryValidationResponseSchema, { method: "POST", body: JSON.stringify({ path }) })).data }

export async function fetchProjectEditors(signal?: AbortSignal) {
  return (await request("/api/project-editors", editorListResponseSchema, { signal })).data
}

export async function openProjectRoot(id: string, action: ProjectAction) {
  return (await request(`/api/projects/${encodeURIComponent(id)}/open`, projectActionResponseSchema, {
    method: "POST",
    body: JSON.stringify(action),
  })).data
}

export async function selectNativeFolder(input: FolderPickerRequest, signal: AbortSignal) {
  return (await request(`/api${FOLDER_PICKER_ROUTE}`, folderPickerResponseSchema, {
    method: "POST", body: JSON.stringify(input), signal,
  })).data
}
