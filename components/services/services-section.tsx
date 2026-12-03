"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Boxes,
  Code2,
  Cog,
  Database,
  ExternalLink,
  LoaderCircle,
  Network,
  Pencil,
  Play,
  Plus,
  RotateCw,
  Server,
  Square,
  Trash2,
} from "lucide-react"
import Link from "next/link"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import type { ServiceRuntime } from "@/lib/contracts/runtime"
import type { ServiceCategory, ServiceSummary } from "@/lib/contracts/services"
import { createCommandPreview } from "@/lib/services/configuration"
import {
  fetchServices,
  ServiceApiError,
  serviceKeys,
} from "@/lib/services/browser-client"
import {
  fetchProjectRuntime,
  operateProject,
  operateService,
  RuntimeApiError,
  runtimeKeys,
} from "@/lib/services/runtime-browser-client"
import { QuickPortEditor } from "./quick-port-editor"
import { RemoveServiceDialog } from "./remove-service-dialog"
import { ServiceFormDialog } from "./service-form"
import { ServiceLogViewer } from "./service-log-viewer"

const category: Record<ServiceCategory, { label: string; icon: typeof Code2 }> =
  {
    FRONTEND: { label: "Frontend", icon: Code2 },
    BACKEND: { label: "Backend", icon: Server },
    DATABASE: { label: "Database", icon: Database },
    WORKER: { label: "Worker", icon: Cog },
    CUSTOM: { label: "Custom", icon: Boxes },
  }
const strategy = {
  ENVIRONMENT_VARIABLE: "Environment variable",
  COMMAND_ARGUMENT: "Command arguments",
  MONITOR_ONLY: "Monitoring only",
} as const
const activeStatuses = new Set(["STARTING", "RUNNING", "STOPPING", "UNKNOWN"])
const statusStyle = {
  STOPPED: "text-muted-foreground",
  STARTING: "text-amber-600 dark:text-amber-400",
  RUNNING: "text-green-600 dark:text-green-400",
  STOPPING: "text-amber-600 dark:text-amber-400",
  FAILED: "text-destructive",
  UNKNOWN: "text-destructive",
} as const

