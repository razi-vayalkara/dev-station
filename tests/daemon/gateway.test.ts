import assert from "node:assert/strict"
import { test } from "node:test"

import {
  getDaemonStatus,
  handleDaemonStatusRequest,
} from "../../lib/daemon/gateway.js"
import type { DaemonFetch } from "../../lib/daemon/client.js"
import type { Environment } from "../../daemon/src/config/environment.js"

const TOKEN = "a".repeat(43)
const environment: Environment = {
  DAEMON_HOST: "127.0.0.1",
  DAEMON_PORT: "7701",
  DAEMON_URL: "http://127.0.0.1:7701",
  DAEMON_AUTH_TOKEN: TOKEN,
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

const live = { ok: true, data: { status: "live", version: "0.0.1" } }
const ready = {
  ok: true,
  data: { status: "ready", database: { status: "available", latencyMs: 1 } },
}
const system = {
  ok: true,
  data: { version: "0.0.1", platform: "win32", uptimeSeconds: 10 },
}

test("returns not configured when server-only settings are missing", async () => {
  const status = await getDaemonStatus({})
  assert.equal(status.state, "not_configured")
})

test("derives connected from authenticated live and ready responses", async () => {
  const requests: Array<{ url: string; authorization: string | null }> = []
  const fetcher: DaemonFetch = async (input, init) => {
    const url = String(input)
    requests.push({
      url,
      authorization: new Headers(init?.headers).get("authorization"),
    })
    if (url.endsWith("/health/live")) return json(live)
    if (url.endsWith("/health/ready")) return json(ready)
    return json(system)
  }

  const status = await getDaemonStatus(environment, fetcher)
  assert.equal(status.state, "connected")
  assert.equal(status.platform, "win32")
  assert.ok(requests.every((request) => request.authorization === `Bearer ${TOKEN}`))
})

test("derives degraded from a reachable daemon with unavailable database", async () => {
  const fetcher: DaemonFetch = async (input) => {
    const url = String(input)
    if (url.endsWith("/health/live")) return json(live)
    if (url.endsWith("/health/ready")) {
      return json(
        {
          ok: false,
          error: { code: "DATABASE_UNAVAILABLE", message: "internal detail ignored" },
        },
        503
      )
    }
    return json(system)
  }

  const status = await getDaemonStatus(environment, fetcher)
  assert.equal(status.state, "degraded")
  assert.doesNotMatch(status.message, /internal detail/)
})

test("derives disconnected and sanitizes network failures", async () => {
  const status = await getDaemonStatus(environment, async () => {
    throw new Error("connect ECONNREFUSED with sensitive path")
  })
  assert.equal(status.state, "disconnected")
  assert.doesNotMatch(status.message, /ECONNREFUSED|sensitive path/)
})

test("treats invalid upstream contracts as disconnected", async () => {
  const status = await getDaemonStatus(environment, async () => json({ secret: "leak" }))
  assert.equal(status.state, "disconnected")
  assert.doesNotMatch(status.message, /secret|leak/)
})

test("gateway rejects cross-origin and parameterized target requests", async () => {
  const crossOrigin = await handleDaemonStatusRequest(
    new Request("http://127.0.0.1:7700/api/daemon/status", {
      headers: { Host: "127.0.0.1:7700", Origin: "http://malicious.example" },
    })
  )
  const parameterized = await handleDaemonStatusRequest(
    new Request("http://127.0.0.1:7700/api/daemon/status?target=/system/info", {
      headers: { Host: "127.0.0.1:7700" },
    })
  )

  assert.equal(crossOrigin.status, 403)
  assert.equal(parameterized.status, 400)
})

test("gateway returns a no-store envelope without exposing credentials", async () => {
  const response = await handleDaemonStatusRequest(
    new Request("http://127.0.0.1:7700/api/daemon/status", {
      headers: { Host: "127.0.0.1:7700" },
    }),
    {}
  )
  const serialized = JSON.stringify(await response.json())
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.doesNotMatch(serialized, /DAEMON_AUTH_TOKEN|Bearer/)
})

test("gateway rejects a missing Host header", async () => {
  const response = await handleDaemonStatusRequest(
    new Request("http://127.0.0.1:7700/api/daemon/status")
  )
  assert.equal(response.status, 400)
})
