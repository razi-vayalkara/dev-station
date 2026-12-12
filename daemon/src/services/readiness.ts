import { getApplicationDatabase } from "../../../lib/persistence/application-database.ts"

export interface ReadinessResult {
  ready: boolean
  latencyMs: number
  reason?: "unavailable" | "timeout"
}

export type DatabaseProbe = () => Promise<unknown>

export async function probeDatabase(): Promise<unknown> {
  const database = getApplicationDatabase()
  return database.$queryRaw`SELECT 1`
}

export function createDatabaseReadinessCheck(
  probe: DatabaseProbe = probeDatabase,
  timeoutMs = 1_500
): () => Promise<ReadinessResult> {
  let current: Promise<ReadinessResult> | undefined

  return () => {
    if (current) return current

    const startedAt = performance.now()
    const latency = () => Math.round((performance.now() - startedAt) * 10) / 10
    current = new Promise<ReadinessResult>((resolve) => {
      const timer = setTimeout(() => {
        resolve({ ready: false, latencyMs: latency(), reason: "timeout" })
      }, timeoutMs)

      // The HTTP deadline does not cancel the driver operation. Keep sharing
      // its result until the probe settles, even after returning a timeout.
      const finish = (ready: boolean) => {
        clearTimeout(timer)
        current = undefined
        resolve(
          ready
            ? { ready: true, latencyMs: latency() }
            : { ready: false, latencyMs: latency(), reason: "unavailable" }
        )
      }
      void Promise.resolve()
        .then(probe)
        .then(
          () => finish(true),
          () => finish(false)
        )
    })
    return current
  }
}
