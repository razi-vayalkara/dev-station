import {
  directoryDiscoveryResponseSchema,
  discoveryResponseSchema,
  type DiscoveredRunInput,
} from "../contracts/discovery.ts"
import { terminalResponseSchema } from "../contracts/terminals.ts"
import { errorEnvelopeSchema } from "../contracts/api.ts"
import { requestService, ServiceApiError } from "./browser-client.ts"

export async function runDiscoveredCommand(
  projectId: string,
  serviceId: string,
  input: DiscoveredRunInput
) {
  const { data } = await requestService(
    `/api/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}/discovery/run`,
    terminalResponseSchema,
    { method: "POST", body: JSON.stringify(input) }
  )
  return data
}

export async function fetchDirectoryDiscovery(
  projectId: string,
  workingDirectory: string,
  signal: AbortSignal
) {
  const { data } = await requestService(
    `/api/projects/${encodeURIComponent(projectId)}/services/discovery`,
    directoryDiscoveryResponseSchema,
    { method: "POST", body: JSON.stringify({ workingDirectory }), signal }
  )
  if (
    data.projectId !== projectId.toLowerCase() ||
    data.workingDirectory !== workingDirectory
  )
    throw new ServiceApiError(
      "STALE_DISCOVERY",
      "The discovery result belongs to a different directory."
    )
  return data
}

export const discoveryKey = (
  projectId: string,
  serviceId: string,
  projectRevision: string,
  serviceRevision: string
) =>
  [
    "service-discovery",
    projectId.toLowerCase(),
    serviceId.toLowerCase(),
    projectRevision,
    serviceRevision,
  ] as const

export async function fetchDiscovery(
  projectId: string,
  serviceId: string,
  projectRevision: string,
  serviceRevision: string,
  signal?: AbortSignal
) {
  const ids = discoveryKey(
    projectId,
    serviceId,
    projectRevision,
    serviceRevision
  )
  const response = await fetch(
    "/api/projects/" +
      encodeURIComponent(ids[1]) +
      "/services/" +
      encodeURIComponent(ids[2]) +
      "/discovery",
    {
      cache: "no-store",
      signal,
    }
  )
  const body: unknown = await response.json()
  if (!response.ok) {
    const error = errorEnvelopeSchema.safeParse(body)
    throw new ServiceApiError(
      error.success ? error.data.error.code : "DISCOVERY_UNAVAILABLE",
      error.success ? error.data.error.message : "Discovery is unavailable."
    )
  }
  const result = discoveryResponseSchema.parse(body).data
  if (
    result.projectId !== ids[1] ||
    result.serviceId !== ids[2] ||
    result.projectRevision !== projectRevision ||
    result.serviceRevision !== serviceRevision
  ) {
    throw new ServiceApiError(
      "STALE_DISCOVERY",
      "Service configuration changed. Refresh to scan the current directory."
    )
  }
  return result
}
