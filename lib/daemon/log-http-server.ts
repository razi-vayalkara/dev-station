import { once } from "node:events"
import type { IncomingMessage, ServerResponse } from "node:http"
import { serviceIdSchema } from "../contracts/services.ts"
import { handleLogGateway } from "./log-gateway.ts"

const streamPath = /^\/api\/projects\/([^/?]+)\/services\/([^/?]+)\/logs\/stream(?:\?.*)?$/

function reject(response: ServerResponse, status: number, code: string, message: string) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(status === 405 ? { Allow: "GET" } : {}),
  })
  response.end(JSON.stringify({ ok: false, error: { code, message } }))
}

export function createLogHttpHandler({
  globalLimit = 64, serviceLimit = 8, writeTimeoutMs = 30_000, gateway = handleLogGateway,
} = {}) {
  let stopping = false
  const active = new Set<() => void>()
  const services = new Map<string, number>()

  return {
    get size() { return active.size },
    shutdown() {
      stopping = true
      for (const destroy of active) destroy()
    },
    handle(incoming: IncomingMessage, outgoing: ServerResponse): boolean {
      const target = incoming.url ?? ""
      const match = streamPath.exec(target)
      if (!match) return false
      if (incoming.method !== "GET") {
        reject(outgoing, 405, "METHOD_NOT_ALLOWED", "The HTTP method is not supported.")
        return true
      }
      const [, projectId, serviceId] = match
      const parsed = serviceIdSchema.safeParse(serviceId)
      if (!parsed.success) {
        reject(outgoing, 400, "INVALID_REQUEST", "The service identifier is invalid.")
        return true
      }
      if (stopping) {
        reject(outgoing, 503, "LOG_SHUTTING_DOWN", "The web server is shutting down.")
        return true
      }
      const key = parsed.data.toLowerCase()
      const count = services.get(key) ?? 0
      if (active.size >= globalLimit || count >= serviceLimit) {
        reject(outgoing, 429, "SUBSCRIBER_LIMIT", "Too many log viewers are connected. Try again shortly.")
        return true
      }

      const signal = new AbortController()
      const socket = incoming.socket
      let released = false
      let forced = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const clearDeadline = () => clearTimeout(timer)
      const destroy = () => {
        if (released || forced) return
        forced = true
        clearDeadline()
        signal.abort()
        socket.destroy()
      }
      const release = () => {
        if (released) return
        released = true
        clearDeadline()
        signal.abort()
        active.delete(destroy)
        const remaining = services.get(key)! - 1
        if (remaining) services.set(key, remaining)
        else services.delete(key)
        socket.off("close", release)
        outgoing.off("finish", finish)
        outgoing.off("close", close)
        outgoing.off("error", destroy)
      }
      const finish = () => {
        // A forced close is accounted for until the socket confirms closure.
        if (!forced) release()
      }
      const close = () => {
        if (outgoing.writableFinished && !forced) release()
        else destroy()
      }
      const armDeadline = () => {
        clearDeadline()
        timer = setTimeout(destroy, writeTimeoutMs)
        timer.unref()
      }
      services.set(key, count + 1)
      active.add(destroy)
      socket.once("close", release)
      outgoing.once("finish", finish)
      outgoing.once("close", close)
      outgoing.on("error", destroy)

      async function forward() {
        const headers = new Headers()
        for (const name of ["host", "origin"]) {
          const value = incoming.headers[name]
          if (typeof value === "string") headers.set(name, value)
        }
        const request = new Request(new URL(target, "http://127.0.0.1"), { headers, signal: signal.signal })
        const upstream = await gateway(request, { projectId, serviceId, stream: true })
        if (signal.signal.aborted) {
          await upstream.body?.cancel().catch(() => undefined)
          return
        }
        outgoing.writeHead(upstream.status, Object.fromEntries(upstream.headers))
        const reader = upstream.body?.getReader()
        if (reader) {
          const cancel = () => { void reader.cancel().catch(() => undefined) }
          signal.signal.addEventListener("abort", cancel, { once: true })
          try {
            while (!signal.signal.aborted) {
              const result = await reader.read()
              if (result.done || signal.signal.aborted) break
              if (!outgoing.write(result.value)) {
                armDeadline()
                await once(outgoing, "drain", { signal: signal.signal })
                clearDeadline()
              }
            }
          } finally {
            signal.signal.removeEventListener("abort", cancel)
            try { await reader.cancel() } catch { /* The transport can already be closed. */ }
            reader.releaseLock()
          }
        }
        if (!signal.signal.aborted) {
          armDeadline()
          outgoing.end()
        }
      }
      void forward().catch(() => {
        if (signal.signal.aborted) return
        if (outgoing.headersSent) destroy()
        else {
          armDeadline()
          reject(outgoing, 502, "LOG_STREAM_FAILED", "The log stream could not be forwarded.")
        }
      })
      return true
    },
  }
}
