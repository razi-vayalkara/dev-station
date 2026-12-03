import "dotenv/config"
import { createServer } from "node:http"
import { parseArgs } from "node:util"
import { once } from "node:events"
import { createLogHttpHandler } from "../lib/daemon/log-http-server.ts"

const { positionals: [mode], values } = parseArgs({
  allowPositionals: true,
  options: { hostname: { type: "string" }, port: { type: "string" } },
})
const dev = mode === "dev"
const hostname = values.hostname ?? "127.0.0.1"
const rawPort = values.port ?? process.env.DEVSTATION_WEB_PORT ?? "7700"
const port = Number(rawPort)
if ((!dev && mode !== "start") || !["127.0.0.1", "::1"].includes(hostname) ||
    !/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535 ||
    (process.env.DEVSTATION_WEB_PORT && Number(process.env.DEVSTATION_WEB_PORT) !== port)) {
  throw new Error("Use dev or start with a loopback hostname and the configured DevStation web port.")
}
process.env.NODE_ENV = dev ? "development" : "production"
process.env.DEVSTATION_WEB_PORT = String(port)

const { default: next } = await import("next")
const server = createServer()
const app = next({ dev, hostname, port, httpServer: server, ...(dev ? { webpack: true } : {}) })
await app.prepare()
const nextRequest = app.getRequestHandler()
const logs = createLogHttpHandler()
server.on("request", (request, response) => {
  if (logs.handle(request, response)) return
  void nextRequest(request, response).catch(() => {
    if (response.headersSent) response.destroy()
    else { response.statusCode = 500; response.end() }
  })
})
server.listen(port, hostname)
await once(server, "listening")
console.log(`DevStation web server listening on port ${port} (${mode}).`)

let stopping = false
function shutdown() {
  if (stopping) return
  stopping = true
  logs.shutdown()
  const deadline = setTimeout(() => process.exit(1), 5_000)
  deadline.unref()
  server.close(() => {
    void app.close().then(() => {
      clearTimeout(deadline)
    }).catch(() => process.exit(1))
  })
  server.closeAllConnections()
}
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)
