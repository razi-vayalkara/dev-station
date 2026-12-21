import type { z } from "zod"

import { errorEnvelopeSchema } from "../contracts/api"
import {
  developmentPortResponseSchema,
  openPortBrowserResponseSchema,
  portInspectionResponseSchema,
  portInventoryResponseSchema,
  portTerminationResponseSchema,
} from "../contracts/ports"

export class PortApiError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = "PortApiError"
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
      ...(init.method === "POST"
        ? { "Content-Type": "application/json", "X-DevStation-CSRF": "1" }
        : {}),
      ...init.headers,
    },
  })
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new PortApiError(
      "INVALID_RESPONSE",
      "Local Station returned an invalid response."
    )
  }
  if (!response.ok) {
    const parsed = errorEnvelopeSchema.safeParse(body)
    throw new PortApiError(
      parsed.success ? parsed.data.error.code : "REQUEST_FAILED",
      parsed.success ? parsed.data.error.message : "The request failed."
    )
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success)
    throw new PortApiError(
      "INVALID_RESPONSE",
      "Local Station returned an invalid response."
    )
  return parsed.data
}

export const portKeys = {
  all: ["ports"] as const,
  inventory: ["ports", "inventory"] as const,
  development: (port?: number) =>
    ["ports", "development", port ?? "running"] as const,
  inspection: (port: number) => ["ports", "inspection", port] as const,
}

export async function fetchDevelopmentPorts(
  port?: number,
  signal?: AbortSignal
) {
  const path =
    port === undefined
      ? "/api/ports/development"
      : `/api/ports/development/${port}`
  return (await request(path, developmentPortResponseSchema, { signal })).data
}

export async function fetchPortInventory(signal?: AbortSignal) {
  return (await request("/api/ports", portInventoryResponseSchema, { signal }))
    .data
}

export async function inspectPort(port: number, signal?: AbortSignal) {
  return (
    await request(`/api/ports/${port}`, portInspectionResponseSchema, {
      signal,
    })
  ).data
}

export async function openPortBrowser(listenerId: string) {
  return request("/api/ports/open-browser", openPortBrowserResponseSchema, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ listenerId }),
  })
}

export async function terminatePort(confirmationId: string) {
  return (
    await request("/api/ports/terminate", portTerminationResponseSchema, {
      method: "POST",
      body: JSON.stringify({ confirmationId }),
    })
  ).data
}
