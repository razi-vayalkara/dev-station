"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  AlertTriangle,
  LoaderCircle,
  RefreshCw,
  Search,
  Shield,
  Unplug,
} from "lucide-react"
import { useMemo, useState } from "react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type {
  ListenerOwnershipKind,
  LocalListener,
  NetworkProtocol,
} from "@/lib/contracts/ports"
import {
  fetchPortInventory,
  inspectPort,
  PortApiError,
  portKeys,
  terminatePort,
} from "@/lib/ports/browser-client"
import { runtimeKeys } from "@/lib/services/runtime-browser-client"

const ownerships: Array<ListenerOwnershipKind | "ALL"> = [
  "ALL",
  "MANAGED",
  "EXTERNAL",
  "PROTECTED",
  "UNKNOWN",
]
const protocols: Array<NetworkProtocol | "ALL"> = ["ALL", "TCP", "UDP"]

function label(value: string) {
  return value.charAt(0) + value.slice(1).toLowerCase()
}

function ListenerAction({
  listener,
  onResult,
}: {
  listener: LocalListener
  onResult: (message: string) => void
}) {
  const client = useQueryClient()
  const [confirmation, setConfirmation] = useState<LocalListener | null>(null)
  const [message, setMessage] = useState("")
  const inspect = useMutation({
    mutationFn: () => inspectPort(listener.localPort),
    retry: false,
    onSuccess: (result) => {
      const current = result.listeners.find((item) => item.id === listener.id)
      if (!current?.termination.confirmationId)
        setMessage(
          current?.termination.reason ??
            "The listener changed. Refresh and try again."
        )
      else {
        setMessage("")
        setConfirmation(current)
      }
    },
    onError: (error) =>
      setMessage(
        error instanceof PortApiError
          ? error.message
          : "The listener could not be inspected."
      ),
  })
  const terminate = useMutation({
    mutationFn: (id: string) => terminatePort(id),
    retry: false,
    onSuccess: (result) => {
      onResult(result.message)
      setConfirmation(null)
      if (result.runtime)
        void client.invalidateQueries({
          queryKey: runtimeKeys.project(result.runtime.projectId),
        })
    },
    onError: (error) => {
      setConfirmation(null)
      setMessage(
        error instanceof PortApiError
          ? error.message
          : "Termination could not be verified. Inspect again."
      )
      if (listener.ownership.projectId)
        void client.invalidateQueries({
          queryKey: runtimeKeys.project(listener.ownership.projectId),
        })
    },
    onSettled: () => client.invalidateQueries({ queryKey: portKeys.all }),
  })
  if (!listener.termination.eligible)
    return (
      <span className="text-xs text-muted-foreground">
        {listener.termination.reason}
      </span>
    )
  return (
    <div className="grid justify-items-end gap-2">
      {!confirmation && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={inspect.isPending}
          onClick={() => inspect.mutate()}
        >
          {inspect.isPending ? (
            <LoaderCircle className="animate-spin" />
          ) : (
            <Unplug />
          )}
          Inspect to stop
        </Button>
      )}
      {confirmation && (
        <div className="grid max-w-sm gap-2 rounded-lg bg-destructive/10 p-3 text-sm">
          <p>
            {confirmation.ownership.kind === "MANAGED"
              ? `Stop the complete ${confirmation.ownership.serviceName ?? "managed"} execution?`
              : `Force-stop ${confirmation.process.name ?? "this external process"} (PID ${confirmation.process.pid})? Unsaved state may be lost.`}
          </p>
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => setConfirmation(null)}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={terminate.isPending}
              onClick={() =>
                terminate.mutate(confirmation.termination.confirmationId!)
              }
            >
              {terminate.isPending && <LoaderCircle className="animate-spin" />}
              {confirmation.ownership.kind === "MANAGED"
                ? "Stop service"
                : "Terminate process"}
            </Button>
          </div>
        </div>
      )}
      {message && (
        <p role="status" className="max-w-sm text-xs text-muted-foreground">
          {message}
        </p>
      )}
    </div>
  )
}

function ListenerCard({
  listener,
  onResult,
  stale,
}: {
  listener: LocalListener
  onResult: (message: string) => void
  stale: boolean
}) {
  return (
    <article className="grid gap-4 rounded-lg border p-4 lg:grid-cols-[7rem_1fr_auto] lg:items-center">
      <div>
        <p className="font-mono text-xl font-semibold">{listener.localPort}</p>
        <p className="font-mono text-xs text-muted-foreground">
          {listener.protocol} ·{" "}
          {listener.addressFamily === "IPV4" ? "IPv4" : "IPv6"}
        </p>
      </div>
      <div className="grid min-w-0 gap-1 text-sm">
        <p className="truncate font-mono" title={listener.localAddress}>
          {listener.localAddress}
        </p>
        <p>
          <span className="font-medium">
            {listener.process.name ?? "Unresolved process"}
          </span>{" "}
          <span className="font-mono text-xs text-muted-foreground">
            PID {listener.process.pid}
          </span>
        </p>
        <p className="text-xs text-muted-foreground">
          {label(listener.ownership.kind)}
          {listener.ownership.kind === "MANAGED"
            ? ` · ${listener.ownership.projectName} / ${listener.ownership.serviceName}`
            : ""}
        </p>
      </div>
      {stale ? (
        <p className="text-xs text-muted-foreground">
          Refresh before inspecting this listener.
        </p>
      ) : (
        <ListenerAction listener={listener} onResult={onResult} />
      )}
    </article>
  )
}

