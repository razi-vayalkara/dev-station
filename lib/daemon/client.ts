import type { z } from "zod"
import { editorListResponseSchema, projectActionResponseSchema, type ProjectAction } from "../contracts/project-actions.ts"
import {
  DISCOVERY_RESPONSE_BYTES,
  DISCOVERED_RUN_STARTUP_MS,
  directoryDiscoveryResponseSchema,
  discoveryResponseSchema,
  type DiscoveredRunInput,
} from "../contracts/discovery.ts"
import {
  environmentProfileResponseSchema,
  environmentRevealResponseSchema,
  type ServiceEnvironment,
} from "../contracts/service-environments.ts"
import {
  FOLDER_PICKER_LIFETIME_MS,
  FOLDER_PICKER_ROUTE,
  folderPickerResponseSchema,
  type FolderPickerRequest,
} from "../contracts/folder-picker.ts"

import { errorEnvelopeSchema } from "../contracts/api.ts"
import {
  livenessResponseSchema,
  readinessResponseSchema,
  runtimeDiagnosticsResponseSchema,
  systemInfoResponseSchema,
} from "../contracts/daemon.ts"
import {
  directoryListingResponseSchema,
  directoryValidationResponseSchema,
  filesystemRootsResponseSchema,
  projectListResponseSchema,
  projectRemovalResponseSchema,
  projectResponseSchema,
  type ProjectCreateInput,
  type ProjectUpdateInput,
} from "../contracts/projects.ts"
import type { DaemonConfig } from "../../daemon/src/config/environment.ts"
import {
  serviceListResponseSchema,
  serviceRemovalResponseSchema,
  serviceResponseSchema,
  type ServiceCreateInput,
  type ServiceUpdateInput,
} from "../contracts/services.ts"
import {
  projectRuntimeOperationResponseSchema,
  serviceRuntimeListResponseSchema,
  serviceRuntimeResponseSchema,
} from "../contracts/runtime.ts"
import {
  portInspectionResponseSchema,
  developmentPortResponseSchema,
  openPortBrowserResponseSchema,
  portInventoryResponseSchema,
  portTerminationResponseSchema,
} from "../contracts/ports.ts"
import {
  terminalListResponseSchema,
  terminalRemovalResponseSchema,
  terminalResponseSchema,
  type TerminalCreateInput,
} from "../contracts/terminals.ts"

export type DaemonFetch = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>

export class DaemonClientError extends Error {
  readonly kind: "unreachable" | "rejected" | "invalid_response"
  readonly upstreamCode?: string

  constructor(
    kind: DaemonClientError["kind"],
    message: string,
    upstreamCode?: string
  ) {
    super(message)
    this.name = "DaemonClientError"
    this.kind = kind
    this.upstreamCode = upstreamCode
  }
}

async function readBoundedResponse(
  response: Response,
  limit: number
): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error("Missing response body")
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let bytes = 0
  let json = ""
  while (true) {
    const chunk = await reader.read()
    if (chunk.done) break
    bytes += chunk.value.byteLength
    if (bytes > limit) {
      await reader.cancel()
      throw new Error("Response limit exceeded")
    }
    json += decoder.decode(chunk.value, { stream: true })
  }
  json += decoder.decode()
  return JSON.parse(json) as unknown
}

import { profileResponse, type ProfileRequest } from "../contracts/run-profiles.ts"
import { sourceResponseSchema, type SourceRequest } from "../contracts/source-control.ts"
import { workspacePreviewResponseSchema, type WorkspaceScan, type WorkspaceImport, type WorkspaceApply, type InstallRequest } from "../contracts/workspace-import.ts"

export class DaemonClient {
  installDependencies(input: InstallRequest, signal: AbortSignal) {
    return this.request("/workspace-installs", terminalResponseSchema, "POST", input, signal, 42000)
  }

  runProfiles(input: ProfileRequest, signal: AbortSignal) {
    return this.request("/run-profiles", profileResponse, "POST", input, signal, 122000)
  }

  sourceControl(input: SourceRequest, signal: AbortSignal) {
    return this.request("/source-control", sourceResponseSchema, "POST", input, signal, 42000)
  }

  scanWorkspace(input: WorkspaceScan | { projectId: string }, signal: AbortSignal) {
    return this.request("/workspace-scans", workspacePreviewResponseSchema, "POST", input, signal, 42000)
  }

  importWorkspace(input: WorkspaceImport | WorkspaceApply, signal: AbortSignal) {
    return this.request("/workspace-imports", projectResponseSchema, "POST", input, signal, 42000)
  }

  constructor(
    private readonly config: DaemonConfig,
    private readonly fetchImplementation: DaemonFetch = fetch
  ) {}

  getProjectEditors(signal: AbortSignal) {
    return this.request("/project-editors", editorListResponseSchema, "GET", undefined, signal)
  }

  openProject(id: string, action: ProjectAction, signal: AbortSignal) {
    return this.request(`/projects/${encodeURIComponent(id)}/open`, projectActionResponseSchema, "POST", action, signal)
  }

