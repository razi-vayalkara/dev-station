import assert from "node:assert/strict"
import { test } from "node:test"

import { createDaemonApp } from "../../daemon/src/app.js"
import type { DaemonConfig } from "../../daemon/src/config/environment.js"
import {
  createDatabaseReadinessCheck,
  type ReadinessResult,
} from "../../daemon/src/services/readiness.js"
import { errorEnvelopeSchema } from "../../lib/contracts/api.js"
import {
  livenessResponseSchema,
  readinessResponseSchema,
  runtimeDiagnosticsResponseSchema,
  systemInfoResponseSchema,
} from "../../lib/contracts/daemon.js"

const TOKEN = "a".repeat(43)
const config: DaemonConfig = {
  host: "127.0.0.1",
  port: 7701,
  authToken: TOKEN,
  url: new URL("http://127.0.0.1:7701"),
  expectedHost: "127.0.0.1:7701",
  requestTimeoutMs: 500,
  databaseTimeoutMs: 50,
}

function requestHeaders(overrides: Record<string, string> = {}) {
  return {
    Host: config.expectedHost,
    Authorization: `Bearer ${TOKEN}`,
    ...overrides,
  }
}

function appWithReadiness(result: ReadinessResult) {
  return createDaemonApp(config, {
    checkReadiness: async () => result,
    platform: () => "win32",
    uptime: () => 12.34,
  })
}

test("rejects missing credentials", async () => {
  const response = await appWithReadiness({ ready: true, latencyMs: 1 }).request(
    "/health/live",
    { headers: { Host: config.expectedHost } }
  )
  assert.equal(response.status, 401)
  assert.equal(errorEnvelopeSchema.parse(await response.json()).error.code, "UNAUTHORIZED")
})

test("rejects invalid credentials", async () => {
  const response = await appWithReadiness({ ready: true, latencyMs: 1 }).request(
    "/health/live",
    { headers: requestHeaders({ Authorization: "Bearer invalid" }) }
  )
  assert.equal(response.status, 401)
})

test("accepts valid credentials and returns liveness contract", async () => {
  const response = await appWithReadiness({ ready: true, latencyMs: 1 }).request(
    "/health/live",
    { headers: requestHeaders() }
  )
  assert.equal(response.status, 200)
  assert.equal(livenessResponseSchema.parse(await response.json()).data.status, "live")
  assert.equal(response.headers.get("cache-control"), "no-store")
})

test("rejects browser origins", async () => {
  const response = await appWithReadiness({ ready: true, latencyMs: 1 }).request(
    "/health/live",
    { headers: requestHeaders({ Origin: "http://127.0.0.1:7700" }) }
  )
  assert.equal(response.status, 403)
  assert.equal(
    errorEnvelopeSchema.parse(await response.json()).error.code,
    "ORIGIN_NOT_ALLOWED"
  )
})

test("rejects unexpected Host values", async () => {
  const response = await appWithReadiness({ ready: true, latencyMs: 1 }).request(
    "/health/live",
    { headers: requestHeaders({ Host: "localhost:7701" }) }
  )
  assert.equal(response.status, 400)
  assert.equal(errorEnvelopeSchema.parse(await response.json()).error.code, "INVALID_HOST")
})

test("reports successful readiness", async () => {
  const response = await appWithReadiness({ ready: true, latencyMs: 2.4 }).request(
    "/health/ready",
    { headers: requestHeaders() }
  )
  assert.equal(response.status, 200)
  assert.equal(
    readinessResponseSchema.parse(await response.json()).data.database.status,
    "available"
  )
})

test("reports database unavailability without affecting liveness", async () => {
  const app = appWithReadiness({ ready: false, latencyMs: 3, reason: "unavailable" })
  const readyResponse = await app.request("/health/ready", { headers: requestHeaders() })
  const liveResponse = await app.request("/health/live", { headers: requestHeaders() })

  assert.equal(readyResponse.status, 503)
  assert.equal(
    errorEnvelopeSchema.parse(await readyResponse.json()).error.code,
    "DATABASE_UNAVAILABLE"
  )
  assert.equal(liveResponse.status, 200)
})

