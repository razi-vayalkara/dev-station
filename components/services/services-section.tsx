"use client"

import { RunProfiles } from "./run-profiles"
import { ServiceBranch } from "@/components/projects/source-control"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Boxes,
  Code2,
  Cog,
  Database,
  Play,
  Plus,
  Server,
  Square,
} from "lucide-react"
import Link from "next/link"
import { useState } from "react"

import { Button } from "@/components/ui/button"
import {
  managedServiceBrowserUrl,
  type DevelopmentPort,
} from "@/lib/contracts/ports"
import type { ServiceRuntime } from "@/lib/contracts/runtime"
import type { ServiceCategory, ServiceSummary } from "@/lib/contracts/services"
import { fetchDevelopmentPorts, portKeys } from "@/lib/ports/browser-client"
import {
  fetchServices,
  ServiceApiError,
  serviceKeys,
} from "@/lib/services/browser-client"
import {
  fetchProjectRuntime,
  operateProject,
  RuntimeApiError,
  runtimeKeys,
} from "@/lib/services/runtime-browser-client"
import {
  ServiceControls,
  ServiceStatus,
  activeStatuses,
} from "./service-controls"
import { ServiceFormDialog } from "./service-form"
import { useExecutionEnvironment } from "@/lib/services/execution-environment-preference"
import type { ServiceEnvironment } from "@/lib/contracts/service-environments"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

const category: Record<ServiceCategory, { label: string; icon: typeof Code2 }> =
  {
    FRONTEND: { label: "Frontend", icon: Code2 },
    BACKEND: { label: "Backend", icon: Server },
    DATABASE: { label: "Database", icon: Database },
    WORKER: { label: "Worker", icon: Cog },
    CUSTOM: { label: "Custom", icon: Boxes },
  }

