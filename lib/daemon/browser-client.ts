import { daemonStatusResponseSchema, type DaemonStatusData } from "../contracts/daemon"

export async function fetchDaemonStatus(signal?: AbortSignal): Promise<DaemonStatusData> {
  const response = await fetch("/api/daemon/status", {
    method: "GET",
    headers: { Accept: "application/json" },
    cache: "no-store",
    signal,
  })

  const parsed = daemonStatusResponseSchema.safeParse(await response.json())
  if (!response.ok || !parsed.success) {
    throw new Error("Daemon status is temporarily unavailable.")
  }
  return parsed.data.data
}