export function PortsDashboard({
  initialSearch = "",
}: {
  initialSearch?: string
}) {
  const [search, setSearch] = useState(initialSearch)
  const [lastResult, setLastResult] = useState("")
  const [protocol, setProtocol] = useState<NetworkProtocol | "ALL">("ALL")
  const [ownership, setOwnership] = useState<ListenerOwnershipKind | "ALL">(
    "ALL"
  )
  const query = useQuery({
    queryKey: portKeys.all,
    queryFn: ({ signal }) => fetchPortInventory(signal),
    staleTime: 5_000,
    retry: (count) => count < 1,
  })
  const listeners = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return (query.data?.listeners ?? []).filter((listener) => {
      if (protocol !== "ALL" && listener.protocol !== protocol) return false
      if (ownership !== "ALL" && listener.ownership.kind !== ownership)
        return false
      if (!needle) return true
      return [
        listener.localPort,
        listener.localAddress,
        listener.process.pid,
        listener.process.name,
        listener.ownership.projectName,
        listener.ownership.serviceName,
      ].some((value) =>
        String(value ?? "")
          .toLowerCase()
          .includes(needle)
      )
    })
  }, [query.data, search, protocol, ownership])

  if (query.isLoading)
    return (
      <div className="grid gap-3">
        <div className="h-24 animate-pulse rounded-lg bg-muted" />
        <div className="h-24 animate-pulse rounded-lg bg-muted" />
      </div>
    )
  if (query.isError && !query.data) {
    const disconnected =
      query.error instanceof PortApiError &&
      ["DAEMON_UNAVAILABLE", "DAEMON_NOT_CONFIGURED"].includes(query.error.code)
    return (
      <div className="grid justify-items-start gap-3 rounded-xl border bg-destructive/5 p-5">
        <AlertTriangle className="text-destructive" />
        <h2 className="font-medium">
          {disconnected ? "Daemon disconnected" : "Listener inspection failed"}
        </h2>
        <p className="text-sm text-muted-foreground">
          No empty inventory has been assumed.{" "}
          {disconnected
            ? "Start the local daemon and retry on this page."
            : "The operating-system inventory could not be verified."}
        </p>
        <Button variant="outline" onClick={() => query.refetch()}>
          Retry
        </Button>
      </div>
    )
  }
  const data = query.data!
  return (
    <div className="grid gap-5">
      <section className="grid gap-3 rounded-xl border p-4">
        {query.isError && (
          <p role="alert" className="text-sm text-destructive">
            Refresh failed. Showing the last successful snapshot.
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">
            Last inspected{" "}
            <time dateTime={data.inspectedAt}>
              {new Date(data.inspectedAt).toLocaleTimeString()}
            </time>
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={query.isFetching}
            onClick={() => query.refetch()}
          >
            {query.isFetching ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <RefreshCw />
            )}
            Refresh
          </Button>
        </div>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <div>
            <dt className="text-xs text-muted-foreground">Listeners</dt>
            <dd className="font-mono text-lg">{data.summary.listeners}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Unique ports</dt>
            <dd className="font-mono text-lg">{data.summary.uniquePorts}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Processes</dt>
            <dd className="font-mono text-lg">
              {data.summary.uniqueProcesses}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">TCP</dt>
            <dd className="font-mono text-lg">{data.summary.tcp}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">UDP</dt>
            <dd className="font-mono text-lg">{data.summary.udp}</dd>
          </div>
        </dl>
        {data.truncated && (
          <p
            role="status"
            className="flex items-center gap-2 text-sm text-amber-700 dark:text-amber-400"
          >
            <AlertTriangle className="size-4" />
            This is a partial inventory.
          </p>
        )}
      </section>
      <section className="grid gap-3">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label="Search listeners"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search port, address, PID, process, project, or service"
            className="pl-9"
          />
        </div>
        <div className="flex flex-wrap gap-2" aria-label="Listener filters">
          {protocols.map((value) => (
            <Button
              key={value}
              size="sm"
              variant={protocol === value ? "secondary" : "outline"}
              aria-pressed={protocol === value}
              onClick={() => setProtocol(value)}
            >
              {value === "ALL" ? "All protocols" : value}
            </Button>
          ))}
          {ownerships.map((value) => (
            <Button
              key={value}
              size="sm"
              variant={ownership === value ? "secondary" : "outline"}
              aria-pressed={ownership === value}
              onClick={() => setOwnership(value)}
            >
              {value === "ALL" ? (
                "All ownership"
              ) : value === "PROTECTED" ? (
                <>
                  <Shield />
                  Protected
                </>
              ) : (
                label(value)
              )}
            </Button>
          ))}
        </div>
      </section>
      {lastResult && (
        <p role="status" className="rounded-lg border p-3 text-sm">
          {lastResult}
        </p>
      )}
      {data.listeners.length === 0 ? (
        <div className="grid justify-items-center gap-2 rounded-xl border border-dashed p-10 text-center">
          <Unplug className="text-muted-foreground" />
          <h2 className="font-medium">No local listeners found</h2>
          <p className="text-sm text-muted-foreground">
            No TCP listeners or UDP bound endpoints were visible at inspection
            time.
          </p>
        </div>
      ) : listeners.length === 0 ? (
        <div className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">
          No listeners match the current search and filters.
        </div>
      ) : (
        <div className="grid gap-3">
          {listeners.map((listener) => (
            <ListenerCard
              key={listener.id}
              listener={listener}
              onResult={setLastResult}
              stale={query.isError}
            />
          ))}
        </div>
      )}
    </div>
  )
}
