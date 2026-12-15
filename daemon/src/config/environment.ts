import { z } from "zod"
import packageMetadata from "../../../package.json" with { type: "json" }

export const DEFAULT_DAEMON_HOST = "127.0.0.1"
export const DEFAULT_DAEMON_PORT = 7701
export const DEFAULT_REQUEST_TIMEOUT_MS = 5_000
export const DEFAULT_DATABASE_TIMEOUT_MS = 1_500
export const DAEMON_VERSION = packageMetadata.version
export type Environment = Readonly<Record<string, string | undefined>>

const loopbackHostSchema = z.enum(["127.0.0.1", "::1"])
const portSchema = z.coerce
  .number()
  .int("DAEMON_PORT must be an integer.")
  .min(1, "DAEMON_PORT must be between 1 and 65535.")
  .max(65_535, "DAEMON_PORT must be between 1 and 65535.")
const webPortSchema = z.coerce
  .number()
  .int("DEVSTATION_WEB_PORT must be an integer.")
  .min(1, "DEVSTATION_WEB_PORT must be between 1 and 65535.")
  .max(65_535, "DEVSTATION_WEB_PORT must be between 1 and 65535.")

const tokenSchema = z
  .string({ error: "DAEMON_AUTH_TOKEN is required." })
  .min(43, "DAEMON_AUTH_TOKEN must contain at least 256 bits of base64url entropy.")
  .max(128, "DAEMON_AUTH_TOKEN is unexpectedly long.")
  .regex(/^[A-Za-z0-9_-]+$/, "DAEMON_AUTH_TOKEN must use base64url characters only.")

export interface DaemonConfig {
  host: "127.0.0.1" | "::1"
  port: number
  authToken: string
  url: URL
  expectedHost: string
  requestTimeoutMs: number
  databaseTimeoutMs: number
  webPort?: number
}

export class DaemonConfigurationError extends Error {
  readonly issues: string[]

  constructor(issues: string[]) {
    super(issues.join(" "))
    this.name = "DaemonConfigurationError"
    this.issues = issues
  }
}

function parseDaemonUrl(value: string | undefined, host: string, port: number): URL {
  if (!value) {
    throw new DaemonConfigurationError(["DAEMON_URL is required."])
  }

  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new DaemonConfigurationError(["DAEMON_URL must be a valid absolute URL."])
  }

  const effectivePort = url.port ? Number(url.port) : 80
  const issues: string[] = []

  if (url.protocol !== "http:") issues.push("DAEMON_URL must use http: for the local loopback transport.")
  if (url.hostname !== host) issues.push("DAEMON_URL hostname must match DAEMON_HOST.")
  if (effectivePort !== port) issues.push("DAEMON_URL port must match DAEMON_PORT.")
  if (url.username || url.password) issues.push("DAEMON_URL must not contain credentials.")
  if (url.pathname !== "/" || url.search || url.hash) {
    issues.push("DAEMON_URL must not contain a path, query, or fragment.")
  }

  if (issues.length) throw new DaemonConfigurationError(issues)
  return url
}

export function validateDaemonEnvironment(
  environment: Environment = process.env
): DaemonConfig {
  const parsed = z
    .object({
      host: loopbackHostSchema.default(DEFAULT_DAEMON_HOST),
      port: portSchema.default(DEFAULT_DAEMON_PORT),
      authToken: tokenSchema,
      webPort: webPortSchema.default(7700),
    })
    .safeParse({
      host: environment.DAEMON_HOST || undefined,
      port: environment.DAEMON_PORT || undefined,
      authToken: environment.DAEMON_AUTH_TOKEN,
      webPort: environment.DEVSTATION_WEB_PORT || undefined,
    })

  if (!parsed.success) {
    throw new DaemonConfigurationError(parsed.error.issues.map((issue) => issue.message))
  }

  const url = parseDaemonUrl(environment.DAEMON_URL, parsed.data.host, parsed.data.port)

  return {
    ...parsed.data,
    url,
    expectedHost: url.host,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    databaseTimeoutMs: DEFAULT_DATABASE_TIMEOUT_MS,
  }
}
