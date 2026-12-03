"use client"

import {
  Check,
  Clipboard,
  Eraser,
  Eye,
  EyeOff,
  Pause,
  Play,
  RotateCw,
  Search,
  WrapText,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import type { ReactNode } from "react"

import { Button } from "@/components/ui/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { ServiceRuntime } from "@/lib/contracts/runtime"
import type { LogRecord, LogSource } from "@/lib/contracts/logs"
import type { ServiceSummary } from "@/lib/contracts/services"
import { useServiceLogs } from "@/lib/services/log-browser-client"
import { setPreference, usePreferences } from "@/lib/preferences"
import { useTerminalPanel } from "@/components/terminals/terminal-panel-provider"

type SourceFilter = "all" | LogSource

const connectionLabel = {
  connecting: "Connecting",
  live: "Live",
  reconnecting: "Reconnecting",
  disconnected: "Disconnected",
  unavailable: "Unavailable",
} as const

function recordText(record: LogRecord, timestamps: boolean): string {
  const time = timestamps
    ? `[${new Date(record.capturedAt).toLocaleTimeString()}] `
    : ""
  return `${time}${record.text}`
}

export function ServiceLogViewer({
  projectName,
  projectId,
  service,
  compact,
  icon,
}: {
  projectName: string
  projectId: string
  service: ServiceSummary
  compact: boolean
  icon?: ReactNode
}) {
  const panel = useTerminalPanel()
  const button = (
    <Button
      type="button"
      size={compact ? "icon" : "default"}
      variant="ghost"
      aria-label={compact ? `View logs for ${service.name}` : undefined}
      onClick={() =>
        panel.openLogs({ projectId, projectName, serviceId: service.id })
      }
    >
      {icon ?? <Eye />}
      {!compact && "View logs"}
    </Button>
  )
  return compact ? (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent>View logs for {service.name}</TooltipContent>
    </Tooltip>
  ) : (
    button
  )
}

export function ServiceLogContent({
  projectName,
  projectId,
  service,
  runtime,
  executionId,
}: {
  projectName: string
  projectId: string
  service: Pick<ServiceSummary, "id" | "name">
  runtime?: ServiceRuntime
  executionId?: string
}) {
  const logs = useServiceLogs(projectId, service.id, executionId)
  const [source, setSource] = useState<SourceFilter>("all")
  const [search, setSearch] = useState("")
  const { preferences } = usePreferences()
  const timestamps = preferences.logTimestamps
  const wordWrap = preferences.logWordWrap
  const [autoScroll, setAutoScroll] = useState(true)
  const [paused, setPaused] = useState(false)
  const [pausedExecutionId, setPausedExecutionId] = useState<string | null>(
    null
  )
  const [pausedRecords, setPausedRecords] = useState<LogRecord[] | null>(null)
  const [clearView, setClearView] = useState<{
    executionId: string | null
    sequence: number
  }>({ executionId: null, sequence: 0 })
  const [copied, setCopied] = useState(false)
  const viewport = useRef<HTMLDivElement>(null)
  const viewPaused = paused && pausedExecutionId === logs.executionId
  const displayedSource =
    viewPaused && pausedRecords ? pausedRecords : logs.records
  const clearThrough =
    clearView.executionId === logs.executionId ? clearView.sequence : 0

  const visible = useMemo(() => {
    const needle = search.toLocaleLowerCase()
    return displayedSource.filter(
      (record) =>
        record.sequence > clearThrough &&
        (source === "all" || record.source === source) &&
        (!needle || record.text.toLocaleLowerCase().includes(needle))
    )
  }, [displayedSource, source, search, clearThrough])

  useEffect(() => {
    if (!autoScroll || viewPaused) return
    const element = viewport.current
    if (element) element.scrollTop = element.scrollHeight
  }, [visible.length, autoScroll, viewPaused])

  const pause = () => {
    setPausedRecords(logs.records)
    setPausedExecutionId(logs.executionId)
    setPaused(true)
  }
  const resume = () => {
    setPausedRecords(null)
    setPausedExecutionId(null)
    setPaused(false)
    setAutoScroll(true)
  }
  const clear = () =>
    setClearView({
      executionId: logs.executionId,
      sequence: logs.records.at(-1)?.sequence ?? 0,
    })
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(
        visible.map((record) => recordText(record, timestamps)).join("")
      )
      setCopied(true)
      setTimeout(() => setCopied(false), 1_500)
    } catch {
      setCopied(false)
    }
  }
  const jumpToLatest = () => {
    setPaused(false)
    setPausedRecords(null)
    setPausedExecutionId(null)
    setAutoScroll(true)
    const element = viewport.current
    if (element) element.scrollTop = element.scrollHeight
  }

  const noOutput = logs.executionId
    ? "No output has been captured for this execution."
    : runtime?.status === "STOPPED"
      ? "Start the service to capture its first execution output."
      : "No retained execution output is available."

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden p-2">
      <div className="flex min-w-0 shrink-0 items-center gap-2 text-xs text-muted-foreground">
        <span className="truncate font-medium text-foreground">
          {service.name}
        </span>
        <span className="truncate">{projectName} · Read-only output</span>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span
          className={
            logs.connection === "live"
              ? "text-green-600 dark:text-green-400"
              : logs.connection === "disconnected"
                ? "text-destructive"
                : ""
          }
        >
          {viewPaused ? "Paused view" : connectionLabel[logs.connection]}
        </span>
        <span>
          Runtime {runtime?.status.toLocaleLowerCase() ?? "unavailable"}
        </span>
        <span className="font-mono">
          Execution {logs.executionId?.slice(0, 8) ?? "none"}
        </span>
        <span>{logs.records.length.toLocaleString()} retained records</span>
      </div>

      {logs.message && (
        <div
          className="flex shrink-0 items-center justify-between gap-2 rounded-md bg-muted px-3 py-2 text-xs"
          role="status"
        >
          <span>{logs.message}</span>
          {logs.connection === "disconnected" && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={logs.retry}
            >
              <RotateCw />
              Retry
            </Button>
          )}
        </div>
      )}

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <div className="relative min-w-44 flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search output"
            className="pl-8"
            aria-label="Search log output"
          />
        </div>
        <Select
          value={source}
          onValueChange={(value) => setSource(value as SourceFilter)}
        >
          <SelectTrigger aria-label="Output source">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All output</SelectItem>
            <SelectItem value="stdout">stdout</SelectItem>
            <SelectItem value="stderr">stderr</SelectItem>
            <SelectItem value="system">System</SelectItem>
          </SelectContent>
        </Select>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={viewPaused ? resume : pause}
        >
          {viewPaused ? <Play /> : <Pause />}
          {viewPaused ? "Resume" : "Pause"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={copy}
          disabled={!visible.length}
        >
          {copied ? <Check /> : <Clipboard />}
          {copied ? "Copied" : "Copy visible"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={clear}
          disabled={!logs.records.length}
        >
          <Eraser />
          Clear View
        </Button>
        <Button
          type="button"
          size="sm"
          variant={wordWrap ? "secondary" : "outline"}
          aria-pressed={wordWrap}
          onClick={() => setPreference("logWordWrap", !wordWrap)}
        >
          <WrapText />
          Wrap
        </Button>
        <Button
          type="button"
          size="sm"
          variant={timestamps ? "secondary" : "outline"}
          aria-pressed={timestamps}
          onClick={() => setPreference("logTimestamps", !timestamps)}
        >
          {timestamps ? <Eye /> : <EyeOff />}Time
        </Button>
      </div>

      <div
        ref={viewport}
        className="min-h-0 flex-1 overflow-auto rounded-lg border bg-neutral-950 p-3 font-mono text-xs leading-5 text-neutral-100 dark:bg-black"
        onScroll={(event) => {
          const element = event.currentTarget
          if (
            element.scrollHeight - element.scrollTop - element.clientHeight >
            32
          )
            setAutoScroll(false)
          else setAutoScroll(true)
        }}
        aria-label="Service log output"
        tabIndex={0}
      >
        {!visible.length && (
          <p className="font-sans text-sm text-neutral-400">
            {logs.records.length && (search || source !== "all" || clearThrough)
              ? "No visible output matches the current view."
              : noOutput}
          </p>
        )}
        {visible.map((record) => (
          <div
            key={`${record.executionId}:${record.sequence}`}
            className={`flex gap-2 ${wordWrap ? "break-words whitespace-pre-wrap" : "w-max min-w-full whitespace-pre"}`}
          >
            <span className="text-neutral-500 select-none">
              {timestamps
                ? new Date(record.capturedAt).toLocaleTimeString()
                : ""}
            </span>
            <span
              className={
                record.source === "stderr"
                  ? "text-red-300 select-none"
                  : record.source === "system"
                    ? "text-sky-300 select-none"
                    : "text-neutral-500 select-none"
              }
            >
              [{record.source}]
            </span>
            <span
              className={
                record.source === "stderr"
                  ? "text-red-300"
                  : record.source === "system"
                    ? "text-sky-300"
                    : "text-neutral-100"
              }
            >
              {record.text || "\n"}
            </span>
          </div>
        ))}
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          Clear View and Pause affect only this viewer; the service and daemon
          capture continue.
        </span>
        {!autoScroll && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={jumpToLatest}
          >
            Jump to Latest
          </Button>
        )}
      </div>
    </div>
  )
}
