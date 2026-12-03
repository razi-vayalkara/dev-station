import type { DaemonConnectionState } from "@/lib/contracts/daemon"
import type { ProjectRuntimeSummary } from "@/lib/contracts/runtime"

export const PRIMARY_RAIL_WIDTH = 56
export const RUNTIME_CACHE_FRESH_MS = 15_000

export type ApplicationModule = "projects" | "ports" | "settings" | "other"

export type ProjectRuntimePresentation = {
  state:
    | "unavailable"
    | "loading"
    | "none"
    | "failed"
    | "transitioning"
    | "running"
    | "stopped"
    | "partial"
  label: string
}

export function moduleFromPathname(pathname: string): ApplicationModule {
  if (
    pathname === "/" ||
    pathname === "/projects" ||
    pathname.startsWith("/projects/")
  )
    return "projects"
  if (pathname === "/ports" || pathname.startsWith("/ports/")) return "ports"
  if (pathname === "/settings" || pathname.startsWith("/settings/"))
    return "settings"
  return "other"
}

export function projectIdFromPathname(pathname: string): string | undefined {
  const match = /^\/projects\/([^/?#]+)(?:\/services\/[^/?#]+)?\/?$/.exec(
    pathname
  )
  if (!match || match[1] === "new") return undefined
  return decodeURIComponent(match[1])
}

export function serviceIdFromPathname(pathname: string): string | undefined {
  const match = /^\/projects\/[^/?#]+\/services\/([^/?#]+)\/?$/.exec(pathname)
  return match ? decodeURIComponent(match[1]) : undefined
}

export function aggregateProjectRuntime({
  serviceCount,
  summary,
  daemonState,
  pending = false,
  error = false,
  dataUpdatedAt = 0,
  now = Date.now(),
}: {
  serviceCount: number
  summary?: ProjectRuntimeSummary
  daemonState?: DaemonConnectionState
  pending?: boolean
  error?: boolean
  dataUpdatedAt?: number
  now?: number
}): ProjectRuntimePresentation {
  if (pending && !summary) return { state: "loading", label: "Runtime loading" }
  if (
    error ||
    daemonState !== "connected" ||
    !summary ||
    !dataUpdatedAt ||
    now - dataUpdatedAt > RUNTIME_CACHE_FRESH_MS ||
    summary.total !== serviceCount
  )
    return { state: "unavailable", label: "Runtime unavailable" }
  if (serviceCount === 0)
    return { state: "none", label: "No configured services" }
  if (summary.failed > 0)
    return { state: "failed", label: "One or more services failed" }
  if (summary.unknown > 0)
    return { state: "unavailable", label: "Service ownership unknown" }
  if (summary.preparing > 0 || summary.starting > 0 || summary.stopping > 0)
    return { state: "transitioning", label: "Services transitioning" }
  if (summary.running === summary.total)
    return { state: "running", label: "All services running" }
  if (summary.stopped === summary.total)
    return { state: "stopped", label: "All services stopped" }
  return { state: "partial", label: "Some services running" }
}
