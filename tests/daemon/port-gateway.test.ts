import assert from "node:assert/strict"
import test from "node:test"

import type { Environment } from "../../daemon/src/config/environment.ts"
import { createDaemonApp } from "../../daemon/src/app.ts"
import { validateDaemonEnvironment } from "../../daemon/src/config/environment.ts"
import type { DaemonFetch } from "../../lib/daemon/client.ts"
import { handlePortGateway } from "../../lib/daemon/port-gateway.ts"

const token = "a".repeat(43)
const environment: Environment = {
  DAEMON_HOST: "127.0.0.1",
  DAEMON_PORT: "7701",
  DAEMON_URL: "http://127.0.0.1:7701",
  DAEMON_AUTH_TOKEN: token,
}

test("daemon rejects unauthorized inventory and malformed or uninspected stop requests", async () => {
  const config = validateDaemonEnvironment(environment)
  const app = createDaemonApp(config)
  const headers = {
    Host: config.expectedHost,
    Authorization: `Bearer ${token}`,
  }
  const confirmationId = "11111111-1111-4111-8111-111111111111"
  const requests = [
    app.request("/ports", { headers: { Host: config.expectedHost } }),
    app.request("/ports", {
      headers: { ...headers, Authorization: "Bearer incorrect" },
    }),
    app.request("/ports", {
      headers: { ...headers, Origin: "http://localhost:7700" },
    }),
    app.request("/ports/inspect/65536", { headers }),
    app.request("/ports/terminate", { headers }),
    app.request("/ports/terminate", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ confirmationId, pid: 4 }),
    }),
    app.request("/ports/terminate", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ confirmationId }),
    }),
  ]
  assert.deepEqual(
    (await Promise.all(requests)).map((response) => response.status),
    [401, 401, 403, 400, 405, 400, 409]
  )
})
function local(url: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set("Host", "127.0.0.1:7700")
  return new Request(url, { ...init, headers })
}

test("port gateway forwards only fixed validated routes and keeps daemon credentials server-side", async () => {
  const seen: string[] = []
  const fetcher: DaemonFetch = async (input, init) => {
    seen.push(
      `${init?.method} ${input} ${new Headers(init?.headers).get("authorization")}`
    )
    return Response.json({
      ok: true,
      data: {
        port: 3000,
        listeners: [],
        inspectedAt: "2026-11-29T00:00:00.000Z",
        truncated: false,
        warnings: [],
        summary: {
          listeners: 0,
          uniquePorts: 0,
          uniqueProcesses: 0,
          tcp: 0,
          udp: 0,
        },
      },
    })
  }
  const response = await handlePortGateway(
    local("http://127.0.0.1:7700/api/ports/3000"),
    { kind: "inspection", port: "3000" },
    environment,
    fetcher
  )
  assert.equal(response.status, 200)
  assert.deepEqual(seen, [
    `GET http://127.0.0.1:7701/ports/inspect/3000 Bearer ${token}`,
  ])
  assert.doesNotMatch(JSON.stringify(await response.json()), new RegExp(token))
})

test("port gateway enforces Host, Origin, CSRF, numeric ports, and strict confirmation bodies", async () => {
  const invalidHost = await handlePortGateway(
    new Request("http://127.0.0.1:7700/api/ports", {
      headers: { Host: "evil.example" },
    }),
    { kind: "inventory" },
    environment
  )
  const wrongLocalPort = await handlePortGateway(
    new Request("http://127.0.0.1:7702/api/ports", {
      headers: { Host: "127.0.0.1:7702" },
    }),
    { kind: "inventory" },
    environment
  )
  const origin = await handlePortGateway(
    local("http://127.0.0.1:7700/api/ports", {
      headers: { Origin: "http://evil.example" },
    }),
    { kind: "inventory" },
    environment
  )
  const invalidPort = await handlePortGateway(
    local("http://127.0.0.1:7700/api/ports/0"),
    { kind: "inspection", port: "0" },
    environment
  )
  const csrf = await handlePortGateway(
    local("http://127.0.0.1:7700/api/ports/terminate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        confirmationId: "11111111-1111-4111-8111-111111111111",
      }),
    }),
    { kind: "termination" },
    environment
  )
  const forged = await handlePortGateway(
    local("http://127.0.0.1:7700/api/ports/terminate", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-DevStation-CSRF": "1" },
      body: JSON.stringify({
        confirmationId: "11111111-1111-4111-8111-111111111111",
        pid: 4,
      }),
    }),
    { kind: "termination" },
    environment
  )
  assert.deepEqual(
    [
      invalidHost.status,
      wrongLocalPort.status,
      origin.status,
      invalidPort.status,
      csrf.status,
      forged.status,
    ],
    [400, 400, 403, 400, 403, 400]
  )
})

