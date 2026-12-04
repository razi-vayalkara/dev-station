import { parseArgs } from "node:util"
import { EventEmitter, once } from "node:events"
import { lstat } from "node:fs/promises"
import { createLogHttpHandler } from "../lib/daemon/log-http-server.ts"
import { createTerminalWebSocketGateway } from "../lib/daemon/terminal-websocket-server.ts"
import { readBuildIdentity } from "../lib/build-identity.ts"
import { connectRuntimeControl, launcherMode } from "../lib/launcher/runtime-control.ts"
import { runtimeControlHttp } from "../lib/launcher/web-control-http.ts"
import { createWebHttpListener } from "./web-http-listener.mjs"

const managed = launcherMode()
if (managed) {
  for (const file of [".env", ".env.local", ".env.production", ".env.production.local"]) {
    const entry = await lstat(file).catch((error) => {
      if (error.code !== "ENOENT") throw error
    })
    if (entry) throw new Error("Launcher mode requires a clean packaged runtime directory.")
  }
} else {
  await import("dotenv/config")
}

const { positionals: [mode], values } = parseArgs({
  allowPositionals: true,
  options: { hostname: { type: "string" }, port: { type: "string" } },
})
const dev = mode === "dev"
const hostname = values.hostname ?? "127.0.0.1"
const rawPort = values.port ?? process.env.DEVSTATION_WEB_PORT ?? "7700"
const port = Number(rawPort)
if ((!dev && mode !== "start") || !["127.0.0.1", "::1"].includes(hostname) ||
    (managed && (dev || hostname !== "127.0.0.1")) ||
    !/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535 ||
    (process.env.DEVSTATION_WEB_PORT && Number(process.env.DEVSTATION_WEB_PORT) !== port)) {
  throw new Error("Use dev or start with a loopback hostname and the configured DevStation web port.")
}
process.env.NODE_ENV = dev ? "development" : "production"
process.env.DEVSTATION_WEB_PORT = String(port)
process.env.DEVSTATION_WEB_HOST = hostname === "::1" ? "[::1]" : hostname
const expectedHost = port === 80 ? process.env.DEVSTATION_WEB_HOST : `${process.env.DEVSTATION_WEB_HOST}:${port}`
const control = managed ? await connectRuntimeControl("web") : undefined

const { default: next } = await import("next")
const server = createWebHttpListener()
// The custom listener selects a single upgrade owner. Next registers its HMR
// handler on this emitter when it receives its first ordinary request.
const nextUpgrades = new EventEmitter()
const app = next({ dev, hostname, port, httpServer: nextUpgrades, ...(dev ? { webpack: true } : {}) })
try {
  await app.prepare()
} catch (error) {
  control?.close()
  process.exitCode = 1
  throw error
}
const nextRequest = app.getRequestHandler()
const logs = createLogHttpHandler()
const terminals = createTerminalWebSocketGateway(expectedHost)
const handleControl = control && runtimeControlHttp(control, expectedHost, port)
let stopping = false
server.on("request", (request, response) => {
  if (stopping) return response.writeHead(503, { Connection: "close" }).end()
  if (handleControl?.(request, response)) return
  if (logs.handle(request, response)) return
  void nextRequest(request, response).catch(() => {
    if (response.headersSent) response.destroy()
    else { response.statusCode = 500; response.end() }
  })
})
server.on("upgrade", (request, socket, head) => {
  if (stopping) return socket.destroy()
  if (terminals.handle(request, socket, head)) return
  if (!dev || !/^\/_next\/hmr(?:\?|$)/.test(request.url ?? "") ||
      !nextUpgrades.emit("upgrade", request, socket, head)) socket.destroy()
})
try {
  server.listen(port, hostname)
  await once(server, "listening")
} catch (error) {
  control?.close()
  process.exitCode = 1
  await app.close().catch(() => undefined)
  throw error
}
console.log(`DevStation web server listening on port ${port} (${mode}).`)

let cleanup
function shutdown() {
  if (cleanup) return cleanup
  stopping = true
  cleanup = (async () => {
    const intake = await Promise.allSettled([
      Promise.resolve().then(() => logs.shutdown()),
      Promise.resolve().then(() => terminals.shutdown()),
      new Promise((resolve, reject) => {
        const force = setTimeout(() => server.closeAllConnections(), 1500)
        server.close((error) => {
          clearTimeout(force)
          if (error) reject(error)
          else resolve()
        })
      }),
    ])
    const resources = await Promise.allSettled([
      Promise.resolve().then(() => app.close()),
      import("../lib/persistence/client.ts").then(({ disconnectDatabaseClient }) => disconnectDatabaseClient()),
    ])
    const clean = [...intake, ...resources].every((result) => result.status === "fulfilled")
    if (!clean) process.exitCode = 1
    return { status: clean ? "clean" : "uncertain" }
  })()
  return cleanup
}
if (control) {
  void control.run((operation) => {
    if (operation !== "drain") throw new Error("Unexpected web control operation.")
    return shutdown()
  }).catch(shutdown)
  await control.request("ready", { pid: process.pid, nodeVersion: process.versions.node, build: readBuildIdentity() })
}
function signalShutdown() {
  const deadline = setTimeout(() => process.exit(1), 5000)
  deadline.unref()
  void shutdown().finally(() => clearTimeout(deadline))
}
process.on("SIGINT", signalShutdown)
process.on("SIGTERM", signalShutdown)
