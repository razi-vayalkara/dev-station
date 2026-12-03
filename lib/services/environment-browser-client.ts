"use client"

import {
  environmentProfileResponseSchema,
  environmentRevealResponseSchema,
  type ServiceEnvironment,
} from "../contracts/service-environments.ts"
import { errorEnvelopeSchema } from "../contracts/api.ts"

export class EnvironmentApiError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

function path(
  projectId: string,
  serviceId: string,
  environment: ServiceEnvironment
) {
  return `/api/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}/environments/${environment}`
}

async function request<T>(
  url: string,
  schema: { safeParse: (value: unknown) => { success: boolean; data?: T } },
  init: RequestInit = {}
): Promise<T> {
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(init.method ? { "X-DevStation-CSRF": "1" } : {}),
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  })
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const parsed = errorEnvelopeSchema.safeParse(body)
    throw new EnvironmentApiError(
      parsed.success ? parsed.data.error.code : "REQUEST_FAILED",
      parsed.success
        ? parsed.data.error.message
        : "The environment request failed."
    )
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success || !parsed.data)
    throw new EnvironmentApiError(
      "INVALID_RESPONSE",
      "The environment response was invalid."
    )
  return parsed.data
}

export async function fetchEnvironment(
  projectId: string,
  serviceId: string,
  environment: ServiceEnvironment
) {
  return (
    await request(
      path(projectId, serviceId, environment),
      environmentProfileResponseSchema
    )
  ).data
}
export async function saveEnvironment(
  projectId: string,
  serviceId: string,
  environment: ServiceEnvironment,
  input: unknown
) {
  return (
    await request(
      path(projectId, serviceId, environment),
      environmentProfileResponseSchema,
      { method: "PUT", body: JSON.stringify(input) }
    )
  ).data
}
export async function revealEnvironmentValue(
  projectId: string,
  serviceId: string,
  environment: ServiceEnvironment,
  rowId: string
) {
  return (
    await request(
      `${path(projectId, serviceId, environment)}/${encodeURIComponent(rowId)}/reveal`,
      environmentRevealResponseSchema,
      { method: "POST" }
    )
  ).data.value
}
export async function lockEnvironmentRow(
  projectId: string,
  serviceId: string,
  environment: ServiceEnvironment,
  rowId: string,
  locked: boolean,
  revision: number
) {
  return (
    await request(
      `${path(projectId, serviceId, environment)}/${encodeURIComponent(rowId)}/lock`,
      environmentProfileResponseSchema,
      { method: "POST", body: JSON.stringify({ locked, revision }) }
    )
  ).data
}
