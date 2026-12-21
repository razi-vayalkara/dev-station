"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import {
  Check,
  Copy,
  ExternalLink,
  Info,
  PanelLeftClose,
  ScrollText,
  Server,
  Unplug,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useTerminalPanel } from "@/components/terminals/terminal-panel-provider"
import type { DevelopmentPort } from "@/lib/contracts/ports"
import { cn } from "@/lib/utils"
import { usePortsWorkspace } from "./ports-workspace-provider"

function displayName(port: DevelopmentPort) {
  return port.ownership.kind === "MANAGED"
    ? port.ownership.serviceName
    : (port.processName ?? "Unknown process")
}

function scopeName(port: DevelopmentPort) {
  switch (port.ownership.kind) {
    case "MANAGED":
      return `${port.ownership.projectName} / ${port.ownership.serviceName}`
    case "EXTERNAL":
      return "External process"
    case "PROTECTED":
      return "Protected process"
    case "UNKNOWN":
      return "Ownership unavailable"
  }
}

function address(endpoint: DevelopmentPort["endpoints"][number], port: number) {
  const zone =
    endpoint.scopeId && !endpoint.localAddress.includes("%")
      ? `%${endpoint.scopeId}`
      : ""
  const host = `${endpoint.localAddress}${zone}`
  return endpoint.addressFamily === "IPV6"
    ? `[${host}]:${port}`
    : `${host}:${port}`
}

export function PortsContextualSidebar({
  onCollapse,
  onNavigate,
}: {
  onCollapse(): void
  onNavigate?(): void
}) {
  const state = usePortsWorkspace()
  const needle = state?.search.trim().toLowerCase() ?? ""
  const filtered =
    state?.running.filter((item) =>
      [
        String(item.port),
        item.processName,
        displayName(item),
        scopeName(item),
      ].some((value) => value?.toLowerCase().includes(needle))
    ) ?? []
  const counts = new Map<number, number>()
  for (const item of state?.running ?? [])
    counts.set(item.port, (counts.get(item.port) ?? 0) + 1)
  return (
    <aside
      aria-label="Ports sidebar"
      className="flex min-h-0 w-full min-w-0 flex-col bg-sidebar text-sidebar-foreground"
    >
      <div className="flex h-13 shrink-0 items-center justify-between border-b px-3">
        <h2 className="text-sm font-medium">Ports</h2>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={
                onNavigate ? "Close ports navigation" : "Collapse ports sidebar"
              }
              onClick={onCollapse}
            >
              <PanelLeftClose />
            </Button>
          </TooltipTrigger>
          <TooltipContent sideOffset={6}>
            {onNavigate ? "Close navigation" : "Collapse sidebar"}
          </TooltipContent>
        </Tooltip>
      </div>
      <div className="px-3 py-3">
        <Input
          type="search"
          aria-label="Search ports"
          placeholder="Search ports"
          value={state?.search ?? ""}
          onChange={(event) => state?.setSearch(event.target.value)}
        />
      </div>
      <nav
        aria-label="Running ports"
        className="min-h-0 flex-1 overflow-y-auto px-2 pb-3"
      >
        <h3 className="px-2 pb-2 text-xs font-medium text-muted-foreground">
          Running ports
        </h3>
        {state?.daemonUnavailable || state?.error ? (
          <div className="grid gap-1 px-2 text-sm text-muted-foreground">
            <p role="status">
              {state.daemonUnavailable
                ? "Daemon unavailable"
                : "Listener inspection failed"}
            </p>
            <Button
              className="justify-self-start"
              variant="ghost"
              size="sm"
              onClick={() => void state.refresh()}
            >
              Retry
            </Button>
          </div>
        ) : !state || state.loading ? (
          <p role="status" className="px-2 text-sm text-muted-foreground">
            Loading ports…
          </p>
        ) : (
          <>
            {state.truncated && (
              <p
                role="status"
                className="px-2 pb-2 text-xs text-muted-foreground"
              >
                The listener inventory is incomplete.
              </p>
            )}
            {filtered.length === 0 ? (
              <p role="status" className="px-2 text-sm text-muted-foreground">
                {needle
                  ? "No ports match your search."
                  : "No running development ports."}
              </p>
            ) : (
              <ul className="grid gap-0.5">
                {filtered.map((item) => {
                  const duplicate = (counts.get(item.port) ?? 0) > 1
                  const selected =
                    state.requestedId === item.id ||
                    state.selected?.id === item.id
                  const name = `Port ${item.port} · ${scopeName(item)} · ${item.processName ?? "Unknown process"} · PID ${item.pid} · Listening`
                  return (
                    <li key={item.id} className="min-w-0">
                      <Link
                        href={`/ports?listener=${item.id}`}
                        prefetch={false}
                        scroll={false}
                        onClick={onNavigate}
                        aria-current={selected ? "page" : undefined}
                        aria-label={name}
                        title={name}
                        data-development-port={item.port}
                        className={cn(
                          "grid min-h-8 min-w-0 grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-ring",
                          selected &&
                            "bg-sidebar-accent text-sidebar-accent-foreground"
                        )}
                      >
                        <span
                          className="size-2 rounded-full bg-emerald-500"
                          aria-hidden="true"
                        />
                        <span className="font-mono">{item.port}</span>
                        <span className="min-w-0 truncate">
                          {displayName(item)}
                          {duplicate && (
                            <span className="text-xs text-muted-foreground">
                              {" "}
                              · {item.pid}
                            </span>
                          )}
                        </span>
                      </Link>
                    </li>
                  )
                })}
              </ul>
            )}
          </>
        )}
      </nav>
    </aside>
  )
}