  private async request<T>(
    path: string,
    schema: z.ZodType<T>,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = "GET",
    requestBody?: unknown,
    requestSignal?: AbortSignal,
    timeoutMs = this.config.requestTimeoutMs
  ): Promise<T> {
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = requestSignal
      ? AbortSignal.any([requestSignal, timeout])
      : timeout

    let response: Response
    try {
      response = await this.fetchImplementation(
        new URL(path, this.config.url),
        {
          method,
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${this.config.authToken}`,
            Host: this.config.expectedHost,
            ...(requestBody === undefined
              ? {}
              : { "Content-Type": "application/json" }),
          },
          body:
            requestBody === undefined ? undefined : JSON.stringify(requestBody),
          cache: "no-store",
          redirect: "error",
          signal,
        }
      )
    } catch {
      throw new DaemonClientError(
        "unreachable",
        "The daemon could not be reached."
      )
    }

    let body: unknown
    try {
      body = path.startsWith("/ports/development")
        ? await readBoundedResponse(response, 8 * 1024 * 1024)
        : path.includes("/environments/") || path.endsWith("/discovery") || path.startsWith("/workspace-") || path === "/source-control" || path === "/run-profiles"
          ? await readBoundedResponse(response, DISCOVERY_RESPONSE_BYTES)
          : await response.json()
    } catch {
      if (signal.aborted)
        throw new DaemonClientError(
          "unreachable",
          "The daemon request exceeded its deadline."
        )
      throw new DaemonClientError(
        "invalid_response",
        "The daemon returned invalid JSON."
      )
    }

    if (!response.ok) {
      const parsedError = errorEnvelopeSchema.safeParse(body)
      throw new DaemonClientError(
        "rejected",
        "The daemon rejected the request.",
        parsedError.success ? parsedError.data.error.code : undefined
      )
    }

    const parsed = schema.safeParse(body)
    if (!parsed.success) {
      throw new DaemonClientError(
        "invalid_response",
        "The daemon returned an invalid response contract."
      )
    }
    return parsed.data
  }

  getTerminals(signal?: AbortSignal) {
    return this.request(
      "/terminals",
      terminalListResponseSchema,
      "GET",
      undefined,
      signal
    )
  }
  createTerminal(input: TerminalCreateInput, signal?: AbortSignal) {
    return this.request(
      "/terminals",
      terminalResponseSchema,
      "POST",
      input,
      signal
    )
  }
  getTerminal(id: string, signal?: AbortSignal) {
    return this.request(
      `/terminals/${encodeURIComponent(id)}`,
      terminalResponseSchema,
      "GET",
      undefined,
      signal
    )
  }
  renameTerminal(id: string, name: string, signal?: AbortSignal) {
    return this.request(
      `/terminals/${encodeURIComponent(id)}`,
      terminalResponseSchema,
      "PATCH",
      { name },
      signal
    )
  }
  terminateTerminal(id: string, signal?: AbortSignal) {
    return this.request(
      `/terminals/${encodeURIComponent(id)}`,
      terminalRemovalResponseSchema,
      "DELETE",
      undefined,
      signal
    )
  }

  getLiveness() {
    return this.request("/health/live", livenessResponseSchema)
  }

  getServiceDiscovery(
    projectId: string,
    serviceId: string,
    signal: AbortSignal
  ) {
    return this.request(
      `/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}/discovery`,
      discoveryResponseSchema,
      "GET",
      undefined,
      signal
    )
  }

  getDirectoryDiscovery(
    projectId: string,
    workingDirectory: string,
    signal: AbortSignal
  ) {
    return this.request(
      `/projects/${encodeURIComponent(projectId)}/services/discovery`,
      directoryDiscoveryResponseSchema,
      "POST",
      { workingDirectory },
      signal
    )
  }

  runDiscoveredCommand(
    projectId: string,
    serviceId: string,
    input: DiscoveredRunInput,
    signal: AbortSignal
  ) {
    return this.request(
      `/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}/discovery/run`,
      terminalResponseSchema,
      "POST",
      input,
      signal,
      this.config.requestTimeoutMs + DISCOVERED_RUN_STARTUP_MS + 500
    )
  }

  getReadiness() {
    return this.request("/health/ready", readinessResponseSchema)
  }

  getSystemInfo() {
    return this.request("/system/info", systemInfoResponseSchema)
  }

  getRuntimeDiagnostics() {
    return this.request("/system/diagnostics", runtimeDiagnosticsResponseSchema)
  }

  selectFolder(input: FolderPickerRequest, signal: AbortSignal) {
    return this.request(
      FOLDER_PICKER_ROUTE,
      folderPickerResponseSchema,
      "POST",
      input,
      signal,
      FOLDER_PICKER_LIFETIME_MS + this.config.requestTimeoutMs
    )
  }

  getProjects() {
    return this.request("/projects", projectListResponseSchema)
  }

  createProject(input: ProjectCreateInput) {
    return this.request("/projects", projectResponseSchema, "POST", input)
  }

  getProject(id: string) {
    return this.request(
      `/projects/${encodeURIComponent(id)}`,
      projectResponseSchema
    )
  }

  updateProject(id: string, input: ProjectUpdateInput) {
    return this.request(
      `/projects/${encodeURIComponent(id)}`,
      projectResponseSchema,
      "PATCH",
      input
    )
  }

  removeProject(id: string) {
    return this.request(
      `/projects/${encodeURIComponent(id)}`,
      projectRemovalResponseSchema,
      "DELETE"
    )
  }

  getServices(projectId: string) {
    return this.request(
      `/projects/${encodeURIComponent(projectId)}/services`,
      serviceListResponseSchema
    )
  }

  createService(projectId: string, input: ServiceCreateInput) {
    return this.request(
      `/projects/${encodeURIComponent(projectId)}/services`,
      serviceResponseSchema,
      "POST",
      input
    )
  }

  getService(projectId: string, serviceId: string) {
    return this.request(
      `/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}`,
      serviceResponseSchema
    )
  }

  getServiceEnvironment(
    projectId: string,
    serviceId: string,
    environment: ServiceEnvironment
  ) {
    return this.request(
      `/projects/${projectId}/services/${serviceId}/environments/${environment}`,
      environmentProfileResponseSchema
    )
  }

  saveServiceEnvironment(
    projectId: string,
    serviceId: string,
    environment: ServiceEnvironment,
    input: unknown
  ) {
    return this.request(
      `/projects/${projectId}/services/${serviceId}/environments/${environment}`,
      environmentProfileResponseSchema,
      "PUT",
      input
    )
  }

  revealServiceEnvironment(
    projectId: string,
    serviceId: string,
    environment: ServiceEnvironment,
    rowId: string
  ) {
    return this.request(
      `/projects/${projectId}/services/${serviceId}/environments/${environment}/${rowId}/reveal`,
      environmentRevealResponseSchema,
      "POST"
    )
  }

  setServiceEnvironmentLock(
    projectId: string,
    serviceId: string,
    environment: ServiceEnvironment,
    rowId: string,
    locked: boolean,
    revision: number
  ) {
    return this.request(
      `/projects/${projectId}/services/${serviceId}/environments/${environment}/${rowId}/lock`,
      environmentProfileResponseSchema,
      "POST",
      { locked, revision }
    )
  }

  updateService(
    projectId: string,
    serviceId: string,
    input: ServiceUpdateInput
  ) {
    return this.request(
      `/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}`,
      serviceResponseSchema,
      "PATCH",
      input
    )
  }

  removeService(projectId: string, serviceId: string) {
    return this.request(
      `/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}`,
      serviceRemovalResponseSchema,
      "DELETE"
    )
  }

  getServiceRuntimes(projectId: string) {
    return this.request(
      `/projects/${encodeURIComponent(projectId)}/services/runtime`,
      serviceRuntimeListResponseSchema
    )
  }

  getServiceRuntime(projectId: string, serviceId: string) {
    return this.request(
      `/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}/runtime`,
      serviceRuntimeResponseSchema
    )
  }

  operateService(
    projectId: string,
    serviceId: string,
    operation: "start" | "stop" | "restart",
    environment?: ServiceEnvironment
  ) {
    return this.request(
      `/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}/${operation}`,
      serviceRuntimeResponseSchema,
      "POST",
      operation === "start" && environment ? { environment } : undefined
    )
  }

  operateProject(
    projectId: string,
    operation: "start" | "stop",
    environment?: ServiceEnvironment
  ) {
    return this.request(
      `/projects/${encodeURIComponent(projectId)}/${operation}`,
      projectRuntimeOperationResponseSchema,
      "POST",
      operation === "start" && environment ? { environment } : undefined
    )
  }

  getPortInventory(signal?: AbortSignal) {
    return this.request(
      "/ports",
      portInventoryResponseSchema,
      "GET",
      undefined,
      signal
    )
  }

  getDevelopmentPorts(port?: number, signal?: AbortSignal) {
    return this.request(
      port === undefined ? "/ports/development" : `/ports/development/${port}`,
      developmentPortResponseSchema,
      "GET",
      undefined,
      signal
    )
  }

  inspectPort(port: number, signal?: AbortSignal) {
    return this.request(
      `/ports/inspect/${port}`,
      portInspectionResponseSchema,
      "GET",
      undefined,
      signal
    )
  }

  openPortBrowser(listenerId: string, signal?: AbortSignal) {
    return this.request(
      "/ports/open-browser",
      openPortBrowserResponseSchema,
      "POST",
      { listenerId },
      signal,
      15_000
    )
  }

  terminatePort(confirmationId: string, signal?: AbortSignal) {
    return this.request(
      "/ports/terminate",
      portTerminationResponseSchema,
      "POST",
      { confirmationId },
      signal
    )
  }

  getFilesystemRoots() {
    return this.request("/filesystem/roots", filesystemRootsResponseSchema)
  }

  getDirectories(path: string, limit: number) {
    const query = new URLSearchParams({ path, limit: String(limit) })
    return this.request(
      `/filesystem/directories?${query}`,
      directoryListingResponseSchema
    )
  }

  validateDirectory(path: string) {
    return this.request(
      "/filesystem/validate",
      directoryValidationResponseSchema,
      "POST",
      { path }
    )
  }
}
