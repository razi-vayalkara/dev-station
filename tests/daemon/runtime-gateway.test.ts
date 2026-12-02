import assert from "node:assert/strict"
import test from "node:test"

import type { Environment } from "../../daemon/src/config/environment.js"
import type { DaemonFetch } from "../../lib/daemon/client.js"
import { handleRuntimeGateway } from "../../lib/daemon/runtime-gateway.js"

const token = "a".repeat(43)
const environment: Environment = {
  DAEMON_HOST: "127.0.0.1",
  DAEMON_PORT: "7701",
  DAEMON_URL: "http://127.0.0.1:7701",
  DAEMON_AUTH_TOKEN: token,
}
const projectId = "11111111-1111-4111-8111-111111111111"
const serviceId = "22222222-2222-4222-8222-222222222222"
const runtime = {
  serviceId,
  projectId,
  status: "RUNNING",
  executionId: "33333333-3333-4333-8333-333333333333",
  pid: 1234,
  startedAt: "2026-11-29T00:00:00.000Z",
  stoppedAt: null,
  uptimeMs: 1000,
  exitCode: null,
  terminationReason: null,
  lastError: null,
  resolvedExecutable: "C:\\Node\\node.exe",
  configuredPort: 3000,
}

function localRequest(url: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set("Host", "127.0.0.1:7700")
  return new Request(url, { ...init, headers })
}

test("runtime gateway maps a fixed authenticated service operation without forwarding a body", async () => {
  const seen: Array<{
    url: string
    method: string | undefined
    authorization: string | null
    body: BodyInit | null | undefined
  }> = []
  const fetcher: DaemonFetch = async (input, init) => {
    seen.push({
      url: String(input),
      method: init?.method,
      authorization: new Headers(init?.headers).get("authorization"),
      body: init?.body,
    })
    return Response.json({ ok: true, data: runtime })
  }
  const request = localRequest(
    `http://127.0.0.1:7700/api/projects/${projectId}/services/${serviceId}/start`,
    { method: "POST", headers: { "X-DevStation-CSRF": "1" } }
  )
  const response = await handleRuntimeGateway(
    request,
    { kind: "service-operation", projectId, serviceId, operation: "start" },
    environment,
    fetcher
  )
  assert.equal(response.status, 200)
  assert.deepEqual(seen, [
    {
      url: `http://127.0.0.1:7701/projects/${projectId}/services/${serviceId}/start`,
      method: "POST",
      authorization: `Bearer ${token}`,
      body: undefined,
    },
  ])
  assert.doesNotMatch(JSON.stringify(await response.json()), new RegExp(token))
})

test("runtime gateway accepts an empty request stream for stop", async () => {
  let forwarded = false
  const request = localRequest(
    `http://127.0.0.1:7700/api/projects/${projectId}/services/${serviceId}/stop`,
    {
      method: "POST",
      headers: { "X-DevStation-CSRF": "1" },
      body: new ReadableStream({
        start(controller) {
          controller.close()
        },
      }),
      duplex: "half",
    } as RequestInit
  )
  const response = await handleRuntimeGateway(
    request,
    { kind: "service-operation", projectId, serviceId, operation: "stop" },
    environment,
    async () => {
      forwarded = true
      return Response.json({ ok: true, data: runtime })
    }
  )
  assert.equal(response.status, 200)
  assert.equal(forwarded, true)
})

test("runtime gateway enforces Host, Origin, CSRF, identifiers, and empty mutation bodies", async () => {
  const invalidHost = await handleRuntimeGateway(
    new Request(`http://127.0.0.1:7700/api/projects/${projectId}/start`, {
      method: "POST",
      headers: { Host: "evil.example", "X-DevStation-CSRF": "1" },
    }),
    { kind: "project-operation", projectId, operation: "start" },
    environment
  )
  const origin = await handleRuntimeGateway(
    localRequest(`http://127.0.0.1:7700/api/projects/${projectId}/start`, {
      method: "POST",
      headers: { Origin: "http://evil.example", "X-DevStation-CSRF": "1" },
    }),
    { kind: "project-operation", projectId, operation: "start" },
    environment
  )
  const csrf = await handleRuntimeGateway(
    localRequest(`http://127.0.0.1:7700/api/projects/${projectId}/start`, {
      method: "POST",
    }),
    { kind: "project-operation", projectId, operation: "start" },
    environment
  )
  const body = await handleRuntimeGateway(
    localRequest(`http://127.0.0.1:7700/api/projects/${projectId}/start`, {
      method: "POST",
      headers: { "X-DevStation-CSRF": "1", "Content-Type": "application/json" },
      body: "{}",
    }),
    { kind: "project-operation", projectId, operation: "start" },
    environment
  )
  const identifier = await handleRuntimeGateway(
    localRequest("http://127.0.0.1:7700/api/projects/nope/start", {
      method: "POST",
      headers: { "X-DevStation-CSRF": "1" },
    }),
    { kind: "project-operation", projectId: "nope", operation: "start" },
    environment
  )
  assert.deepEqual(
    [
      invalidHost.status,
      origin.status,
      csrf.status,
      body.status,
      identifier.status,
    ],
    [400, 403, 403, 400, 400]
  )
})

test("runtime gateway validates responses and sanitizes lifecycle failures", async () => {
  const invalid = await handleRuntimeGateway(
    localRequest(
      `http://127.0.0.1:7700/api/projects/${projectId}/services/runtime`
    ),
    { kind: "runtime-list", projectId },
    environment,
    async () => Response.json({ secret: true })
  )
  const conflict = await handleRuntimeGateway(
    localRequest(
      `http://127.0.0.1:7700/api/projects/${projectId}/services/${serviceId}/start`,
      { method: "POST", headers: { "X-DevStation-CSRF": "1" } }
    ),
    { kind: "service-operation", projectId, serviceId, operation: "start" },
    environment,
    async () =>
      Response.json(
        {
          ok: false,
          error: {
            code: "PORT_CONFLICT",
            message: "raw operating system detail",
          },
        },
        { status: 409 }
      )
  )
  assert.equal(invalid.status, 502)
  assert.equal(conflict.status, 409)
  assert.doesNotMatch(
    JSON.stringify(await conflict.json()),
    /raw operating system detail/
  )
})