type PortStatus = "listening" | "stopped" | "unavailable"
const statusLabels: Record<PortStatus, string> = {
  listening: "Listening",
  stopped: "No longer listening",
  unavailable: "Listener unavailable",
}

function PortDetails({
  port,
  status,
}: {
  port: DevelopmentPort
  status: PortStatus
}) {
  const ownership = port.ownership
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="ghost" size="sm">
          <Info data-icon="inline-start" />
          Details
        </Button>
      </DialogTrigger>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>Port {port.port} details</DialogTitle>
          <DialogDescription className="break-words">
            {scopeName(port)}
          </DialogDescription>
        </DialogHeader>
        <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm [&_dd]:break-words [&_dt]:text-muted-foreground">
          <dt>Status</dt>
          <dd>{statusLabels[status]}</dd>
          <dt>Ownership</dt>
          <dd>
            {ownership.kind === "MANAGED" ? "Managed service" : scopeName(port)}
          </dd>
          <dt>Process</dt>
          <dd>{port.processName ?? "Unavailable"}</dd>
          <dt>Process ID</dt>
          <dd className="font-mono">{port.pid || "Unavailable"}</dd>
          {ownership.kind === "MANAGED" && (
            <>
              <dt>Project</dt>
              <dd>{ownership.projectName}</dd>
              <dt>Service</dt>
              <dd>{ownership.serviceName}</dd>
            </>
          )}
        </dl>
        <div className="min-h-0 min-w-0">
          <h3 className="mb-1 text-sm font-medium">Local endpoints</h3>
          <ul className="max-h-48 space-y-1 overflow-y-auto rounded-md border p-2 text-xs">
            {port.endpoints.map((endpoint) => (
              <li key={endpoint.id} className="flex flex-wrap gap-x-2">
                <span>
                  {endpoint.protocol}{" "}
                  {endpoint.addressFamily === "IPV4" ? "IPv4" : "IPv6"}
                </span>
                <span className="min-w-0 font-mono wrap-anywhere">
                  {address(endpoint, port.port)}
                </span>
              </li>
            ))}
          </ul>
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Close</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function SelectedPortHeader() {
  const state = usePortsWorkspace()
  if (!state?.selected) return null
  return (
    <PortHeader
      key={state.selected.id}
      port={state.selected}
      status={state.status}
    />
  )
}

function PortHeader({
  port,
  status,
}: {
  port: DevelopmentPort
  status: PortStatus
}) {
  const panel = useTerminalPanel()
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle"
  )
  const { ownership } = port
  const active = status === "listening"
  useEffect(() => {
    if (copyState === "idle") return
    const timer = setTimeout(() => setCopyState("idle"), 1_500)
    return () => clearTimeout(timer)
  }, [copyState])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(
        port.webUrl ??
          [
            ...new Set(port.endpoints.map((item) => address(item, port.port))),
          ].join("\n")
      )
      setCopyState("copied")
    } catch {
      setCopyState("failed")
    }
  }
  const copyLabel = port.webUrl ? "Copy URL" : "Copy address"

  return (
    <section
      aria-label="Selected port"
      data-selected-port-header
      className="shrink-0 border-b bg-background px-3 py-2 sm:px-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <h2 className="text-base font-semibold">Port {port.port}</h2>
        <span
          className={cn(
            "text-xs",
            active
              ? "text-emerald-700 dark:text-emerald-400"
              : "text-muted-foreground"
          )}
        >
          {statusLabels[status]}
        </span>
      </div>
      <p
        className="truncate text-sm text-muted-foreground"
        title={`${scopeName(port)} · ${port.processName ?? "Name unavailable"} · PID ${port.pid || "unavailable"}`}
      >
        {scopeName(port)} · {port.processName ?? "Name unavailable"} · PID{" "}
        {port.pid || "unavailable"}
      </p>
      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1">
        {active && port.webUrl && (
          <Button asChild variant="ghost" size="sm">
            <a href={port.webUrl} target="_blank" rel="noopener noreferrer">
              <ExternalLink data-icon="inline-start" />
              Open browser
            </a>
          </Button>
        )}
        {active && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void copy()}
            aria-label={copyLabel}
          >
            {copyState === "copied" ? (
              <Check data-icon="inline-start" />
            ) : (
              <Copy data-icon="inline-start" />
            )}
            {copyState === "copied"
              ? "Copied"
              : copyState === "failed"
                ? "Copy failed"
                : copyLabel}
          </Button>
        )}
        {ownership.kind === "MANAGED" && (
          <Button asChild variant="ghost" size="sm">
            <Link
              href={`/projects/${ownership.projectId}/services/${ownership.serviceId}`}
            >
              <Server data-icon="inline-start" />
              View service
            </Link>
          </Button>
        )}
        <PortDetails port={port} status={status} />
        {ownership.kind === "MANAGED" &&
          ownership.capturedLogs &&
          (!panel.open || panel.activeTab !== "logs") && (
            <Button
              variant="ghost"
              size="sm"
              data-reopen-port-logs
              onClick={() => panel.openLogs(ownership)}
            >
              <ScrollText data-icon="inline-start" />
              View logs
            </Button>
          )}
        <span className="sr-only" role="status">
          {copyState === "failed"
            ? "Clipboard unavailable."
            : copyState === "copied"
              ? "Copied to clipboard."
              : ""}
        </span>
      </div>
    </section>
  )
}

