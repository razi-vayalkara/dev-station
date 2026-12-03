import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { Agent, createServer, request, type IncomingMessage, type ServerResponse } from "node:http"
import test from "node:test"
import { createLogHttpHandler } from "../../lib/daemon/log-http-server.ts"

const path = "/api/projects/11111111-1111-4111-8111-111111111111/services/22222222-2222-4222-8222-222222222222/logs/stream"

function response(text = "data: record\n\n") {
  return new Response(text, { headers: { "Content-Type": "text/event-stream" } })
}

function transport(write: () => boolean = () => false) {
  const socket = Object.assign(new EventEmitter(), { destroyed: false, destroy() { this.destroyed = true } })
  const sent = Promise.withResolvers<void>()
  const incoming = { url: path, method: "GET", headers: { host: "127.0.0.1:7700" }, socket }
  const events = new EventEmitter()
  const outgoing = Object.assign(events, {
    statusCode: 0, writableFinished: false, headersSent: false,
    writeHead(status: number) { this.statusCode = status; this.headersSent = true },
    write() { sent.resolve(); return write() },
    end() { this.writableFinished = true; events.emit("finish") },
  })
  return { socket, outgoing, incoming, written: sent.promise }
}

function handle(owner: ReturnType<typeof createLogHttpHandler>, fixture: ReturnType<typeof transport>) {
  return owner.handle(fixture.incoming as unknown as IncomingMessage, fixture.outgoing as unknown as ServerResponse)
}

test("blocked write accounts for the downstream response until confirmed socket closure even after upstream EOF", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const admitted = Promise.withResolvers<AbortSignal>()
  let calls = 0
  const owner = createLogHttpHandler({ globalLimit: 1, writeTimeoutMs: 50, gateway: async (request) => {
    calls++
    admitted.resolve(request.signal)
    return response()
  } })
  const first = transport()
  handle(owner, first)
  await first.written
  const signal = await admitted.promise
  assert.equal(owner.size, 1)
  t.mock.timers.tick(50)
  assert.equal(first.socket.destroyed, true)
  assert.equal(signal.aborted, true)
  assert.equal(owner.size, 1)

  const excess = transport()
  handle(owner, excess)
  assert.equal(excess.outgoing.statusCode, 429)
  assert.equal(calls, 1)
  await new Promise(setImmediate)
  first.outgoing.emit("error", new Error("write failed while closing"))
  first.outgoing.emit("close")
  assert.equal(owner.size, 1)
  first.socket.emit("close")
  first.outgoing.emit("finish")
  assert.equal(owner.size, 0)
  assert.equal(first.socket.listenerCount("close"), 0)

  const healthy = transport(() => true)
  handle(owner, healthy)
  await healthy.written
  await new Promise(setImmediate)
  assert.equal(calls, 2)
  assert.equal(owner.size, 0)
  t.mock.timers.tick(50)
  assert.equal(healthy.socket.destroyed, false)
})

test("idle reads and repeated healthy writes survive past the blocked-write deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let body!: ReadableStreamDefaultController<Uint8Array>
  const owner = createLogHttpHandler({ writeTimeoutMs: 20, gateway: async () => new Response(new ReadableStream({
    start(controller) { body = controller },
  })) })
  let writes = 0
  const active = transport(() => { writes++; return true })
  handle(owner, active)
  for (let index = 0; index < 3; index++) {
    t.mock.timers.tick(30)
    assert.equal(active.socket.destroyed, false)
    body.enqueue(new Uint8Array([10]))
    await new Promise(setImmediate)
  }
  assert.equal(writes, 3)
  body.close()
  await new Promise(setImmediate)
  assert.equal(owner.size, 0)
})

test("an incomplete final flush remains admitted until its socket closes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const owner = createLogHttpHandler({ writeTimeoutMs: 20, gateway: async () => response() })
  const client = transport(() => true)
  client.outgoing.end = () => undefined
  handle(owner, client)
  await client.written
  await new Promise(setImmediate)
  assert.equal(owner.size, 1)
  t.mock.timers.tick(20)
  assert.equal(client.socket.destroyed, true)
  assert.equal(owner.size, 1)
  client.socket.emit("close")
  assert.equal(owner.size, 0)
})

