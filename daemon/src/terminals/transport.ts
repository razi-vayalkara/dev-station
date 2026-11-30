import { createHash, timingSafeEqual } from "node:crypto"
import type { IncomingMessage, Server } from "node:http"
import { WebSocket, WebSocketServer } from "ws"
import type { DaemonConfig } from "../config/environment.ts"
import {
  terminalClientMessageSchema,
  terminalIdSchema,
} from "../../../lib/contracts/terminals.ts"
import { TerminalManager, TerminalManagerError } from "./manager.ts"

const MAX_CONNECTIONS = 16,
  HEARTBEAT_MS = 15_000
const inputDecoder = new TextDecoder("utf-8", { fatal: true })
function token(value: string) {
  return createHash("sha256").update(value).digest()
}
function authorized(request: IncomingMessage, config: DaemonConfig) {
  const header = request.headers.authorization
  return (
    request.headers.host === config.expectedHost &&
    !request.headers.origin &&
    header?.startsWith("Bearer ") === true &&
    timingSafeEqual(token(header.slice(7)), token(config.authToken))
  )
}

export function createDaemonTerminalTransport(
  server: Server,
  config: DaemonConfig,
  manager: TerminalManager
) {
  const sockets = new Set<WebSocket>()
  manager.setMaxListeners(MAX_CONNECTIONS + 2)
  const webSockets = new WebSocketServer({
    noServer: true,
    maxPayload: 96 * 1024,
    perMessageDeflate: false,
    clientTracking: false,
  })
  const upgrade = (
    request: IncomingMessage,
    socket: import("node:stream").Duplex,
    head: Buffer
  ) => {
    let url: URL
    try {
      url = new URL(
        request.url ?? "",
        `http://${request.headers.host ?? "invalid"}`
      )
    } catch {
      socket.destroy()
      return
    }
    if (request.url !== "/terminals/connect") {
      socket.destroy()
      return
    }
    const id = terminalIdSchema.safeParse(
      request.headers["x-devstation-terminal-id"]
    )
    if (
      request.method !== "GET" ||
      url.search ||
      !authorized(request, config) ||
      !id.success ||
      sockets.size >= MAX_CONNECTIONS
    ) {
      socket.destroy()
      return
    }
    webSockets.handleUpgrade(request, socket, head, (ws) => {
      let attachmentId: string
      let next: number
      sockets.add(ws)
      ws.once("close", () => sockets.delete(ws))
      ws.on("error", () => ws.terminate())
      let force: ReturnType<typeof setTimeout> | undefined
      const close = (code: number, reason: string) => {
        if (force || ws.readyState !== WebSocket.OPEN) return
        ws.close(code, reason)
        force = setTimeout(() => ws.terminate(), 500)
        force.unref()
      }
      ws.once("close", () => clearTimeout(force))
      try {
        const attached = manager.attach(id.data)
        attachmentId = attached.attachmentId
        next = attached.snapshot.gap ? attached.snapshot.latestSequence + 1 : 1
        ws.send(
          JSON.stringify({
            v: 1,
            type: "attached",
            attachmentId,
            session: attached.snapshot.metadata,
            restoration: {
              kind: "raw-replay",
              gap: attached.snapshot.gap,
              latestSequence: attached.snapshot.latestSequence,
            },
          })
        )
      } catch (error) {
        close(
          1008,
          error instanceof TerminalManagerError ? error.code : "ATTACH_FAILED"
        )
        return
      }
      let alive = true
      let ackTimer: ReturnType<typeof setTimeout> | undefined
      let exit: unknown
      const pump = () => {
        if (ackTimer || ws.readyState !== WebSocket.OPEN) return
        const chunk = manager.readOutput(id.data, next)
        if (chunk === null) {
          close(1013, "OUTPUT_GAP")
          return
        }
        if (!chunk) {
          if (exit)
            ws.send(
              JSON.stringify({ v: 1, type: "exit", attachmentId, exit }),
              () => close(1000, "TERMINAL_EXIT")
            )
          return
        }
        ackTimer = setTimeout(() => ws.terminate(), 30_000)
        ackTimer.unref()
        ws.send(
          JSON.stringify({
            v: 1,
            type: "output",
            attachmentId,
            sequence: next,
            data: chunk.data.toString("base64"),
          })
        )
      }
      const output = (terminalId: string) => {
        if (terminalId === id.data) pump()
      }
      const exited = (terminalId: string, info: unknown) => {
        if (terminalId === id.data) {
          exit = info
          pump()
        }
      }
      manager.on("output", output)
      manager.on("exit", exited)
      ws.on("pong", () => {
        alive = true
      })
      ws.on("message", (raw, binary) => {
        const rawLength = Array.isArray(raw)
          ? raw.reduce((total, item) => total + item.byteLength, 0)
          : raw.byteLength
        if (binary || rawLength > 96 * 1024) {
          close(1008, "TEXT_PROTOCOL_REQUIRED")
          return
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(raw.toString())
        } catch {
          close(1007, "INVALID_MESSAGE")
          return
        }
        const message = terminalClientMessageSchema.safeParse(parsed)
        if (!message.success || message.data.attachmentId !== attachmentId) {
          close(1008, "INVALID_MESSAGE")
          return
        }
        try {
          if (message.data.type === "input") {
            const data = Buffer.from(message.data.data, "base64")
            if (
              data.toString("base64") !== message.data.data ||
              data.byteLength > 65_536
            )
              throw new Error()
            inputDecoder.decode(data)
            manager.input(id.data, attachmentId, data)
          } else if (message.data.type === "resize")
            manager.resize(
              id.data,
              attachmentId,
              message.data.columns,
              message.data.rows
            )
          else if (message.data.type === "ack") {
            if (!ackTimer || message.data.sequence !== next) throw new Error()
            clearTimeout(ackTimer)
            ackTimer = undefined
            next++
            pump()
          }
        } catch {
          close(1008, "MESSAGE_REJECTED")
        }
      })
      const heartbeat = setInterval(() => {
        if (!alive) {
          ws.terminate()
          return
        }
        alive = false
        ws.ping()
      }, HEARTBEAT_MS)
      heartbeat.unref()
      ws.once("close", () => {
        clearTimeout(ackTimer)
        clearInterval(heartbeat)
        manager.off("output", output)
        manager.off("exit", exited)
        manager.detach(id.data, attachmentId)
      })
      pump()
    })
  }
  server.on("upgrade", upgrade)
  return {
    shutdown() {
      server.off("upgrade", upgrade)
      for (const ws of sockets) ws.close(1001, "DAEMON_SHUTDOWN")
      setTimeout(() => {
        for (const ws of sockets) ws.terminate()
      }, 500).unref()
      webSockets.close()
    },
  }
}
