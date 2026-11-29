import { createServer } from "node:net"

import { ProcessControlError } from "./errors.ts"
import type { RuntimeRegistry } from "./registry.ts"

function probe(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    let settled = false
    const finish = (available: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (server.listening) server.close(() => resolve(available))
      else {
        if (!available) server.close()
        resolve(available)
      }
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref()
    server.once("error", () => finish(false))
    server.once("listening", () => finish(true))
    server.listen({ host: "127.0.0.1", port, exclusive: true })
  })
}

export async function assertPortAvailable(
  port: number | null,
  serviceId: string,
  registry: RuntimeRegistry,
  protectedPorts: ReadonlySet<number>,
  timeoutMs = 1_000
): Promise<void> {
  if (port === null) return
  if (protectedPorts.has(port)) throw new ProcessControlError("PORT_CONFLICT", "The configured port is reserved by DevStation.")
  const conflict = registry.values().find((entry) =>
    entry.serviceId !== serviceId && entry.configuredPort === port &&
    ["STARTING", "RUNNING", "STOPPING", "UNKNOWN"].includes(entry.status)
  )
  if (conflict) throw new ProcessControlError("PORT_CONFLICT", "Another managed service is using the configured port.")
  if (!(await probe(port, timeoutMs))) {
    throw new ProcessControlError("PORT_CONFLICT", "The configured port is not currently available.")
  }
}