test("repeated stalls cannot bypass admission while an independent viewer stays live", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let healthyBody!: ReadableStreamDefaultController<Uint8Array>
  let healthyWrites = 0
  const owner = createLogHttpHandler({
    globalLimit: 2, serviceLimit: 2, writeTimeoutMs: 20,
    gateway: async (request) => new URL(request.url).search
      ? new Response(new ReadableStream({ start(controller) { healthyBody = controller } }))
      : response(),
  })
  const healthy = transport(() => { healthyWrites++; return true })
  healthy.incoming.url += "?fixture=healthy"
  handle(owner, healthy)
  for (let index = 0; index < 6; index++) {
    const stalled = transport()
    handle(owner, stalled)
    await stalled.written
    t.mock.timers.tick(20)
    assert.equal(stalled.socket.destroyed, true)
    assert.equal(owner.size, 2)
    const excess = transport()
    handle(owner, excess)
    assert.equal(excess.outgoing.statusCode, 429)
    stalled.socket.emit("close")
    assert.equal(stalled.socket.listenerCount("close"), 0)
    assert.equal(stalled.outgoing.listenerCount("finish"), 0)
    assert.equal(stalled.outgoing.listenerCount("close"), 0)
    assert.equal(stalled.outgoing.listenerCount("drain"), 0)
    assert.equal(stalled.outgoing.listenerCount("error"), 0)
    assert.equal(owner.size, 1)
    healthyBody.enqueue(new Uint8Array([10]))
    await new Promise(setImmediate)
    assert.equal(healthy.socket.destroyed, false)
  }
  assert.equal(healthyWrites, 6)
  healthyBody.close()
  await new Promise(setImmediate)
  assert.equal(owner.size, 0)
})

test("shutdown and cancellation churn reclaim reservations and discard late upstream bodies", async () => {
  const late: Array<(body: Response) => void> = []
  const owner = createLogHttpHandler({ globalLimit: 3, serviceLimit: 1, gateway: (request) => {
    const fixture = new URL(request.url).searchParams.get("fixture")
    if (fixture === "healthy") return Promise.resolve(new Response(new ReadableStream()))
    if (fixture === "stalled") return Promise.resolve(response())
    return new Promise((resolve) => { late.push(resolve) })
  } })
  let discarded = 0
  for (let cycle = 0; cycle < 6; cycle++) {
    const client = transport()
    handle(owner, client)
    const excess = transport()
    handle(owner, excess)
    assert.equal(excess.outgoing.statusCode, 429)
    client.outgoing.emit("close")
    assert.equal(owner.size, 1)
    client.socket.emit("close")
    late.shift()!(new Response(new ReadableStream({ cancel() { discarded++ } })))
    await new Promise(setImmediate)
    assert.equal(owner.size, 0)
    assert.equal(client.outgoing.headersSent, false)
  }
  const pending = transport()
  const healthy = transport(() => true)
  healthy.incoming.url = path.replace(/22222222/g, "33333333") + "?fixture=healthy"
  const stalled = transport()
  stalled.incoming.url = path.replace(/22222222/g, "44444444") + "?fixture=stalled"
  handle(owner, pending)
  handle(owner, healthy)
  handle(owner, stalled)
  await stalled.written
  owner.shutdown()
  assert.equal(owner.size, 3)
  for (const client of [pending, healthy, stalled]) {
    assert.equal(client.socket.destroyed, true)
    client.socket.emit("close")
  }
  late.shift()!(new Response(new ReadableStream({ cancel() { discarded++ } })))
  await new Promise(setImmediate)
  assert.equal(discarded, 7)
  assert.equal(owner.size, 0)
  const rejected = transport()
  handle(owner, rejected)
  assert.equal(rejected.outgoing.statusCode, 503)
})

test("normal HTTP keep-alive reuse is safe after streaming response completion", async () => {
  const owner = createLogHttpHandler({ writeTimeoutMs: 75, gateway: async () => response() })
  const server = createServer((incoming, outgoing) => {
    if (!owner.handle(incoming, outgoing)) outgoing.end("ordinary")
  })
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const { port } = address
  function get(path: string) {
    return new Promise<{ body: string; port?: number }>((resolve, reject) => {
      const req = request({ path, hostname: "127.0.0.1", port, agent }, (res) => {
        const localPort = req.socket?.localPort
        let body = ""
        res.setEncoding("utf8")
        res.on("data", (chunk: string) => { body += chunk })
        res.on("end", () => resolve({ body, port: localPort }))
      })
      req.on("error", reject)
      req.end()
    })
  }
  try {
    const first = await get(path)
    assert.match(first.body, /record/)
    assert.equal(owner.size, 0)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const second = await get("/other")
    assert.equal(second.body, "ordinary")
    assert.equal(second.port, first.port)
  } finally {
    agent.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
