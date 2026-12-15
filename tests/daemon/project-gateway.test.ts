import assert from "node:assert/strict"
import { test } from "node:test"

import type { Environment } from "../../daemon/src/config/environment.js"
import type { DaemonFetch } from "../../lib/daemon/client.js"
import { handleProjectGateway } from "../../lib/daemon/project-gateway.js"

const token = "b".repeat(43)
const environment: Environment = { DAEMON_HOST: "127.0.0.1", DAEMON_PORT: "7701", DAEMON_URL: "http://127.0.0.1:7701", DAEMON_AUTH_TOKEN: token }
const project = { id: "11111111-1111-4111-8111-111111111111", name: "Example", description: null, rootPath: "C:\\Example", createdAt: "2026-11-28T00:00:00.000Z", updatedAt: "2026-11-28T00:00:00.000Z", serviceCount: 0 }

function localRequest(url: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set("Host", "127.0.0.1:7700")
  return new Request(url, { ...init, headers })
}

test("project gateway uses only fixed authenticated upstream routes", async () => {
  const seen: Array<{ url: string; token: string | null }> = []
  const fetcher: DaemonFetch = async (input, init) => {
    seen.push({ url: String(input), token: new Headers(init?.headers).get("authorization") })
    return Response.json({ ok: true, data: { projects: [project] } })
  }
  const response = await handleProjectGateway(localRequest("http://127.0.0.1:7700/api/projects"), { kind: "project-list" }, environment, fetcher)
  assert.equal(response.status, 200)
  assert.deepEqual(seen, [{ url: "http://127.0.0.1:7701/projects", token: `Bearer ${token}` }])
  assert.doesNotMatch(JSON.stringify(await response.json()), new RegExp(token))
})

test("project gateway rejects cross-origin, invalid Host, and missing CSRF", async () => {
  const body = JSON.stringify({ name: "X", rootPath: "C:\\X" })
  const crossOrigin = await handleProjectGateway(localRequest("http://127.0.0.1:7700/api/projects", { method: "POST", headers: { Origin: "http://evil.example", "X-DevStation-CSRF": "1", "Content-Type": "application/json" }, body }), { kind: "project-create" }, environment)
  const invalidHost = await handleProjectGateway(new Request("http://127.0.0.1:7700/api/projects", { headers: { Host: "evil.example" } }), { kind: "project-list" }, environment)
  const noCsrf = await handleProjectGateway(localRequest("http://127.0.0.1:7700/api/projects", { method: "POST", headers: { "Content-Type": "application/json" }, body }), { kind: "project-create" }, environment)
  assert.equal(crossOrigin.status, 403)
  assert.equal(invalidHost.status, 400)
  assert.equal(noCsrf.status, 403)
})

test("project gateway rejects invalid inputs and upstream contracts", async () => {
  const invalidId = await handleProjectGateway(localRequest("http://127.0.0.1:7700/api/projects/nope"), { kind: "project-detail", id: "nope" }, environment)
  const invalidQuery = await handleProjectGateway(localRequest("http://127.0.0.1:7700/api/filesystem/directories?path=C%3A%5C&target=secret"), { kind: "filesystem-directories" }, environment)
  const invalidContent = await handleProjectGateway(localRequest("http://127.0.0.1:7700/api/projects", { method: "POST", headers: { "X-DevStation-CSRF": "1", "Content-Type": "text/plain" }, body: "{}" }), { kind: "project-create" }, environment)
  const invalidUpstream = await handleProjectGateway(localRequest("http://127.0.0.1:7700/api/projects"), { kind: "project-list" }, environment, async () => Response.json({ secret: "not a contract" }))
  assert.equal(invalidId.status, 400)
  assert.equal(invalidQuery.status, 400)
  assert.equal(invalidContent.status, 400)
  assert.equal(invalidUpstream.status, 502)
})

test("quick actions forward editor IDs and Explorer only through the native launch allowlist", async () => {
  const operation = { kind: "project-open", id: project.id } as const
  const url = `http://127.0.0.1:7700/api/projects/${project.id}/open`
  const headers = { Origin: "http://127.0.0.1:7700", "X-DevStation-CSRF": "1", "Content-Type": "application/json" }
  const seen: unknown[] = []
  const fetcher: DaemonFetch = async (input, init) => {
    assert.equal(String(input), `http://127.0.0.1:7701/projects/${project.id}/open`)
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${token}`)
    seen.push(JSON.parse(String(init?.body)))
    return Response.json({ ok: true, data: { opened: true } })
  }
  const send = (body: unknown, changes = {}, query = "") => handleProjectGateway(
    localRequest(url + query, { method: "POST", headers: { ...headers, ...changes }, body: JSON.stringify(body) }),
    operation, environment, fetcher
  )

  assert.equal((await send({ action: "explorer" }, { Origin: "" })).status, 403)
  assert.equal((await send({ action: "explorer" }, { "X-DevStation-CSRF": "" })).status, 403)
  assert.equal((await send({ action: "explorer" }, {}, "?path=C:\\other")).status, 400)
  assert.equal((await send({ action: "editor", editor: "C:\\other.exe" })).status, 400)
  assert.equal((await send({ action: "editor", editor: "custom", executable: "C:\\other.exe" })).status, 400)
  assert.equal((await send({ action: "explorer", root: "C:\\other" })).status, 400)
  assert.equal((await send({ action: "explorer" })).status, 200)
  assert.equal((await send({ action: "editor", editor: "vscode" })).status, 200)
  assert.deepEqual(seen, [{ action: "explorer" }, { action: "editor", editor: "vscode" }])
})
