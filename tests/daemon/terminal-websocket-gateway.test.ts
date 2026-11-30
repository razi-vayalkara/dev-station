import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer as httpServer } from "node:http"
import { createServer as tcpServer, type Socket } from "node:net"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { WebSocket } from "ws"
import { issueTerminalTicket } from "../../lib/daemon/terminal-ticket.ts"
import { createTerminalWebSocketGateway } from "../../lib/daemon/terminal-websocket-server.ts"

test(
  "pending terminal upgrades reserve capacity and downstream cancellation reclaims the upstream sockets",
  { timeout: 12_000 },
  async () => {
    const nativeSockets = new Set<Socket>()
    let accepted = 0
    const upstream = tcpServer((socket) => {
      accepted++
      nativeSockets.add(socket)
      socket.on("data", () => undefined)
      socket.once("error", () => socket.destroy())
      socket.once("close", () => nativeSockets.delete(socket))
    })
    upstream.listen(0, "127.0.0.1")
    await once(upstream, "listening")
    const upstreamAddress = upstream.address()
    assert.ok(upstreamAddress && typeof upstreamAddress !== "string")
    const env = {
      DAEMON_AUTH_TOKEN: "c".repeat(43),
      DAEMON_HOST: "127.0.0.1",
      DAEMON_PORT: String(upstreamAddress.port),
      DAEMON_URL: `http://127.0.0.1:${upstreamAddress.port}`,
    }
    const saved = Object.fromEntries(
      Object.keys(env).map((key) => [key, process.env[key]])
    )
    Object.assign(process.env, env)

    const web = httpServer()
    web.listen(0, "127.0.0.1")
    await once(web, "listening")
    const address = web.address()
    assert.ok(address && typeof address !== "string")
    const host = `127.0.0.1:${address.port}`
    const gateway = createTerminalWebSocketGateway(host)
    web.on("upgrade", (request, socket, head) => {
      if (!gateway.handle(request, socket, head)) socket.destroy()
    })
    const clients: WebSocket[] = []
    const connect = () => {
      const { ticket } = issueTerminalTicket(
        "8d57f053-2e72-4b3d-a2da-079eeeb2fac7",
        env
      )
      const ws = new WebSocket(
        `ws://${host}/api/terminals/connect`,
        ["devstation-terminal-v1", ticket],
        { origin: `http://${host}` }
      )
      ws.on("error", () => undefined)
      clients.push(ws)
      return ws
    }
    async function waitFor(condition: () => boolean) {
      for (let index = 0; index < 80 && !condition(); index++) await delay(20)
      assert.ok(condition())
    }
    try {
      for (let index = 0; index < 16; index++) connect()
      await waitFor(() => nativeSockets.size === 16)
      const excess = connect()
      assert.equal(
        await new Promise((resolve) => excess.once("close", resolve)),
        1006
      )
      assert.equal(accepted, 16)
      for (const ws of clients)
        if (ws.readyState !== WebSocket.CLOSED) ws.terminate()
      await waitFor(() => nativeSockets.size === 0)
      connect()
      await waitFor(() => accepted === 17)
    } finally {
      gateway.shutdown()
      for (const ws of clients)
        if (ws.readyState !== WebSocket.CLOSED) ws.terminate()
      for (const socket of nativeSockets) socket.destroy()
      await Promise.all([
        new Promise<void>((resolve) => upstream.close(() => resolve())),
        new Promise<void>((resolve) => web.close(() => resolve())),
      ])
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }
)
