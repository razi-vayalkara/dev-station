import type { z } from "zod"
import type { ServiceEnvironment } from "../contracts/service-environments"

import { errorEnvelopeSchema } from "../contracts/api"
import {
  projectRuntimeOperationResponseSchema,
  serviceRuntimeListResponseSchema,
  serviceRuntimeResponseSchema,
} from "../contracts/runtime"

export class RuntimeApiError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = "RuntimeApiError"
  }
}

async function request<T>(
  url: string,
  schema: z.ZodType<T>,
  init: RequestInit = {}
): Promise<T> {
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(init.method === "POST" ? { "X-DevStation-CSRF": "1" } : {}),
      ...init.headers,
    },
  })
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new RuntimeApiError(
      "INVALID_RESPONSE",
      "Local Station returned an invalid response."
    )
  }
  if (!response.ok) {
    const parsed = errorEnvelopeSchema.safeParse(body)
    throw new RuntimeApiError(
      parsed.success ? parsed.data.error.code : "REQUEST_FAILED",
      parsed.success ? parsed.data.error.message : "The request failed."
    )
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success)
    throw new RuntimeApiError(
      "INVALID_RESPONSE",
      "Local Station returned an invalid response."
    )
  return parsed.data
}

export const runtimeKeys = {
  project: (projectId: string) =>
    ["projects", projectId, "services", "runtime"] as const,
}
export async function fetchProjectRuntime(
  projectId: string,
  signal?: AbortSignal
) {
  return (
    await request(
      `/api/projects/${encodeURIComponent(projectId)}/services/runtime`,
      serviceRuntimeListResponseSchema,
      { signal }
    )
  ).data
}
export async function operateService(
  projectId: string,
  serviceId: string,
  operation: "start" | "stop" | "restart",
  environment?: ServiceEnvironment
) {
  return (
    await request(
      `/api/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}/${operation}`,
      serviceRuntimeResponseSchema,
      {
        method: "POST",
        ...(operation === "start" && environment
          ? {
              body: JSON.stringify({ environment }),
              headers: { "Content-Type": "application/json" },
            }
          : {}),
      }
    )
  ).data
}
export async function operateProject(
  projectId: string,
  operation: "start" | "stop",
  environment?: ServiceEnvironment
) {
  return (
    await request(
      `/api/projects/${encodeURIComponent(projectId)}/${operation}`,
      projectRuntimeOperationResponseSchema,
      {
        method: "POST",
        ...(operation === "start" && environment
          ? {
              body: JSON.stringify({ environment }),
              headers: { "Content-Type": "application/json" },
            }
          : {}),
      }
    )
  ).data
}
