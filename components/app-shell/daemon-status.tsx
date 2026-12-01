"use client"

import { useQuery } from "@tanstack/react-query"
import {
  CircleCheck,
  CircleDashed,
  CircleOff,
  RotateCw,
  TriangleAlert,
  Unplug,
  type LucideIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import type { DaemonConnectionState } from "@/lib/contracts/daemon"
import { fetchDaemonStatus } from "@/lib/daemon/browser-client"

const presentation: Record<
  DaemonConnectionState,
  { label: string; icon: LucideIcon; className?: string }
> = {
  not_configured: { label: "Daemon not configured", icon: CircleOff },
  connecting: {
    label: "Daemon connecting",
    icon: CircleDashed,
    className: "text-amber-600 dark:text-amber-400",
  },
  connected: {
    label: "Daemon connected",
    icon: CircleCheck,
    className: "text-emerald-600 dark:text-emerald-400",
  },
  degraded: {
    label: "Daemon degraded",
    icon: TriangleAlert,
    className: "text-amber-600 dark:text-amber-400",
  },
  disconnected: {
    label: "Daemon disconnected",
    icon: Unplug,
    className: "text-destructive",
  },
}

export function DaemonStatus() {
  const query = useQuery({
    queryKey: ["daemon", "status"],
    queryFn: ({ signal }) => fetchDaemonStatus(signal),
    refetchInterval: (currentQuery) => {
      const state = currentQuery.state.data?.state
      if (state === "connected") return 15_000
      if (state === "degraded") return 10_000
      return 5_000
    },
    retry: 1,
  })

  const status = query.isPending
    ? {
        state: "connecting" as const,
        message: "Checking the local daemon connection.",
      }
    : query.isError
      ? {
          state: "disconnected" as const,
          message: "Daemon status gateway is unavailable.",
        }
      : query.data

  const item = presentation[status.state]
  const Icon = item.icon
  const canRetry =
    status.state === "degraded" || status.state === "disconnected"

  return (
    <span
      className={`flex items-center gap-1.5 ${item.className ?? ""}`}
      data-daemon-state={status.state}
      title={status.message}
      aria-live="polite"
      aria-atomic="true"
    >
      <Icon
        aria-hidden="true"
        className={`size-3.5 ${status.state === "connecting" ? "animate-spin" : ""}`}
      />
      <span>{item.label}</span>
      {canRetry ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Retry daemon connection"
          title="Retry daemon connection"
          disabled={query.isFetching}
          onClick={() => void query.refetch({ cancelRefetch: true })}
        >
          <RotateCw aria-hidden="true" />
        </Button>
      ) : null}
    </span>
  )
}
