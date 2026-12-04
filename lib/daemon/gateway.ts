import type { DaemonStatusData } from "../contracts/daemon.ts"
import { readBuildIdentity } from "../build-identity.ts"
import {
  DaemonConfigurationError,
  type Environment,
  validateDaemonEnvironment,
} from "../../daemon/src/config/environment.ts"
import { DaemonClient, DaemonClientError, type DaemonFetch } from "./client.ts"

function observedAt(): string {
  return new Date().toISOString()
}

async function getSafeSystemInfo(client: DaemonClient) {
  try {
    return (await client.getSystemInfo()).data
  } catch {
    return undefined
  }
}

async function getSafeDiagnostics(client: DaemonClient) {
  try {
    return (await client.getRuntimeDiagnostics()).data
  } catch {
    return undefined
  }
}

function webRuntime() {
  return {
    status: "available" as const,
    nodeVersion: process.version,
    platform: process.platform,
    architecture: process.arch,
    uptimeSeconds: Math.max(0, Math.round(process.uptime() * 10) / 10),
    build: readBuildIdentity(),
  }
}

export async function getDaemonStatus(
  environment: Environment = process.env,
  fetchImplementation: DaemonFetch = fetch
): Promise<DaemonStatusData> {
  let config
  try {
    config = validateDaemonEnvironment(environment)
  } catch (error) {
    if (!(error instanceof DaemonConfigurationError)) throw error
    return {
      state: "not_configured",
      message: "Daemon connection is not configured.",
      observedAt: observedAt(),
      webRuntime: webRuntime(),
    }
  }

  const client = new DaemonClient(config, fetchImplementation)

  try {
    const liveness = await client.getLiveness()
    try {
      await client.getReadiness()
    } catch (error) {
      if (
        error instanceof DaemonClientError &&
        error.upstreamCode === "DATABASE_UNAVAILABLE"
      ) {
        const info = await getSafeSystemInfo(client)
        const diagnostics = await getSafeDiagnostics(client)
        return {
          state: "degraded",
          message: "Daemon is reachable, but its database is unavailable.",
          observedAt: observedAt(),
          version: info?.version ?? liveness.data.version,
          platform: info?.platform,
          uptimeSeconds: info?.uptimeSeconds,
          connection: { host: config.host, port: config.port, managedBy: "environment" },
          diagnostics,
          webRuntime: webRuntime(),
        }
      }
      throw error
    }

    const info = await getSafeSystemInfo(client)
    const diagnostics = await getSafeDiagnostics(client)
    return {
      state: "connected",
      message: "Daemon and database are ready.",
      observedAt: observedAt(),
      version: info?.version ?? liveness.data.version,
      platform: info?.platform,
      uptimeSeconds: info?.uptimeSeconds,
      connection: { host: config.host, port: config.port, managedBy: "environment" },
      diagnostics,
      webRuntime: webRuntime(),
    }
  } catch {
    return {
      state: "disconnected",
      message: "Daemon is unreachable or rejected the gateway connection.",
      observedAt: observedAt(),
      connection: { host: config.host, port: config.port, managedBy: "environment" },
      webRuntime: webRuntime(),
    }
  }
}

function gatewayError(code: string, message: string, status: number) {
  return Response.json(
    { ok: false, error: { code, message } },
    { status, headers: { "Cache-Control": "no-store" } }
  )
}

export async function handleDaemonStatusRequest(
  request: Request,
  environment: Environment = process.env,
  fetchImplementation: DaemonFetch = fetch
): Promise<Response> {
  const requestUrl = new URL(request.url)
  const host = request.headers.get("host")
  const origin = request.headers.get("origin")

  if (!host || !/^(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(host)) {
    return gatewayError("INVALID_HOST", "The request Host is not allowed.", 400)
  }

  if (origin && origin !== `${requestUrl.protocol}//${host ?? requestUrl.host}`) {
    return gatewayError("ORIGIN_NOT_ALLOWED", "The request origin is not allowed.", 403)
  }

  if (requestUrl.search) {
    return gatewayError("INVALID_REQUEST", "Gateway query parameters are not supported.", 400)
  }

  const status = await getDaemonStatus(environment, fetchImplementation)
  return Response.json(
    { ok: true, data: status },
    { headers: { "Cache-Control": "no-store" } }
  )
}
