import assert from "node:assert/strict"
import test from "node:test"

import type { Environment } from "../../daemon/src/config/environment.js"
import type { DaemonFetch } from "../../lib/daemon/client.js"
import { handleServiceGateway } from "../../lib/daemon/service-gateway.js"

const token = "a".repeat(43)
const environment: Environment = { DAEMON_HOST: "127.0.0.1", DAEMON_PORT: "7701", DAEMON_URL: "http://127.0.0.1:7701", DAEMON_AUTH_TOKEN: token }
const projectId = "11111111-1111-4111-8111-111111111111"
const serviceId = "22222222-2222-4222-8222-222222222222"
const service = { id: serviceId, projectId, name: "Web", category: "FRONTEND", workingDirectory: "C:\\Work", executable: "npm", arguments: ["run", "dev"], configuredPort: null, portStrategy: "MONITOR_ONLY", portEnvironmentVariable: null, portArguments: [], directoryAvailability: "available", createdAt: "2026-11-29T00:00:00.000Z", updatedAt: "2026-11-29T00:00:00.000Z" }

function localRequest(url: string, init: RequestInit = {}) { const headers = new Headers(init.headers); headers.set("Host", "127.0.0.1:7700"); return new Request(url, { ...init, headers }) }

test("service gateway maps only fixed authenticated routes and hides credentials", async () => {
  const seen: Array<{ url: string; token: string | null }> = []
  const fetcher: DaemonFetch = async (input, init) => { seen.push({ url: String(input), token: new Headers(init?.headers).get("authorization") }); return Response.json({ ok: true, data: { services: [service] } }) }
  const response = await handleServiceGateway(localRequest(`http://127.0.0.1:7700/api/projects/${projectId}/services`), { kind: "service-list", projectId }, environment, fetcher)
  assert.equal(response.status, 200)
  assert.deepEqual(seen, [{ url: `http://127.0.0.1:7701/projects/${projectId}/services`, token: `Bearer ${token}` }])
  assert.doesNotMatch(JSON.stringify(await response.json()), new RegExp(token))
})

test("service gateway enforces Host, origin, CSRF, content type, and identifiers", async () => {
  const body = JSON.stringify({ name: "Web", category: "FRONTEND", workingDirectory: "C:\\Work", executable: "npm" })
  const invalidHost = await handleServiceGateway(new Request(`http://127.0.0.1:7700/api/projects/${projectId}/services`, { headers: { Host: "evil.example" } }), { kind: "service-list", projectId }, environment)
  const crossOrigin = await handleServiceGateway(localRequest(`http://127.0.0.1:7700/api/projects/${projectId}/services`, { method: "POST", headers: { Origin: "http://evil.example", "X-DevStation-CSRF": "1", "Content-Type": "application/json" }, body }), { kind: "service-create", projectId }, environment)
  const noCsrf = await handleServiceGateway(localRequest(`http://127.0.0.1:7700/api/projects/${projectId}/services`, { method: "POST", headers: { "Content-Type": "application/json" }, body }), { kind: "service-create", projectId }, environment)
  const invalidContent = await handleServiceGateway(localRequest(`http://127.0.0.1:7700/api/projects/${projectId}/services`, { method: "POST", headers: { "X-DevStation-CSRF": "1", "Content-Type": "text/plain" }, body }), { kind: "service-create", projectId }, environment)
  const invalidId = await handleServiceGateway(localRequest("http://127.0.0.1:7700/api/projects/nope/services"), { kind: "service-list", projectId: "nope" }, environment)
  assert.deepEqual([invalidHost.status, crossOrigin.status, noCsrf.status, invalidContent.status, invalidId.status], [400, 403, 403, 400, 400])
})

test("service gateway validates upstream contracts and preserves safe statuses", async () => {
  const invalid = await handleServiceGateway(localRequest(`http://127.0.0.1:7700/api/projects/${projectId}/services/${serviceId}`), { kind: "service-detail", projectId, serviceId }, environment, async () => Response.json({ secret: true }))
  const missing = await handleServiceGateway(localRequest(`http://127.0.0.1:7700/api/projects/${projectId}/services/${serviceId}`), { kind: "service-detail", projectId, serviceId }, environment, async () => Response.json({ ok: false, error: { code: "SERVICE_NOT_FOUND", message: "internal" } }, { status: 404 }))
  assert.equal(invalid.status, 502)
  assert.equal(missing.status, 404)
  assert.doesNotMatch(JSON.stringify(await missing.json()), /internal/)
})

test("discovered run accepts only a reviewed command at the fixed same-origin mutation route", async () => {
  const route = `/projects/${projectId}/services/${serviceId}/discovery/run`
  const input = { commandId: "b".repeat(64), review: "c".repeat(64), confirmationId: serviceId }
  const operation = { kind: "discovered-run", projectId, serviceId } as const
  const headers = { "X-DevStation-CSRF": "1", "Content-Type": "application/json", Origin: "http://127.0.0.1:7700" }
  let requests = 0
  const upstream: DaemonFetch = async (url, init) => {
    requests++
    assert.equal(String(url), `http://127.0.0.1:7701${route}`)
    assert.equal(init?.method, "POST")
    assert.deepEqual(JSON.parse(String(init?.body)), input)
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${token}`)
    return Response.json({ ok: false, error: { code: "STALE_DISCOVERED_COMMAND", message: "internal" } }, { status: 409 })
  }
  const post = (body: unknown, requestHeaders: HeadersInit = headers) => handleServiceGateway(
    localRequest(`http://127.0.0.1:7700/api${route}`, { method: "POST", headers: requestHeaders, body: JSON.stringify(body) }),
    operation, environment, upstream
  )
  assert.equal((await post({ ...input, cwd: "C:\\Work" })).status, 400)
  assert.equal((await post(input, { ...headers, Origin: "http://localhost:7700" })).status, 403)
  assert.equal((await post(input, { "Content-Type": "application/json" })).status, 403)
  const stale = await post(input)
  assert.equal(stale.status, 409)
  assert.equal((await stale.json()).error.code, "STALE_DISCOVERED_COMMAND")
  assert.equal(requests, 1)
})