export function PortWorkspaceContent() {
  const state = usePortsWorkspace()
  const ownership = state?.selected?.ownership
  if (ownership) {
    if (ownership.kind === "MANAGED" && ownership.capturedLogs) return null
    return (
      <PortMessage title="Logs unavailable">
        {ownership.kind === "EXTERNAL"
          ? "This listener was started outside a captured Local Station service execution."
          : "There is no captured output for this listener."}
      </PortMessage>
    )
  }
  if (state?.invalidSelection)
    return (
      <PortMessage title="Invalid listener selection">
        Choose a current listener from the Ports sidebar.
      </PortMessage>
    )
  if (state?.inspectionLoading)
    return (
      <PortMessage title={`Inspecting port ${state.numericPort}`}>
        Resolving the current listeners.
      </PortMessage>
    )
  if (state?.inspectionError)
    return (
      <PortMessage title="Port inspection unavailable">
        The listener inventory could not be refreshed.
      </PortMessage>
    )
  if (state?.numericPort && !state.requestedId && state.candidates.length) {
    return (
      <section className="mx-auto max-w-lg">
        <h2 className="font-semibold">Inspect port {state.numericPort}</h2>
        <p className="mb-3 text-sm text-muted-foreground">
          {state.partialInspection
            ? "The inventory is incomplete. Review the available listeners."
            : "Choose a listener to inspect."}
        </p>
        <ul className="divide-y">
          {state.candidates.map((item) => (
            <li
              key={item.id}
              className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2"
            >
              <div className="min-w-0">
                <p className="truncate text-sm">
                  {displayName(item)} · PID {item.pid || "unavailable"}
                </p>
                <p className="truncate text-xs text-muted-foreground">
                  {scopeName(item)}
                </p>
              </div>
              {item.ownership.kind === "UNKNOWN" ||
              item.ownership.kind === "PROTECTED" ? (
                <PortDetails port={item} status="listening" />
              ) : (
                <Button asChild variant="ghost" size="sm">
                  <Link
                    href={`/ports?port=${state.numericPort}&listener=${item.id}`}
                    scroll={false}
                    prefetch={false}
                  >
                    <Info data-icon="inline-start" />
                    Select listener
                  </Link>
                </Button>
              )}
            </li>
          ))}
        </ul>
      </section>
    )
  }
  if (state?.requestedId)
    return (
      <PortMessage title="Selected listener unavailable">
        Choose a current listener from the Ports sidebar.
      </PortMessage>
    )
  if (state?.numericPort)
    return (
      <PortMessage title={`Port ${state.numericPort}`}>
        {state.partialInspection
          ? "This port could not be confirmed in the incomplete inventory."
          : "No current listeners were found for this port."}
      </PortMessage>
    )
  return (
    <PortMessage title="Ports">
      Monitor your active development ports.
      <br />
      {state && !state.loading && !state.error && state.running.length === 0
        ? "No development listeners are currently active."
        : "Select a port from the sidebar to inspect its service."}
    </PortMessage>
  )
}

function PortMessage({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}) {
  return (
    <div className="grid h-full min-h-24 place-items-center">
      <div className="text-center">
        <Unplug
          aria-hidden="true"
          className="mx-auto mb-2 size-6 text-muted-foreground"
        />
        <h2 className="mb-1 text-base font-semibold">{title}</h2>
        <p className="text-sm text-muted-foreground">{children}</p>
      </div>
    </div>
  )
}
