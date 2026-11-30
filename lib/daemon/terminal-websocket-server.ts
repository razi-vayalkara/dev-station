import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import { WebSocket, WebSocketServer, type RawData } from "ws"
import { validateDaemonEnvironment } from "../../daemon/src/config/environment.ts"
import { consumeTerminalTicket } from "./terminal-ticket.ts"

const MAX_PENDING = 16
const MAX_CONNECTIONS = 16
const MAX_BUFFERED = 256 * 1024

export function createTerminalWebSocketGateway(expectedHost: string) {
  let pending = 0
  let stopping = false
  const leases = new Set<() => void>()
  const browserServer = new WebSocketServer({
    noServer: true,
    maxPayload: 96 * 1024,
    perMessageDeflate: false,
    clientTracking: false,
    handleProtocols: () => "devstation-terminal-v1",
  })

  function handle(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): boolean {
    if (request.url?.split("?", 1)[0] !== "/api/terminals/connect") return false
    const protocols =
      request.headers["sec-websocket-protocol"]
        ?.split(",")
        .map((item) => item.trim()) ?? []
    if (
      stopping ||
      request.url !== "/api/terminals/connect" ||
      request.method !== "GET" ||
      request.headers.host !== expectedHost ||
      request.headers.origin !== `http://${expectedHost}` ||
      request.headers.upgrade?.toLowerCase() !== "websocket" ||
      !request.headers.connection?.split(",").some((value) => value.trim().toLowerCase() === "upgrade") ||
      request.headers["sec-websocket-version"] !== "13" ||
      !/^[A-Za-z0-9+/]{22}==$/.test(request.headers["sec-websocket-key"] ?? "") ||
      head.byteLength > 96 * 1024 ||
      protocols.length !== 2 ||
      protocols[0] !== "devstation-terminal-v1" ||
      pending >= MAX_PENDING ||
      leases.size >= MAX_CONNECTIONS
    ) {
      socket.destroy()
      return true
    }

    let terminalId: string | undefined
    let config
    try {
      config = validateDaemonEnvironment()
      terminalId = consumeTerminalTicket(protocols[1])
    } catch {
      socket.destroy()
      return true
    }
    if (!terminalId) {
      socket.destroy()
      return true
    }

    const daemonUrl = new URL("/terminals/connect", config.url)
    daemonUrl.protocol = "ws:"
    const daemon = new WebSocket(daemonUrl, {
      perMessageDeflate: false,
      maxPayload: 96 * 1024,
      handshakeTimeout: 5_000,
      headers: {
        Authorization: `Bearer ${config.authToken}`,
        "X-DevStation-Terminal-Id": terminalId,
      },
    })
    let browser: WebSocket | undefined
    let downstreamClosed = false,
      upstreamClosed = false,
      opening = true,
      cancelled = false
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const deadline = setTimeout(fail, 5_000)
    deadline.unref()
    pending++
    leases.add(fail)

    function finishOpening() {
      if (!opening) return
      opening = false
      pending--
      clearTimeout(deadline)
    }
    function release() {
      if (!downstreamClosed || !upstreamClosed) return
      finishOpening()
      leases.delete(fail)
    }
    function fail() {
      if (cancelled) return
      cancelled = true
      clearTimeout(deadline)
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      socket.destroy()
      if (daemon.readyState !== WebSocket.CLOSED) daemon.terminate()
    }
    function forward(destination: WebSocket, data: RawData, binary: boolean) {
      if (cancelled) return
      const length = Array.isArray(data)
        ? data.reduce((total, item) => total + item.byteLength, 0)
        : data.byteLength
      if (
        destination.readyState !== WebSocket.OPEN ||
        destination.bufferedAmount + length > MAX_BUFFERED ||
        timers.size >= 128
      ) {
        fail()
        return
      }
      const timer = setTimeout(fail, 30_000)
      timer.unref()
      timers.add(timer)
      destination.send(data, { binary }, (error) => {
        timers.delete(timer)
        clearTimeout(timer)
        if (error) fail()
      })
    }
    socket.once("close", () => {
      downstreamClosed = true
      fail()
      release()
    })
    // Upgrade sockets have no HTTP parser consuming their readable side.
    // Observe FIN during upstream negotiation and reject pre-handshake data.
    socket.once("end", fail)
    socket.on("data", fail)
    socket.on("error", fail)
    daemon.on("error", fail)
    daemon.once("unexpected-response", (_request, response) => {
      response.destroy()
      fail()
    })
    daemon.once("close", (code, reason) => {
      upstreamClosed = true
      if (
        !cancelled &&
        browser?.readyState === WebSocket.OPEN &&
        [1000, 1001, 1007, 1008, 1009, 1013].includes(code)
      ) {
        browser.close(code, reason)
        const timer = setTimeout(fail, 500)
        timer.unref()
        timers.add(timer)
      } else fail()
      release()
    })
    daemon.once("open", () => {
      if (cancelled || socket.destroyed) {
        fail()
        return
      }
      socket.off("data", fail)
      browserServer.handleUpgrade(request, socket, head, (accepted) => {
        browser = accepted
        finishOpening()
        browser.on("error", fail)
        browser.on("message", (data, binary) => forward(daemon, data, binary))
      })
    })
    daemon.on("message", (data, binary) => {
      if (browser) forward(browser, data, binary)
      else fail()
    })
    return true
  }
  return {
    handle,
    shutdown() {
      stopping = true
      for (const close of leases) close()
      browserServer.close()
    },
  }
}