test("port gateway validates upstream responses and sanitizes native failures", async () => {
  const invalid = await handlePortGateway(
    local("http://127.0.0.1:7700/api/ports"),
    { kind: "inventory" },
    environment,
    async () => Response.json({ secret: true })
  )
  const failed = await handlePortGateway(
    local("http://127.0.0.1:7700/api/ports"),
    { kind: "inventory" },
    environment,
    async () =>
      Response.json(
        {
          ok: false,
          error: {
            code: "PORT_INSPECTION_FAILED",
            message: "raw native secret",
          },
        },
        { status: 503 }
      )
  )
  assert.equal(invalid.status, 502)
  assert.equal(failed.status, 503)
  assert.doesNotMatch(JSON.stringify(await failed.json()), /raw native secret/)
})

test("development port gateway validates the fixed route and rejects unsanitized fields", async () => {
  const seen: string[] = []
  const fetcher: DaemonFetch = async (input) => {
    seen.push(String(input))
    return Response.json({
      ok: true,
      data: { listeners: [], truncated: false },
    })
  }
  const url = "http://127.0.0.1:7700/api/ports/development"
  assert.equal(
    (
      await handlePortGateway(
        local(url),
        { kind: "development" },
        environment,
        fetcher
      )
    ).status,
    200
  )
  assert.equal(
    (
      await handlePortGateway(
        local(`${url}/8765`),
        { kind: "development", port: "8765" },
        environment,
        fetcher
      )
    ).status,
    200
  )
  assert.equal(
    (
      await handlePortGateway(
        local(`${url}/65536`),
        { kind: "development", port: "65536" },
        environment,
        fetcher
      )
    ).status,
    400
  )
  assert.equal(
    (
      await handlePortGateway(
        local(`${url}?path=other`),
        { kind: "development" },
        environment,
        fetcher
      )
    ).status,
    400
  )
  assert.deepEqual(seen, [
    "http://127.0.0.1:7701/ports/development",
    "http://127.0.0.1:7701/ports/development/8765",
  ])
  const unsafe: DaemonFetch = async () =>
    Response.json({
      ok: true,
      data: {
        listeners: [],
        truncated: false,
        commandLine: "fixture-private-value",
      },
    })
  const response = await handlePortGateway(
    local(url),
    { kind: "development" },
    environment,
    unsafe
  )
  assert.equal(response.status, 502)
  assert.doesNotMatch(await response.text(), /fixture-private-value/)

  const fixture = {
    id: "a".repeat(64),
    port: 8765,
    pid: 9001,
    processName: "python.exe",
    ownership: { kind: "EXTERNAL" },
    endpoints: [
      {
        id: "b".repeat(64),
        protocol: "TCP",
        addressFamily: "IPV4",
        localAddress: "0.0.0.0",
        scopeId: null,
      },
    ],
    webUrl: "http://127.0.0.1:8765/",
  }
  for (const [row, expected] of [
    [fixture, 200],
    [{ ...fixture, webUrl: "http://127.0.0.1:8766/" }, 502],
    [{ ...fixture, webUrl: "http://[::1]:8765/" }, 502],
    [
      { ...fixture, endpoints: [{ ...fixture.endpoints[0], protocol: "UDP" }] },
      502,
    ],
  ] as const) {
    const result = await handlePortGateway(
      local(url),
      { kind: "development" },
      environment,
      async () =>
        Response.json({
          ok: true,
          data: { listeners: [row], truncated: false },
        })
    )
    assert.equal(result.status, expected)
  }
})
