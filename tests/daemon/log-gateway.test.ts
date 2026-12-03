import assert from "node:assert/strict"
import test from "node:test"
import { createServer } from "node:http"
import { once } from "node:events"

import type { Environment } from "../../daemon/src/config/environment.ts"
import type { DaemonFetch } from "../../lib/daemon/client.ts"
import { handleLogGateway } from "../../lib/daemon/log-gateway.ts"

const token = "a".repeat(43)
const environment: Environment = { DAEMON_HOST: "127.0.0.1", DAEMON_PORT: "7701", DAEMON_URL: "http://127.0.0.1:7701", DAEMON_AUTH_TOKEN: token }
const projectId = "11111111-1111-4111-8111-111111111111"
const serviceId = "22222222-2222-4222-8222-222222222222"
const executionId = "33333333-3333-4333-8333-333333333333"
const daemonId = "55555555-5555-4555-8555-555555555555"
const snapshot = { ok: true, data: { daemonInstanceId: daemonId, projectId, serviceId, execution: { executionId, startedAt: "2026-11-29T00:00:00.000Z", completedAt: null, earliestSequence: 1, latestSequence: 1, retainedBytes: 200, truncated: false, records: [{ projectId, serviceId, executionId, sequence: 1, capturedAt: "2026-11-29T00:00:00.000Z", source: "stdout", text: "hello\n" }] } } }

function localRequest(path: string) { return new Request(`http://127.0.0.1:7700${path}`, { headers: { Host: "127.0.0.1:7700" } }) }

test("gateway discards a late SSE response after request cancellation", async () => {
  const abort = new AbortController()
  let release!: (response: Response) => void
  let upstreamSignal: AbortSignal | null | undefined
  let cancelled = false
  const request = new Request("http://127.0.0.1:7700/api/logs/stream", { headers: { Host: "127.0.0.1:7700" }, signal: abort.signal })
  const result = handleLogGateway(request, { projectId, serviceId, stream: true }, environment, async (_url, init) => {
    upstreamSignal = init?.signal
    return new Promise((resolve) => { release = resolve })
  })
  await new Promise(setImmediate)
  abort.abort()
  assert.equal((await result).status, 408)
  assert.equal(upstreamSignal?.aborted, true)
  release(new Response(new ReadableStream({ cancel() { cancelled = true } }), {
    headers: { "Content-Type": "text/event-stream" },
  }))
  await new Promise(setImmediate)
  assert.equal(cancelled, true)
})

test("gateway aborts a real upstream HTTP connection before response headers", { timeout: 6_000 }, async () => {
  let entered!: () => void
  let closed!: () => void
  const entry = new Promise<void>((resolve) => { entered = resolve })
  const close = new Promise<void>((resolve) => { closed = resolve })
  const server = createServer((_request, response) => { response.once("close", closed); entered() })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const abort = new AbortController()
  const request = new Request("http://127.0.0.1:7700/api/logs/stream", { headers: { Host: "127.0.0.1:7700" }, signal: abort.signal })
  const result = handleLogGateway(request, { projectId, serviceId, stream: true }, {
    ...environment, DAEMON_PORT: String(address.port), DAEMON_URL: `http://127.0.0.1:${address.port}`,
  })
  try {
    await entry
    abort.abort()
    assert.equal((await result).status, 408)
    await close
  } finally {
    abort.abort()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test("gateway establishment deadline aborts a stalled fetch and returns a structured timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let signal: AbortSignal | null | undefined
  const entered = Promise.withResolvers<void>()
  const result = handleLogGateway(localRequest("/api/logs/stream"), { projectId, serviceId, stream: true }, environment, async (_url, init) => {
    signal = init?.signal
    entered.resolve()
    return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }))
  })
  await entered.promise
  t.mock.timers.tick(5_000)
  const response = await result
  assert.equal(signal?.aborted, true)
  assert.equal(response.status, 504)
  assert.equal((await response.json()).error.code, "LOG_ESTABLISHMENT_TIMEOUT")
})

