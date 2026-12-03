"use client"

import { useEffect, useState } from "react"
import { RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { windowsAbsolutePathSchema } from "@/lib/contracts/projects"
import type { DirectoryDiscoveryResult } from "@/lib/contracts/discovery"
import { fetchDirectoryDiscovery } from "@/lib/services/discovery-browser-client"
import { ServiceApiError } from "@/lib/services/browser-client"

const invalidDirectoryCodes = new Set([
  "INVALID_SERVICE_DIRECTORY",
  "INVALID_PROJECT_DIRECTORY",
  "UNSUPPORTED_PATH",
  "PROJECT_ROOT_CHANGED",
  "DIRECTORY_NOT_FOUND",
  "DIRECTORY_NOT_ACCESSIBLE",
])

export function useDirectoryDiscovery(
  projectId: string,
  value: string,
  open: boolean
) {
  const directory = value.trim()
  const valid = windowsAbsolutePathSchema.safeParse(directory).success
  const [revision, setRevision] = useState(0)
  const identity = JSON.stringify([projectId, directory, revision])
  const [outcome, setOutcome] = useState<{
    identity: string
    result?: DirectoryDiscoveryResult
    error?: string
  }>()

  useEffect(() => {
    if (!open || !valid) return
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const result = await fetchDirectoryDiscovery(
          projectId,
          directory,
          controller.signal
        )
        if (!controller.signal.aborted) setOutcome({ identity, result })
      } catch (error) {
        if (!controller.signal.aborted)
          setOutcome({
            identity,
            error:
              error instanceof ServiceApiError
                ? error.code
                : "DISCOVERY_UNAVAILABLE",
          })
      }
    }, 350)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [directory, identity, open, projectId, valid])

  const current = outcome?.identity === identity ? outcome : undefined
  const result = current?.result
  const status = !directory
    ? "Select a working directory."
    : !valid || (current?.error && invalidDirectoryCodes.has(current.error))
      ? "Invalid working directory."
      : current?.error
        ? "Discovery unavailable. You can configure the command manually."
        : !result
          ? "Detecting technology…"
          : result.technologies.length
            ? "Technology detected."
            : "No supported stack detected."

  return {
    result,
    status,
    canRescan: valid && !!current,
    rescan: () => setRevision((value) => value + 1),
  }
}

export function ServiceDirectoryDiscovery({
  result,
  status,
  canRescan,
  rescan,
}: ReturnType<typeof useDirectoryDiscovery>) {
  const visible = new Map<string, string>()
  for (const technology of result?.technologies ?? []) {
    if (["library", "data"].includes(technology.category)) continue
    const label = technology.version
      ? technology.name + " " + technology.version
      : technology.name
    if (!visible.has(technology.id) || technology.version)
      visible.set(technology.id, label)
  }
  const items = Array.from(visible.values())
  return (
    <section
      aria-labelledby="service-technology"
      className="grid min-w-0 gap-1"
    >
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h3 id="service-technology" className="text-sm font-medium">
          Detected technology
        </h3>
        {canRescan && (
          <Button type="button" variant="ghost" size="sm" onClick={rescan}>
            <RefreshCw />
            Rescan
          </Button>
        )}
      </div>
      <p role="status" className="text-xs text-muted-foreground">
        {status}
      </p>
      {items.length > 0 && (
        <ul className="flex flex-wrap gap-1 text-xs">
          {items.slice(0, 8).map((item) => (
            <li
              key={item}
              className="max-w-full rounded-md bg-muted px-2 py-1 wrap-anywhere"
            >
              {item}
            </li>
          ))}
        </ul>
      )}
      {result?.warnings.some(
        ({ code }) => code === "PACKAGE_MANAGER_CONFLICT"
      ) && (
        <p className="text-xs text-muted-foreground">
          Package-manager evidence conflicts. Select a command manually.
        </p>
      )}
    </section>
  )
}
