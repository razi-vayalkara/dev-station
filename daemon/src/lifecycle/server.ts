import type { ServerType } from "@hono/node-server"
import { serve } from "@hono/node-server"

import type { DaemonConfig } from "../config/environment.ts"
import type { createDaemonApp } from "../app.ts"

export class DaemonStartupError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "DaemonStartupError"
    this.code = code
  }
}

export class DatabaseShutdownTimeout extends Error {}

export interface DaemonController {
  readonly server: ServerType
  readonly address: { address: string; port: number }
  shutdown(): Promise<void>
}

export interface StartDaemonOptions {
  beginShutdown?: () => void
  shutdownProcesses?: () => Promise<void>
  disconnectDatabase?: () => Promise<void>
  onRuntimeError?: (error: unknown) => void
  serveHttp?: typeof serve
}

function closeServer(server: ServerType, graceMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const forceTimer = setTimeout(() => {
      if ("closeAllConnections" in server) server.closeAllConnections()
    }, graceMs)
    forceTimer.unref()

    server.close((error) => {
      clearTimeout(forceTimer)
      if (error) reject(error)
      else resolve()
    })
  })
}

async function disconnectWithin(disconnect: () => Promise<void>, graceMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.resolve().then(disconnect),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DatabaseShutdownTimeout("Database cleanup timed out.")), graceMs)
      }),
    ])
  } finally { clearTimeout(timer) }
}

export function startDaemon(
  config: DaemonConfig,
  app: ReturnType<typeof createDaemonApp>,
  options: StartDaemonOptions = {}
): Promise<DaemonController> {
  const serveHttp = options.serveHttp ?? serve

  return new Promise((resolve, reject) => {
    let settled = false
    const server = serveHttp(
      {
        fetch: app.fetch,
        hostname: config.host,
        port: config.port,
      },
      (info) => {
        settled = true
        server.off("error", handleStartupError)
        server.on("error", options.onRuntimeError ?? (() => undefined))

        if ("requestTimeout" in server) server.requestTimeout = config.requestTimeoutMs
        if ("headersTimeout" in server) server.headersTimeout = config.requestTimeoutMs

        let shutdownPromise: Promise<void> | undefined
        const controller: DaemonController = {
          server,
          address: { address: info.address, port: info.port },
          shutdown() {
            shutdownPromise ??= (async () => {
              const errors: unknown[] = []
              try { options.beginShutdown?.() } catch (error) { errors.push(error) }
              try {
                await closeServer(server, config.requestTimeoutMs)
              } catch (error) {
                errors.push(error)
              }
              try { await options.shutdownProcesses?.() } catch (error) { errors.push(error) }
              try {
                if (options.disconnectDatabase) await disconnectWithin(options.disconnectDatabase, config.requestTimeoutMs)
              } catch (error) {
                // The executable must recognize a driver that can still hold the event loop open.
                if (error instanceof DatabaseShutdownTimeout) throw error
                errors.push(error)
              }
              if (errors.length) throw errors[0]
            })()
            return shutdownPromise
          },
        }
        resolve(controller)
      }
    )

    function handleStartupError(error: NodeJS.ErrnoException) {
      if (settled) return
      settled = true
      const code = error.code ?? "STARTUP_FAILED"
      const message =
        code === "EADDRINUSE"
          ? `Daemon port ${config.port} is already in use.`
          : "The daemon HTTP server could not start."
      reject(new DaemonStartupError(code, message))
    }

    server.once("error", handleStartupError)
  })
}

export function installShutdownHandlers(
  controller: DaemonController,
  onFailure: (error: unknown) => void = console.error
): () => void {
  let signalHandled = false
  const handleSignal = () => {
    if (signalHandled) return
    signalHandled = true
    void controller
      .shutdown()
      .then(() => {
        process.exitCode = 0
      })
      .catch((error) => {
        onFailure(error)
        process.exitCode = 1
      })
  }

  process.on("SIGINT", handleSignal)
  process.on("SIGTERM", handleSignal)

  return () => {
    process.off("SIGINT", handleSignal)
    process.off("SIGTERM", handleSignal)
  }
}