function uptime(value: number | null): string {
  if (value === null) return "—"
  const seconds = Math.floor(value / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60
    ? `${minutes}m ${seconds % 60}s`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

function ServiceCard({
  projectName,
  projectId,
  service,
  runtime,
  disconnected,
  pending,
  onEdit,
  onOperation,
}: {
  projectName: string
  projectId: string
  service: ServiceSummary
  runtime?: ServiceRuntime
  disconnected: boolean
  pending: boolean
  onEdit: () => void
  onOperation: (operation: "start" | "stop" | "restart") => void
}) {
  const presentation = category[service.category]
  const Icon = presentation.icon
  const status = runtime?.status ?? "STOPPED"
  const active = runtime ? activeStatuses.has(runtime.status) : false
  const busy =
    !runtime || pending || status === "STARTING" || status === "STOPPING"
  return (
    <article
      data-service-id={service.id}
      className="grid gap-4 rounded-lg border p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="rounded-lg bg-muted p-2">
            <Icon className="size-4" />
          </span>
          <div className="min-w-0">
            <h3 className="font-medium">{service.name}</h3>
            <p className="text-xs text-muted-foreground">
              {presentation.label}
            </p>
          </div>
        </div>
        <div className="flex gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Edit ${service.name}`}
            disabled={active}
            title={active ? "Stop the service before editing" : undefined}
            onClick={onEdit}
          >
            <Pencil />
          </Button>
          <RemoveServiceDialog service={service}>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Remove ${service.name}`}
              disabled={active}
            >
              <Trash2 />
            </Button>
          </RemoveServiceDialog>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span
          className={disconnected ? "text-destructive" : statusStyle[status]}
        >
          {disconnected
            ? "Daemon unavailable"
            : status.charAt(0) + status.slice(1).toLowerCase()}
        </span>
        {runtime?.pid && (
          <span className="font-mono text-xs text-muted-foreground">
            PID {runtime.pid}
          </span>
        )}
        {runtime?.uptimeMs !== null && runtime?.uptimeMs !== undefined && (
          <span className="font-mono text-xs text-muted-foreground">
            Uptime {uptime(runtime.uptimeMs)}
          </span>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          disabled={
            disconnected || busy || status === "RUNNING" || status === "UNKNOWN"
          }
          onClick={() => onOperation("start")}
        >
          {pending && status !== "RUNNING" ? (
            <LoaderCircle className="animate-spin" />
          ) : (
            <Play />
          )}
          Start
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disconnected || busy || !active || status === "UNKNOWN"}
          onClick={() => onOperation("stop")}
        >
          <Square />
          Stop
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disconnected || busy || status !== "RUNNING"}
          onClick={() => onOperation("restart")}
        >
          <RotateCw />
          Restart
        </Button>
        <ServiceLogViewer
          projectName={projectName}
          projectId={projectId}
          service={service}
        />
        {service.configuredPort && (
          <Button asChild type="button" size="sm" variant="outline">
            <Link
              href={`/ports?port=${service.configuredPort}`}
              title="Inspect actual listeners for this configured port"
            >
              <Network />
              Inspect Port
            </Link>
          </Button>
        )}
        {service.category === "FRONTEND" &&
          service.configuredPort &&
          status === "RUNNING" && (
            <Button asChild type="button" size="sm" variant="outline">
              <a
                href={`http://127.0.0.1:${service.configuredPort}`}
                target="_blank"
                rel="noreferrer"
                title="Expected local URL; listening readiness is not verified"
              >
                <ExternalLink />
                Open Application
              </a>
            </Button>
          )}
      </div>
      {runtime?.lastError && (
        <p role="alert" className="text-sm text-destructive">
          {runtime.lastError}
        </p>
      )}
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">Working directory</dt>
          <dd className="truncate font-mono" title={service.workingDirectory}>
            {service.workingDirectory}
          </dd>
          {service.directoryAvailability !== "available" && (
            <dd className="text-xs text-destructive">
              Directory {service.directoryAvailability}
            </dd>
          )}
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">Port strategy</dt>
          <dd>
            {service.configuredPort === null
              ? "No configured port"
              : strategy[service.portStrategy]}
          </dd>
        </div>
        <div className="min-w-0 sm:col-span-2">
          <dt className="text-xs text-muted-foreground">Command preview</dt>
          <dd className="overflow-x-auto rounded-md bg-muted px-2 py-1.5 font-mono text-xs">
            {createCommandPreview(service)}
          </dd>
        </div>
      </dl>
      <div>
        <span className="text-xs text-muted-foreground">Configured port</span>
        <QuickPortEditor
          key={`${service.id}:${service.configuredPort}:${service.portStrategy}`}
          service={service}
          disabled={active}
        />
      </div>
    </article>
  )
}