function ServiceRow({
  projectName,
  projectRoot,
  service,
  runtime,
  disconnected,
  launchEnvironment,
  browserListener,
}: {
  projectName: string
  projectRoot: string
  service: ServiceSummary
  runtime?: ServiceRuntime
  disconnected: boolean
  launchEnvironment: ServiceEnvironment
  browserListener?: DevelopmentPort
}) {
  const presentation = category[service.category]
  const Icon = presentation.icon
  return (
    <article
      data-service-id={service.id}
      className="flex min-w-0 flex-wrap items-center justify-between gap-x-5 gap-y-2 px-5 py-3"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Icon
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <h3 className="font-medium break-words">
            <Link
              className="hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-ring"
              href={`/projects/${service.projectId}/services/${service.id}`}
            >
              {service.name}
            </Link>
          </h3>
          <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
            <span>{presentation.label}</span>
            <ServiceBranch projectId={service.projectId} serviceId={service.id} />
          </p>
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <ServiceStatus runtime={runtime} disconnected={disconnected} compact />
        {runtime?.status === "RUNNING" && runtime.launchEnvironment && (
          <span className="text-xs text-muted-foreground">
            {runtime.launchEnvironment === "TESTING"
              ? "Testing"
              : "Development"}
          </span>
        )}
        <ServiceControls
          projectName={projectName}
          projectRoot={projectRoot}
          service={service}
          runtime={runtime}
          disconnected={disconnected}
          launchEnvironment={launchEnvironment}
          browserListener={browserListener}
        />
      </div>
      {runtime?.lastError && (
        <p role="alert" className="w-full text-sm text-destructive">
          {runtime.lastError}
        </p>
      )}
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
  const [operationError, setOperationError] = useState("")
  const [launchEnvironment, setLaunchEnvironment] =
    useExecutionEnvironment(projectId)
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
  const hasRunningServices =
    !runtimeQuery.isError &&
    !runtimeQuery.isPaused &&
    runtimeQuery.data?.services.some((runtime) => runtime.status === "RUNNING")
  const ports = useQuery({
    queryKey: portKeys.development(),
    queryFn: ({ signal }) => fetchDevelopmentPorts(undefined, signal),
    enabled: !!hasRunningServices,
    retry: false,
    refetchInterval: hasRunningServices ? 5_000 : false,
  })
  const projectMutation = useMutation({
    mutationFn: (operation: "start" | "stop") =>
      operateProject(projectId, operation, launchEnvironment),
    retry: false,
    onSuccess: (result) => {
      const names = new Map(
        query.data?.map((service) => [service.id, service.name])
      )
      setOperationError(
        result.results
          .flatMap((item) =>
            item.error
              ? [
                  `${names.get(item.serviceId) ?? item.serviceId} — ${item.error.message}`,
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
    onSettled: () =>
      client.invalidateQueries({ queryKey: runtimeKeys.project(projectId) }),
  })
  const runtimes = new Map(
    runtimeQuery.data?.services.map((runtime) => [runtime.serviceId, runtime])
  )
  const browserListeners = new Map<string, DevelopmentPort>()
  if (
    hasRunningServices &&
    !ports.isError &&
    !ports.isPaused &&
    ports.isFetchedAfterMount
  ) {
    for (const listener of ports.data?.listeners ?? []) {
      const owner = listener.ownership
      if (
        owner.kind !== "MANAGED" ||
        owner.projectId !== projectId ||
        !managedServiceBrowserUrl(listener)
      )
        continue
      const runtime = runtimes.get(owner.serviceId)
      if (
        runtime?.status !== "RUNNING" ||
        runtime.executionId !== owner.executionId
      )
        continue
      if (
        !browserListeners.has(owner.serviceId) ||
        listener.port === runtime.configuredPort
      )
        browserListeners.set(owner.serviceId, listener)
    }
  }
  const summary = runtimeQuery.data?.summary
  return (
    <section
      aria-labelledby="project-services"
      className="grid min-w-0 rounded-xl border"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b p-5">
        <div>
          <h2 id="project-services" className="font-medium">
            Services
          </h2>
          <p className="text-sm text-muted-foreground">
            {query.data?.length ?? 0} configured · {summary?.running ?? 0}{" "}
            running
            {summary &&
            (summary.preparing || summary.starting || summary.stopping)
              ? ` · ${summary.preparing + summary.starting + summary.stopping} transitioning`
              : ""}
            {summary?.failed ? ` · ${summary.failed} failed` : ""}
          </p>
        </div>
        <div className="flex min-w-0 flex-wrap gap-2">
          <RunProfiles
            key={projectId}
            projectId={projectId}
            services={query.data ?? []}
            environment={launchEnvironment}
            disabled={projectMutation.isPending || runtimeQuery.isError}
          />
          <Select
            value={launchEnvironment}
            onValueChange={(value) =>
              setLaunchEnvironment(value as ServiceEnvironment)
            }
          >
            <SelectTrigger aria-label="Execution environment">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="DEVELOPMENT">Development</SelectItem>
              <SelectItem value="TESTING">Testing</SelectItem>
            </SelectContent>
          </Select>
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
              summary.running +
                summary.preparing +
                summary.starting +
                summary.stopping ===
                0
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
        {operationError && (
          <p role="alert" className="basis-full text-sm text-destructive">
            {operationError}
          </p>
        )}
      </div>
      {query.isLoading && (
        <div className="m-5 h-28 animate-pulse rounded-lg bg-muted" />
      )}
      {query.isError && (
        <div className="m-5 grid gap-2 rounded-lg bg-destructive/10 p-4 text-sm">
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
        <div className="grid justify-items-start gap-2 p-5">
          <Boxes className="size-5 text-muted-foreground" />
          <p className="text-sm font-medium">No services configured</p>
          <p className="text-sm text-muted-foreground">
            Add a structured executable, arguments, working directory, and
            service environment variables.
          </p>
        </div>
      )}
      {query.data && query.data.length > 0 && (
        <div className="min-w-0 divide-y divide-border">
          {query.data.map((service) => (
            <ServiceRow
              key={service.id}
              projectName={projectName}
              projectRoot={projectRoot}
              service={service}
              runtime={runtimes.get(service.id)}
              disconnected={runtimeQuery.isError}
              launchEnvironment={launchEnvironment}
              browserListener={browserListeners.get(service.id)}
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
    </section>
  )
}