test("gateway ends an established stream cleanly when the upstream transport fails", async () => {
  const response = await handleLogGateway(localRequest("/api/logs/stream"), { projectId, serviceId, stream: true }, environment, async () =>
    new Response(new ReadableStream({
      pull(controller) { controller.error(new Error("upstream connection reset")) },
    }), { headers: { "Content-Type": "text/event-stream" } }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.body!.getReader().read(), { done: true, value: undefined })
})

test("log snapshot gateway uses a fixed authenticated route and validates the response", async () => {
  const seen: Array<{ url: string; authorization: string | null; host: string | null }> = []
  const fetcher: DaemonFetch = async (input, init) => {
    const headers = new Headers(init?.headers)
    seen.push({ url: String(input), authorization: headers.get("authorization"), host: headers.get("host") })
    return Response.json(snapshot)
  }
  const response = await handleLogGateway(localRequest(`/api/projects/${projectId}/services/${serviceId}/logs`), { projectId, serviceId, stream: false }, environment, fetcher)
  assert.equal(response.status, 200)
  assert.deepEqual(seen, [{ url: `http://127.0.0.1:7701/projects/${projectId}/services/${serviceId}/logs`, authorization: `Bearer ${token}`, host: "127.0.0.1:7701" }])
  assert.doesNotMatch(JSON.stringify(await response.json()), new RegExp(token))
})

test("log stream gateway forwards incremental SSE and a validated cursor without exposing credentials", async () => {
  const cursor = `${daemonId}.${executionId}.1`
  let upstreamCancelled = false
  const fetcher: DaemonFetch = async (input, init) => {
    assert.equal(String(input), `http://127.0.0.1:7701/projects/${projectId}/services/${serviceId}/logs/stream?cursor=${encodeURIComponent(cursor)}`)
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${token}`)
    let sent = false
    return new Response(new ReadableStream({
      pull(controller) {
        if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode("event: heartbeat\ndata: {\"type\":\"heartbeat\",\"capturedAt\":\"2026-11-29T00:00:00.000Z\"}\n\n")) }
      },
      cancel() { upstreamCancelled = true },
    }), { headers: { "Content-Type": "text/event-stream" } })
  }
  const response = await handleLogGateway(localRequest(`/api/projects/${projectId}/services/${serviceId}/logs/stream?cursor=${encodeURIComponent(cursor)}`), { projectId, serviceId, stream: true }, environment, fetcher)
  assert.equal(response.headers.get("content-type"), "text/event-stream; charset=UTF-8")
  const reader = response.body!.getReader()
  const first = await reader.read()
  assert.match(new TextDecoder().decode(first.value), /heartbeat/)
  await reader.cancel()
  assert.equal(upstreamCancelled, true)
})

test("log gateway rejects Host, Origin, identifiers, query injection, and malformed cursors", async () => {
  const invalidHost = await handleLogGateway(new Request("http://127.0.0.1:7700/api/logs", { headers: { Host: "evil.example" } }), { projectId, serviceId, stream: false }, environment)
  const origin = await handleLogGateway(new Request("http://127.0.0.1:7700/api/logs", { headers: { Host: "127.0.0.1:7700", Origin: "http://evil.example" } }), { projectId, serviceId, stream: false }, environment)
  const identifier = await handleLogGateway(localRequest("/api/logs"), { projectId: "bad", serviceId, stream: false }, environment)
  const query = await handleLogGateway(localRequest("/api/logs?next=http://evil.example"), { projectId, serviceId, stream: true }, environment)
  const cursor = await handleLogGateway(localRequest("/api/logs?cursor=bad"), { projectId, serviceId, stream: true }, environment)
  assert.deepEqual([invalidHost.status, origin.status, identifier.status, query.status, cursor.status], [400, 403, 400, 400, 400])
})

test("log gateway sanitizes upstream failures and invalid stream contracts", async () => {
  const rejected = await handleLogGateway(localRequest("/api/logs"), { projectId, serviceId, stream: false }, environment, async () => Response.json({ ok: false, error: { code: "SERVICE_NOT_FOUND", message: `secret ${token}` } }, { status: 404 }))
  const invalid = await handleLogGateway(localRequest("/api/logs"), { projectId, serviceId, stream: false }, environment, async () => Response.json({ secret: true }))
  const stream = await handleLogGateway(localRequest("/api/logs"), { projectId, serviceId, stream: true }, environment, async () => new Response("not a stream", { headers: { "Content-Type": "text/plain" } }))
  assert.deepEqual([rejected.status, invalid.status, stream.status], [404, 502, 502])
  assert.doesNotMatch(JSON.stringify(await rejected.json()), new RegExp(token))
})
