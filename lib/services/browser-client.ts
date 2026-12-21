import type { z } from "zod"

import { errorEnvelopeSchema } from "../contracts/api"
import {
  serviceListResponseSchema,
  serviceRemovalResponseSchema,
  serviceResponseSchema,
  type ServiceCreateInput,
  type ServiceUpdateInput,
} from "../contracts/services"

export class ServiceApiError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = "ServiceApiError"
  }
}

export async function requestService<T>(
  url: string,
  schema: z.ZodType<T>,
  init: RequestInit = {}
): Promise<T> {
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(init.body
        ? { "Content-Type": "application/json", "X-DevStation-CSRF": "1" }
        : {}),
      ...init.headers,
    },
  })
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new ServiceApiError(
      "INVALID_RESPONSE",
      "Local Station returned an invalid response."
    )
  }
  if (!response.ok) {
    const parsed = errorEnvelopeSchema.safeParse(body)
    throw new ServiceApiError(
      parsed.success ? parsed.data.error.code : "REQUEST_FAILED",
      parsed.success ? parsed.data.error.message : "The request failed."
    )
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success)
    throw new ServiceApiError(
      "INVALID_RESPONSE",
      "Local Station returned an invalid response."
    )
  return parsed.data
}

export const serviceKeys = {
  all: (projectId: string) => ["projects", projectId, "services"] as const,
  detail: (projectId: string, serviceId: string) =>
    ["projects", projectId, "services", serviceId] as const,
}

export async function fetchServices(projectId: string, signal?: AbortSignal) {
  return (
    await requestService(
      `/api/projects/${encodeURIComponent(projectId)}/services`,
      serviceListResponseSchema,
      { signal }
    )
  ).data.services
}
export async function fetchService(
  projectId: string,
  serviceId: string,
  signal?: AbortSignal
) {
  return (
    await requestService(
      `/api/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}`,
      serviceResponseSchema,
      { signal }
    )
  ).data
}
export async function createService(
  projectId: string,
  input: ServiceCreateInput
) {
  return (
    await requestService(
      `/api/projects/${encodeURIComponent(projectId)}/services`,
      serviceResponseSchema,
      { method: "POST", body: JSON.stringify(input) }
    )
  ).data
}
export async function updateService(
  projectId: string,
  serviceId: string,
  input: ServiceUpdateInput
) {
  return (
    await requestService(
      `/api/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}`,
      serviceResponseSchema,
      { method: "PATCH", body: JSON.stringify(input) }
    )
  ).data
}
export async function removeService(projectId: string, serviceId: string) {
  return (
    await requestService(
      `/api/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}`,
      serviceRemovalResponseSchema,
      { method: "DELETE", body: JSON.stringify({}) }
    )
  ).data
}
