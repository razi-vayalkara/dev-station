import type { z } from "zod"

import { errorEnvelopeSchema } from "../contracts/api.ts"
import {
  livenessResponseSchema,
  readinessResponseSchema,
  systemInfoResponseSchema,
} from "../contracts/daemon.ts"
import type { DaemonConfig } from "../../daemon/src/config/environment.ts"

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

  private async request<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.config.requestTimeoutMs)

    let response: Response
    try {
      response = await this.fetchImplementation(new URL(path, this.config.url), {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${this.config.authToken}`,
          Host: this.config.expectedHost,
        },
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
      })
    } catch {
      throw new DaemonClientError("unreachable", "The daemon could not be reached.")
    } finally {
      clearTimeout(timer)
    }

    let body: unknown
    try {
      body = await response.json()
    } catch {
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

  getLiveness() {
    return this.request("/health/live", livenessResponseSchema)
  }

  getReadiness() {
    return this.request("/health/ready", readinessResponseSchema)
  }

  getSystemInfo() {
    return this.request("/system/info", systemInfoResponseSchema)
  }
}
