import type { z } from "zod"
import { FOLDER_PICKER_LIFETIME_MS, FOLDER_PICKER_ROUTE, folderPickerResponseSchema, type FolderPickerRequest } from "../contracts/folder-picker.ts"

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
  portInventoryResponseSchema,
  portTerminationResponseSchema,
} from "../contracts/ports.ts"
import { terminalListResponseSchema, terminalRemovalResponseSchema, terminalResponseSchema, type TerminalCreateInput } from "../contracts/terminals.ts"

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

export class DaemonClient {
  constructor(
    private readonly config: DaemonConfig,
    private readonly fetchImplementation: DaemonFetch = fetch
  ) {}

  private async request<T>(
    path: string,
    schema: z.ZodType<T>,
    method: "GET" | "POST" | "PATCH" | "DELETE" = "GET",
    requestBody?: unknown,
    requestSignal?: AbortSignal,
    timeoutMs = this.config.requestTimeoutMs
  ): Promise<T> {
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout

    let response: Response
    try {
      response = await this.fetchImplementation(new URL(path, this.config.url), {
        method,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${this.config.authToken}`,
          Host: this.config.expectedHost,
          ...(requestBody === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: requestBody === undefined ? undefined : JSON.stringify(requestBody),
        cache: "no-store",
        redirect: "error",
        signal,
      })
    } catch {
      throw new DaemonClientError("unreachable", "The daemon could not be reached.")
    }

    let body: unknown
    try {
      body = await response.json()
    } catch {
      if (signal.aborted) throw new DaemonClientError("unreachable", "The daemon request exceeded its deadline.")
      throw new DaemonClientError("invalid_response", "The daemon returned invalid JSON.")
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

  getTerminals(signal?: AbortSignal) { return this.request("/terminals", terminalListResponseSchema, "GET", undefined, signal) }
  createTerminal(input: TerminalCreateInput, signal?: AbortSignal) { return this.request("/terminals", terminalResponseSchema, "POST", input, signal) }
  getTerminal(id: string, signal?: AbortSignal) { return this.request(`/terminals/${encodeURIComponent(id)}`, terminalResponseSchema, "GET", undefined, signal) }
  renameTerminal(id: string, name: string, signal?: AbortSignal) { return this.request(`/terminals/${encodeURIComponent(id)}`, terminalResponseSchema, "PATCH", { name }, signal) }
  terminateTerminal(id: string, signal?: AbortSignal) { return this.request(`/terminals/${encodeURIComponent(id)}`, terminalRemovalResponseSchema, "DELETE", undefined, signal) }

  getLiveness() {
    return this.request("/health/live", livenessResponseSchema)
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
    return this.request(FOLDER_PICKER_ROUTE, folderPickerResponseSchema, "POST", input, signal,
      FOLDER_PICKER_LIFETIME_MS + this.config.requestTimeoutMs)
  }

  getProjects() {
    return this.request("/projects", projectListResponseSchema)
  }

  createProject(input: ProjectCreateInput) {
    return this.request("/projects", projectResponseSchema, "POST", input)
  }

  getProject(id: string) {
    return this.request(`/projects/${encodeURIComponent(id)}`, projectResponseSchema)
  }

  updateProject(id: string, input: ProjectUpdateInput) {
    return this.request(`/projects/${encodeURIComponent(id)}`, projectResponseSchema, "PATCH", input)
  }

  removeProject(id: string) {
    return this.request(`/projects/${encodeURIComponent(id)}`, projectRemovalResponseSchema, "DELETE")
  }

  getServices(projectId: string) {
    return this.request(`/projects/${encodeURIComponent(projectId)}/services`, serviceListResponseSchema)
  }

  createService(projectId: string, input: ServiceCreateInput) {
    return this.request(`/projects/${encodeURIComponent(projectId)}/services`, serviceResponseSchema, "POST", input)
  }

  getService(projectId: string, serviceId: string) {
    return this.request(`/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}`, serviceResponseSchema)
  }

  updateService(projectId: string, serviceId: string, input: ServiceUpdateInput) {
    return this.request(`/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}`, serviceResponseSchema, "PATCH", input)
  }

  removeService(projectId: string, serviceId: string) {
    return this.request(`/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}`, serviceRemovalResponseSchema, "DELETE")
  }

  getServiceRuntimes(projectId: string) {
    return this.request(`/projects/${encodeURIComponent(projectId)}/services/runtime`, serviceRuntimeListResponseSchema)
  }

  getServiceRuntime(projectId: string, serviceId: string) {
    return this.request(`/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}/runtime`, serviceRuntimeResponseSchema)
  }

  operateService(projectId: string, serviceId: string, operation: "start" | "stop" | "restart") {
    return this.request(`/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}/${operation}`, serviceRuntimeResponseSchema, "POST")
  }

  operateProject(projectId: string, operation: "start" | "stop") {
    return this.request(`/projects/${encodeURIComponent(projectId)}/${operation}`, projectRuntimeOperationResponseSchema, "POST")
  }

  getPortInventory(signal?: AbortSignal) {
    return this.request("/ports", portInventoryResponseSchema, "GET", undefined, signal)
  }

  inspectPort(port: number, signal?: AbortSignal) {
    return this.request(`/ports/inspect/${port}`, portInspectionResponseSchema, "GET", undefined, signal)
  }

  terminatePort(confirmationId: string, signal?: AbortSignal) {
    return this.request("/ports/terminate", portTerminationResponseSchema, "POST", { confirmationId }, signal)
  }

  getFilesystemRoots() {
    return this.request("/filesystem/roots", filesystemRootsResponseSchema)
  }

  getDirectories(path: string, limit: number) {
    const query = new URLSearchParams({ path, limit: String(limit) })
    return this.request(`/filesystem/directories?${query}`, directoryListingResponseSchema)
  }

  validateDirectory(path: string) {
    return this.request("/filesystem/validate", directoryValidationResponseSchema, "POST", { path })
  }
}