export function ServicesSection({
  projectName,
  projectId,
  projectRoot,
}: {
  projectName: string
  projectId: string
  projectRoot: string
}) {
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<ServiceSummary | null>(null)
  const [operationError, setOperationError] = useState("")
  const client = useQueryClient()
  const query = useQuery({
    queryKey: serviceKeys.all(projectId),
    queryFn: ({ signal }) => fetchServices(projectId, signal),
    retry: (count, error) =>
      !(
        error instanceof ServiceApiError && error.code === "PROJECT_NOT_FOUND"
      ) && count < 1,
  })
  const runtimeQuery = useQuery({
    queryKey: runtimeKeys.project(projectId),
    queryFn: ({ signal }) => fetchProjectRuntime(projectId, signal),
    retry: (count) => count < 1,
    refetchInterval: (current) =>
      current.state.data?.services.some((runtime) =>
        activeStatuses.has(runtime.status)
      )
        ? 2_000
        : false,
  })
  const reconcileRuntime = () =>
    client.invalidateQueries({ queryKey: runtimeKeys.project(projectId) })
  const mutation = useMutation({
    mutationFn: ({
      serviceId,
      operation,
    }: {
      serviceId: string
      operation: "start" | "stop" | "restart"
    }) => operateService(projectId, serviceId, operation),
    retry: false,
    onSuccess: () => setOperationError(""),
    onError: (error) =>
      setOperationError(
        error instanceof RuntimeApiError
          ? error.message
          : "The process operation failed."
      ),
    onSettled: reconcileRuntime,
  })
  const projectMutation = useMutation({
    mutationFn: (operation: "start" | "stop") =>
      operateProject(projectId, operation),
    retry: false,
    onSuccess: (result) => {
      const services = new Map(
        query.data?.map((service) => [service.id, service.name])
      )
      setOperationError(
        result.results
          .flatMap((item) =>
            item.error
              ? [
                  `${services.get(item.serviceId) ?? item.serviceId} — ${item.error.message}`,
                ]
              : []
          )
          .join(" ")
      )
    },
    onError: (error) =>
      setOperationError(
        error instanceof RuntimeApiError
          ? error.message
          : "The project operation failed."
      ),
    onSettled: reconcileRuntime,
  })
  const runtimes = new Map(
    runtimeQuery.data?.services.map((runtime) => [runtime.serviceId, runtime])
  )
  const summary = runtimeQuery.data?.summary
  return (
    <section className="grid gap-4 rounded-xl border p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-medium">Services</h2>
          <p className="text-sm text-muted-foreground">
            {query.data?.length ?? 0} configured · {summary?.running ?? 0}{" "}
            running
            {summary && (summary.starting || summary.stopping)
              ? ` · ${summary.starting + summary.stopping} transitioning`
              : ""}
            {summary?.failed ? ` · ${summary.failed} failed` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={
              !query.data?.length ||
              runtimeQuery.isError ||
              projectMutation.isPending ||
              summary?.running === summary?.total
            }
            onClick={() => projectMutation.mutate("start")}
          >
            <Play />
            Start All
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={
              !query.data?.length ||
              runtimeQuery.isError ||
              projectMutation.isPending ||
              !summary ||
              summary.running + summary.starting + summary.stopping === 0
            }
            onClick={() => projectMutation.mutate("stop")}
          >
            <Square />
            Stop All
          </Button>
          <Button type="button" onClick={() => setCreating(true)}>
            <Plus />
            Add Service
          </Button>
        </div>
      </div>
      {operationError && (
        <p role="alert" className="text-sm text-destructive">
          {operationError}
        </p>
      )}
      {query.isLoading && (
        <div className="h-28 animate-pulse rounded-lg bg-muted" />
      )}
      {query.isError && (
        <div className="grid gap-2 rounded-lg bg-destructive/10 p-4 text-sm">
          <p className="text-destructive">
            {query.error instanceof ServiceApiError &&
            ["DAEMON_UNAVAILABLE", "DAEMON_NOT_CONFIGURED"].includes(
              query.error.code
            )
              ? "The daemon is disconnected. Existing service configurations have not been changed."
              : "Service configurations could not be loaded."}
          </p>
          <Button
            className="w-fit"
            type="button"
            variant="outline"
            onClick={() => query.refetch()}
          >
            Retry
          </Button>
        </div>
      )}
      {query.data?.length === 0 && (
        <div className="grid justify-items-start gap-2 rounded-lg bg-muted/50 p-5">
          <Boxes className="size-5 text-muted-foreground" />
          <p className="text-sm font-medium">No services configured</p>
          <p className="text-sm text-muted-foreground">
            Add a structured executable, arguments, working directory, and
            optional expected port.
          </p>
        </div>
      )}
      {query.data && query.data.length > 0 && (
        <div className="grid gap-3">
          {query.data.map((service) => (
            <ServiceCard
              key={service.id}
              projectName={projectName}
              projectId={projectId}
              service={service}
              runtime={runtimes.get(service.id)}
              disconnected={runtimeQuery.isError}
              pending={
                mutation.isPending &&
                mutation.variables?.serviceId === service.id
              }
              onOperation={(operation) =>
                mutation.mutate({ serviceId: service.id, operation })
              }
              onEdit={() => setEditing(service)}
            />
          ))}
        </div>
      )}
      {creating && (
        <ServiceFormDialog
          open
          projectId={projectId}
          projectRoot={projectRoot}
          onOpenChange={setCreating}
        />
      )}
      {editing && (
        <ServiceFormDialog
          key={editing.id}
          open
          projectId={projectId}
          projectRoot={projectRoot}
          service={editing}
          onOpenChange={(open) => {
            if (!open) setEditing(null)
          }}
        />
      )}
    </section>
  )
}
