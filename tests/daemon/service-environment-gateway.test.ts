import assert from "node:assert/strict"
import test from "node:test"

import type { Environment } from "../../daemon/src/config/environment.ts"
import type { DaemonFetch } from "../../lib/daemon/client.ts"
import { handleServiceEnvironmentGateway } from "../../lib/daemon/service-environment-gateway.ts"

const token = "a".repeat(43)
const environment: Environment = {
  DAEMON_HOST: "127.0.0.1",
  DAEMON_PORT: "7701",
  DAEMON_URL: "http://127.0.0.1:7701",
  DAEMON_AUTH_TOKEN: token,
}
const projectId = "11111111-1111-4111-8111-111111111111"
const serviceId = "22222222-2222-4222-8222-222222222222"
const rowId = "33333333-3333-4333-8333-333333333333"
const ids = { projectId, serviceId, environment: "DEVELOPMENT" }
const base = `http://127.0.0.1:7700/api/projects/${projectId}/services/${serviceId}/environments/DEVELOPMENT`
const profile = {
  ok: true,
  data: {
    environment: "DEVELOPMENT",
    revision: 1,
    rows: [
      {
        id: rowId,
        key: "MARKER",
        value: "fixture",
        locked: false,
        sensitive: false,
        position: 0,
      },
    ],
  },
}
function request(url: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set("Host", "127.0.0.1:7700")
  return new Request(url, { ...init, headers })
}

test("environment gateway enforces Host, Origin, CSRF, identifiers, and bounded input", async () => {
  const invalidHost = await handleServiceEnvironmentGateway(
    new Request(base, { headers: { Host: "evil.example" } }),
    ids,
    "list",
    environment
  )
  const crossOrigin = await handleServiceEnvironmentGateway(
    request(base, {
      method: "PUT",
      headers: {
        Origin: "http://evil.example",
        "X-DevStation-CSRF": "1",
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    ids,
    "save",
    environment
  )
  const noCsrf = await handleServiceEnvironmentGateway(
    request(base, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }),
    ids,
    "save",
    environment
  )
  const wrongId = await handleServiceEnvironmentGateway(
    request(base),
    { ...ids, serviceId: "wrong" },
    "list",
    environment
  )
  const oversized = await handleServiceEnvironmentGateway(
    request(base, {
      method: "PUT",
      headers: { "X-DevStation-CSRF": "1", "Content-Type": "application/json" },
      body: JSON.stringify({
        revision: 0,
        rows: [
          {
            key: "BIG",
            value: "x".repeat(90_000),
            locked: false,
            sensitive: false,
          },
        ],
      }),
    }),
    ids,
    "save",
    environment
  )
  assert.deepEqual(
    [
      invalidHost.status,
      crossOrigin.status,
      noCsrf.status,
      wrongId.status,
      oversized.status,
    ],
    [400, 403, 403, 400, 400]
  )
})

test("environment gateway maps only fixed authenticated routes and strips upstream errors", async () => {
  const seen: Array<{ path: string; authorization: string | null }> = []
  const fetcher: DaemonFetch = async (input, init) => {
    seen.push({
      path: new URL(String(input)).pathname,
      authorization: new Headers(init?.headers).get("Authorization"),
    })
    return Response.json(profile)
  }
  const result = await handleServiceEnvironmentGateway(
    request(base),
    ids,
    "list",
    environment,
    fetcher
  )
  assert.equal(result.status, 200)
  assert.equal(result.headers.get("cache-control"), "no-store")
  assert.deepEqual(seen, [
    {
      path: `/projects/${projectId}/services/${serviceId}/environments/DEVELOPMENT`,
      authorization: `Bearer ${token}`,
    },
  ])
  assert.equal(JSON.stringify(await result.json()).includes(token), false)
  const rejected = await handleServiceEnvironmentGateway(
    request(`${base}/${rowId}/reveal`, {
      method: "POST",
      headers: { "X-DevStation-CSRF": "1" },
    }),
    { ...ids, rowId },
    "reveal",
    environment,
    async () =>
      Response.json(
        {
          ok: false,
          error: { code: "INVALID_ROW", message: "private detail" },
        },
        { status: 400 }
      )
  )
  assert.equal(rejected.status, 400)
  assert.equal(
    JSON.stringify(await rejected.json()).includes("private detail"),
    false
  )
})

test("environment reveal accepts an empty request stream and rejects content", async () => {
  let forwarded = false
  const empty = await handleServiceEnvironmentGateway(
    request(`${base}/${rowId}/reveal`, {
      method: "POST",
      headers: { "X-DevStation-CSRF": "1" },
      body: new ReadableStream({
        start(controller) {
          controller.close()
        },
      }),
      duplex: "half",
    } as RequestInit),
    { ...ids, rowId },
    "reveal",
    environment,
    async () => {
      forwarded = true
      return Response.json({ ok: true, data: { value: "fixture" } })
    }
  )
  assert.equal(empty.status, 200)
  assert.equal(forwarded, true)
  const content = await handleServiceEnvironmentGateway(
    request(`${base}/${rowId}/reveal`, {
      method: "POST",
      headers: { "X-DevStation-CSRF": "1" },
      body: "{}",
    }),
    { ...ids, rowId },
    "reveal",
    environment
  )
  assert.equal(content.status, 400)
})