test("bounds database readiness checks", async () => {
  const startedAt = performance.now()
  const result = await createDatabaseReadinessCheck(
    () => new Promise(() => undefined),
    15
  )()
  assert.equal(result.ready, false)
  assert.equal(result.reason, "timeout")
  assert.ok(performance.now() - startedAt < 250)
})

test("shares one probe before and after its deadline and retries after it settles", async () => {
  const pending = Promise.withResolvers<void>()
  let calls = 0
  const check = createDatabaseReadinessCheck(() => {
    calls += 1
    return calls === 1 ? pending.promise : Promise.resolve()
  }, 15)

  const first = check()
  assert.strictEqual(check(), first)
  assert.equal((await first).reason, "timeout")
  for (let request = 0; request < 25; request += 1) {
    assert.strictEqual(check(), first)
  }
  assert.equal(calls, 1)
  pending.reject(new Error("Database connection lost"))
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal((await check()).ready, true)
  assert.equal(calls, 2)
})

test("keeps liveness available while a readiness probe is pending", async () => {
  const pending = Promise.withResolvers<void>()
  const check = createDatabaseReadinessCheck(() => pending.promise, 100)
  const app = createDaemonApp(config, { checkReadiness: check })
  const ready = app.request("/health/ready", { headers: requestHeaders() })
  try {
    const live = await app.request("/health/live", { headers: requestHeaders() })
    assert.equal(live.status, 200)
    assert.equal((await ready).status, 503)
  } finally {
    pending.resolve()
  }
})

test("returns only safe system information", async () => {
  const response = await appWithReadiness({ ready: true, latencyMs: 1 }).request(
    "/system/info",
    { headers: requestHeaders() }
  )
  const body = systemInfoResponseSchema.parse(await response.json())
  assert.deepEqual(Object.keys(body.data).sort(), ["platform", "uptimeSeconds", "version"])
  assert.equal(body.data.platform, "win32")
  assert.equal(body.data.uptimeSeconds, 12.3)
})

test("returns bounded authoritative runtime diagnostics", async () => {
  const instanceId = "2dd250d7-0fe1-4f27-915c-287794b65d13"
  const response = await createDaemonApp(config, {
    checkReadiness: async () => ({ ready: true, latencyMs: 1 }),
    instanceId,
    nodeVersion: () => "v24.0.0",
    architecture: () => "x64",
  }).request("/system/diagnostics", { headers: requestHeaders() })
  const body = runtimeDiagnosticsResponseSchema.parse(await response.json())

  assert.deepEqual(body.data, {
    instanceId,
    nodeVersion: "v24.0.0",
    architecture: "x64",
    activeManagedServices: 0,
    activeTerminalSessions: 0,
  })
  assert.doesNotMatch(JSON.stringify(body), /token|password|environment/i)
})

test("uses stable error envelopes for unknown routes and unsupported methods", async () => {
  const app = appWithReadiness({ ready: true, latencyMs: 1 })
  const unknown = await app.request("/missing", { headers: requestHeaders() })
  const method = await app.request("/health/live", {
    method: "POST",
    headers: requestHeaders(),
  })

  assert.equal(unknown.status, 404)
  assert.equal(errorEnvelopeSchema.parse(await unknown.json()).error.code, "NOT_FOUND")
  assert.equal(method.status, 405)
  assert.equal(
    errorEnvelopeSchema.parse(await method.json()).error.code,
    "METHOD_NOT_ALLOWED"
  )
  assert.equal(method.headers.get("allow"), "GET")
})

test("sanitizes unexpected internal errors", async () => {
  const app = createDaemonApp(config, {
    checkReadiness: async () => {
      throw new Error("secret database detail")
    },
  })
  const response = await app.request("/health/ready", { headers: requestHeaders() })
  const body = errorEnvelopeSchema.parse(await response.json())
  assert.equal(response.status, 500)
  assert.equal(body.error.code, "INTERNAL_ERROR")
  assert.doesNotMatch(JSON.stringify(body), /secret database detail/)
})
