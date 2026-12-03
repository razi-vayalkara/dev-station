import { createServer } from "node:net"

import { ProcessControlError } from "./errors.ts"
import type { RuntimeRegistry } from "./registry.ts"
import { WindowsPortAdapter } from "../ports/native.ts"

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
    entry.serviceId !== serviceId &&
    entry.configuredPort === port &&
    !entry.preparation &&
    ["STARTING", "RUNNING", "STOPPING", "UNKNOWN"].includes(entry.status)
  )
  if (conflict) throw new ProcessControlError("PORT_CONFLICT", "Another active managed service has reserved this configured port.")
  if (await probe(port, timeoutMs)) return
  if (process.platform === "win32") {
    try {
      const inventory = await new WindowsPortAdapter().inventory()
      const owner = inventory.listeners.find((listener) => listener.protocol === "TCP" && listener.localPort === port &&
        listener.addressFamily === "IPV4" && ["127.0.0.1", "0.0.0.0"].includes(listener.localAddress))
      if (owner) {
        const identity = owner.process.name ? ` by ${owner.process.name} (PID ${owner.process.pid})` : ""
        throw new ProcessControlError("PORT_CONFLICT", `The configured TCP port is currently occupied${identity}.`)
      }
    } catch (error) {
      if (error instanceof ProcessControlError) throw error
      // The bind probe preserves the existing advisory safeguard if native inspection is unavailable.
    }
  }
  throw new ProcessControlError("PORT_CONFLICT", "The configured port is not currently available.")
}
