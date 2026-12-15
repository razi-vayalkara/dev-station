import type { IncomingMessage, ServerResponse } from "node:http"
import type { RuntimeControl } from "./runtime-control.ts"

const previewPath = "/api/runtime-control/preview"
const confirmPath = "/api/runtime-control/confirm"

async function readBody(request: IncomingMessage): Promise<unknown> {
  const length = request.headers["content-length"]
  if (
    typeof length !== "string" ||
    !/^\d{1,4}$/.test(length) ||
    Number(length) > 512
  )
    throw new Error("Invalid runtime request size.")
  const timeout = setTimeout(() => request.destroy(), 1500)
  try {
    const chunks: Buffer[] = []
    let received = 0
    for await (const chunk of request) {
      received += chunk.length
      if (received > 512) throw new Error("Invalid runtime request size.")
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } finally {
    clearTimeout(timeout)
  }
}

function respond(response: ServerResponse, status: number, body: unknown) {
  response
    .writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    })
    .end(JSON.stringify(body))
}

export function runtimeControlHttp(
  control: Pick<RuntimeControl, "request">,
  host: string,
  port: number
) {
  return (request: IncomingMessage, response: ServerResponse): boolean => {
    const path = request.url?.split("?", 1)[0]
    if (path !== previewPath && path !== confirmPath) return false
    const socket = request.socket
    if (
      request.url !== path ||
      request.method !== "POST" ||
      request.headers.host !== host ||
      request.headers.origin !== "http://" + host ||
      request.headers["sec-fetch-site"] !== "same-origin" ||
      request.headers["content-type"] !== "application/json" ||
      socket.localAddress !== "127.0.0.1" ||
      socket.remoteAddress !== "127.0.0.1" ||
      socket.localPort !== port ||
      socket.remotePort === undefined
    ) {
      respond(response, 403, { status: "denied" })
      return true
    }
    const peerPort = socket.remotePort
    void (async () => {
      let value: unknown
      try {
        value = await readBody(request)
      } catch {
        if (!response.destroyed) respond(response, 400, { status: "invalid" })
        return
      }
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        respond(response, 400, { status: "invalid" })
        return
      }
      const body = value as Record<string, unknown>
      const identifier = body.confirmationId
      if (
        path === previewPath
          ? Object.keys(body).length !== 0
          : Object.keys(body).length !== 1 ||
            typeof identifier !== "string" ||
            !/^[a-f0-9]{32}$/.test(identifier)
      ) {
        respond(response, 400, { status: "invalid" })
        return
      }
      if (socket.destroyed) return
      const result = (await control.request(
        path === previewPath ? "preview" : "confirm",
        {
          serverPort: port,
          peerPort,
          confirmationId: identifier,
        }
      )) as { status?: string }
      switch (result?.status) {
        case "preview":
          respond(response, 200, result)
          break
        case "accepted": {
          const acknowledge = () => {
            response.off("finish", acknowledge)
            response.off("close", acknowledge)
            void control.request("response-finished").catch(() => undefined)
          }
          if (response.destroyed) acknowledge()
          else {
            response.once("finish", acknowledge)
            response.once("close", acknowledge)
            respond(response, 202, result)
          }
          break
        }
        case "changed":
          respond(response, 409, result)
          break
        case "denied":
          respond(response, 403, { status: "denied" })
          break
        default:
          respond(response, 503, { status: "unavailable" })
      }
    })().catch(() => {
      if (!response.destroyed && !response.headersSent)
        respond(response, 503, { status: "unavailable" })
    })
    return true
  }
}
