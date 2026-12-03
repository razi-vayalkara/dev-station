import assert from "node:assert/strict"
import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { createWebHttpListener } from "../../scripts/web-http-listener.mjs"
import { measureBodyDeadline, measureHeaderDeadlines, verifyKeepAlive } from "../../scripts/verify-http-reception.mjs"

test("web listener reclaims idle and incomplete headers before dispatching HTTP", async (t) => {
  const server = createWebHttpListener()
  let handled = 0
  server.on("request", (_request, response) => { handled++; response.end() })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const app = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  assert.equal(server.headersTimeout, 5_000)
  assert.equal(server.requestTimeout, 10_000)
  assert.equal(server.keepAliveTimeout, 5_000)
  assert.equal(server.timeout, 0)
  const observed = await measureHeaderDeadlines(app, "/headers")
  assert.equal(handled, 0)
  assert.ok("connectionsCheckingInterval" in server)
  assert.equal(server.connectionsCheckingInterval, 500)
  t.diagnostic(JSON.stringify(observed))
  await verifyKeepAlive(app, "/headers")
  assert.equal(handled, 2)
})

test("web listener reclaims incomplete bodies after dispatch and accepts complete bodies", async (t) => {
  const server = createWebHttpListener()
  let dispatched = 0
  let completed = 0
  server.on("request", (request, response) => {
    dispatched++
    request.on("error", () => undefined)
    request.resume()
    request.on("end", () => { completed++; response.end("ok") })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const app = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  const body = '{"path":"fixture"}'
  t.diagnostic(`Incomplete request body closed after ${await measureBodyDeadline(app, "/body", body)} ms`)
  assert.equal(dispatched, 1)
  assert.equal(completed, 0)
  const response = await fetch(new URL("/body", app), { method: "POST", body })
  assert.equal(await response.text(), "ok")
  assert.equal(completed, 1)
})
