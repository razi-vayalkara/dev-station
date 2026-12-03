import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { WebSocket } from "ws"
import { validateDaemonEnvironment } from "../../daemon/src/config/environment.ts"
import { TerminalManager } from "../../daemon/src/terminals/manager.ts"
import { createDaemonTerminalTransport } from "../../daemon/src/terminals/transport.ts"

test(
  "daemon terminal upgrade authenticates, enforces a single viewer, and rejects stale attachment input",
  { skip: process.platform !== "win32", timeout: 15_000 },
  async () => {
    const server = createServer()
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    assert.ok(address && typeof address !== "string")
    const url = `http://127.0.0.1:${address.port}`
    const token = "t".repeat(43)
    const config = validateDaemonEnvironment({
      DAEMON_URL: url,
      DAEMON_PORT: String(address.port),
      DAEMON_AUTH_TOKEN: token,
    })
    const manager = new TerminalManager()
    const transport = createDaemonTerminalTransport(server, config, manager)
    const sockets: WebSocket[] = []
    try {
      const session = await manager.create({})
      const connect = (
        headers: Record<string, string>,
        path = "/terminals/connect"
      ) => {
        const ws = new WebSocket(url.replace("http", "ws") + path, {
          headers: { "X-DevStation-Terminal-Id": session.id, ...headers },
          handshakeTimeout: 2_000,
        })
        sockets.push(ws)
        ws.on("error", () => undefined)
        return ws
      }
      const auth = { Authorization: `Bearer ${token}` }
      for (const [headers, path] of [
        [{}, undefined],
        [{ Authorization: "Bearer invalid" }, undefined],
        [{ ...auth, Origin: url }, undefined],
        [auth, "/terminals/other"],
      ] as const) {
        const ws = connect(headers, path)
        const code = await new Promise((resolve) => ws.once("close", resolve))
        assert.equal(code, 1006)
      }
      const controller = connect(auth)
      const [frame] = await once(controller, "message")
      const attached = JSON.parse(frame.toString())
      assert.equal(attached.type, "attached")
      assert.equal(attached.session.id, session.id)
      const competing = connect(auth)
      const [busyCode, busyReason] = await once(competing, "close")
      assert.equal(busyCode, 1008)
      assert.equal(busyReason.toString(), "TERMINAL_ALREADY_ATTACHED")
      controller.send(
        JSON.stringify({
          v: 1,
          type: "input",
          attachmentId: session.id,
          data: "YQ==",
        })
      )
      assert.equal((await once(controller, "close"))[0], 1008)
      const replacement = connect(auth)
      const [newFrame] = await once(replacement, "message")
      assert.notEqual(
        JSON.parse(newFrame.toString()).attachmentId,
        attached.attachmentId
      )
      const malformedInput = JSON.parse(newFrame.toString()).attachmentId
      replacement.send(
        JSON.stringify({
          v: 1,
          type: "input",
          attachmentId: malformedInput,
          data: "/w==",
        })
      )
      assert.equal((await once(replacement, "close"))[0], 1008)

      const resizing = connect(auth)
      const [resizeFrame] = await once(resizing, "message")
      const resizeId = JSON.parse(resizeFrame.toString()).attachmentId
      resizing.send(
        JSON.stringify({
          v: 1,
          type: "resize",
          attachmentId: resizeId,
          columns: 501,
          rows: 24,
        })
      )
      assert.equal((await once(resizing, "close"))[0], 1008)
      assert.equal(manager.get(session.id).dimensions.columns, 120)

      const oversized = connect(auth)
      await once(oversized, "message")
      oversized.send("x".repeat(96 * 1024 + 1))
      assert.notEqual((await once(oversized, "close"))[0], 1000)
    } finally {
      for (const socket of sockets) socket.terminate()
      transport.shutdown()
      await manager.shutdown()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
)

test(
  "native input backpressure disconnects an overloaded viewer without blocking a healthy shell",
  { skip: process.platform !== "win32", timeout: 20_000 },
  async () => {
    const server = createServer()
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    assert.ok(address && typeof address !== "string")
    const url = `http://127.0.0.1:${address.port}`
    const token = "s".repeat(43)
    const config = validateDaemonEnvironment({ DAEMON_URL: url, DAEMON_PORT: String(address.port), DAEMON_AUTH_TOKEN: token })
    const manager = new TerminalManager()
    const transport = createDaemonTerminalTransport(server, config, manager)
    const sockets: WebSocket[] = []
    try {
      const slow = await manager.create({})
      const healthy = await manager.create({})
      const connect = (id: string) => {
        const socket = new WebSocket(url.replace("http", "ws") + "/terminals/connect", {
          headers: { Authorization: `Bearer ${token}`, "X-DevStation-Terminal-Id": id },
          handshakeTimeout: 2_000,
        })
        socket.on("error", () => undefined)
        sockets.push(socket)
        return socket
      }
      const controller = connect(slow.id)
      const [first] = await once(controller, "message")
      const attachmentId = JSON.parse(first.toString()).attachmentId as string
      let output = ""
      manager.on("output", (id: string, _sequence: number, data: Buffer) => {
        if (id === slow.id) output = (output + data.toString()).slice(-2048)
      })
      const executable = process.execPath.replaceAll("'", "''")
      const send = (data: Buffer) => controller.send(JSON.stringify({ v: 1, type: "input", attachmentId, data: data.toString("base64") }))
      send(Buffer.from(`& '${executable}' -e "console.log('TRANSPORT_SLOW_READY');setInterval(()=>{},1000)"\r`))
      for (let index = 0; index < 100 && !output.includes("TRANSPORT_SLOW_READY"); index++) await delay(50)
      assert.match(output, /TRANSPORT_SLOW_READY/)
      const oversized = Buffer.alloc(65_537, 0x78)
      const nearLimit = Buffer.alloc(65_536, 0x78)
      const overloaded = once(controller, "close")
      for (let index = 0; index < 4; index++) send(nearLimit)
      assert.equal((await overloaded)[0], 1008)
      const replacement = connect(slow.id)
      const [replaced] = await once(replacement, "message")
      const replacementId = JSON.parse(replaced.toString()).attachmentId as string
      assert.notEqual(replacementId, attachmentId)
      replacement.send(JSON.stringify({ v: 1, type: "input", attachmentId, data: "cg==" }))
      assert.equal((await once(replacement, "close"))[0], 1008)
      const healthyAttachment = manager.attach(healthy.id).attachmentId
      let healthyOutput = ""
      manager.on("output", (id: string, _sequence: number, data: Buffer) => {
        if (id === healthy.id) healthyOutput += data.toString()
      })
      manager.input(healthy.id, healthyAttachment, Buffer.from("Write-Output ('UNRELATED_'+'OK')\r"))
      for (let index = 0; index < 100 && !healthyOutput.includes("UNRELATED_OK"); index++) await delay(50)
      assert.match(healthyOutput, /UNRELATED_OK/)
      manager.detach(healthy.id, healthyAttachment)
      const limit = connect(healthy.id)
      const [limitAttached] = await once(limit, "message")
      assert.equal(JSON.parse(limitAttached.toString()).type, "attached")
      limit.send(JSON.stringify({ v: 1, type: "input", attachmentId: JSON.parse(limitAttached.toString()).attachmentId, data: oversized.toString("base64") }))
      assert.equal((await once(limit, "close"))[0], 1008)
      assert.equal((await manager.terminate(slow.id)).exit?.cleanupVerified, true)
      assert.equal((await manager.terminate(healthy.id)).exit?.cleanupVerified, true)
    } finally {
      for (const socket of sockets) socket.terminate()
      transport.shutdown()
      await manager.shutdown()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
)
