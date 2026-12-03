"use client"

import { useQuery } from "@tanstack/react-query"
import { ArrowLeft, FolderOpen } from "lucide-react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useEffect, useRef } from "react"
import type { ReactNode } from "react"

import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/shared/empty-state"
import {
  recordRecentProject,
  setPreference,
  usePreferences,
} from "@/lib/preferences"
import { fetchProject, projectKeys } from "@/lib/projects/browser-client"
import {
  fetchService,
  ServiceApiError,
  serviceKeys,
} from "@/lib/services/browser-client"
import { createCommandPreview } from "@/lib/services/configuration"
import {
  fetchProjectRuntime,
  runtimeKeys,
} from "@/lib/services/runtime-browser-client"
import { QuickPortEditor } from "./quick-port-editor"
import {
  ServiceControls,
  ServiceStatus,
  activeStatuses,
} from "./service-controls"

function Field({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 min-w-0 text-sm break-words">{value}</dd>
    </div>
  )
}

export function ServiceDetailsView({
  projectId,
  serviceId,
}: {
  projectId: string
  serviceId: string
}) {
  const router = useRouter()
  const project = useQuery({
    queryKey: projectKeys.detail(projectId),
    queryFn: ({ signal }) => fetchProject(projectId, signal),
    retry: 1,
  })
  const service = useQuery({
    queryKey: serviceKeys.detail(projectId, serviceId),
    queryFn: ({ signal }) => fetchService(projectId, serviceId, signal),
    enabled: project.isSuccess,
    retry: (count, error) =>
      !(
        error instanceof ServiceApiError &&
        ["SERVICE_NOT_FOUND", "PROJECT_NOT_FOUND"].includes(error.code)
      ) && count < 1,
  })
  const runtimeQuery = useQuery({
    queryKey: runtimeKeys.project(projectId),
    queryFn: ({ signal }) => fetchProjectRuntime(projectId, signal),
    enabled: project.isSuccess && service.isSuccess,
    retry: 1,
    refetchInterval: (current) =>
      current.state.data?.services.some((item) =>
        activeStatuses.has(item.status)
      )
        ? 2_000
        : false,
  })
  const { preferences, ready } = usePreferences()
  const recorded = useRef<string | null>(null)
  useEffect(() => {
    if (
      !ready ||
      !project.isSuccess ||
      !service.isSuccess ||
      recorded.current === projectId
    )
      return
    recorded.current = projectId
    setPreference(
      "recentProjects",
      recordRecentProject(preferences.recentProjects, projectId, Date.now())
    )
  }, [
    ready,
    project.isSuccess,
    service.isSuccess,
    projectId,
    preferences.recentProjects,
  ])
  const back = (
    <Button asChild variant="outline">
      <Link href={`/projects/${projectId}`}>
        <ArrowLeft />
        Back to project services
      </Link>
    </Button>
  )
  if (project.isPending || (service.isPending && project.isSuccess))
    return (
      <div role="status" className="h-28 animate-pulse rounded-lg bg-muted">
        <span className="sr-only">Loading service details</span>
      </div>
    )
  if (project.isError || !project.data)
    return (
      <EmptyState
        icon={<FolderOpen />}
        title="Project unavailable"
        description="The project could not be loaded."
        actions={
          <Button asChild variant="outline">
            <Link href="/projects">Back to Home</Link>
          </Button>
        }
      />
    )
  if (
    service.isError ||
    !service.data ||
    service.data.projectId !== projectId ||
    service.data.id !== serviceId
  )
    return (
      <EmptyState
        icon={<FolderOpen />}
        title="Service unavailable"
        description="This service could not be found in the selected project."
        actions={back}
      />
    )
  const item = service.data
  const runtime = runtimeQuery.data?.services.find(
    (entry) => entry.projectId === projectId && entry.serviceId === serviceId
  )
  const active =
    !runtime || runtimeQuery.isError || activeStatuses.has(runtime.status)
  const uptime =
    runtime?.uptimeMs === null || runtime?.uptimeMs === undefined
      ? "Unavailable"
      : `${Math.floor(runtime.uptimeMs / 1000)} seconds`
  return (
    <div className="grid min-w-0 gap-6" data-service-details={serviceId}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm text-muted-foreground">
            {project.data.name} / Service
          </p>
          <h2 className="text-xl font-semibold break-words">{item.name}</h2>
        </div>
        {back}
      </div>
      <section
        className="grid min-w-0 gap-4"
        aria-labelledby="service-overview-heading"
      >
        <h3 id="service-overview-heading" className="font-medium">
          Overview
        </h3>
        <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field
            label="Category"
            value={
              item.category.charAt(0) + item.category.slice(1).toLowerCase()
            }
          />
          <Field
            label="Status"
            value={
              <ServiceStatus
                runtime={runtime}
                disconnected={runtimeQuery.isError}
              />
            }
          />
          <Field
            label="Configured port"
            value={item.configuredPort ?? "None"}
          />
          <Field label="Process ID" value={runtime?.pid ?? "Unavailable"} />
          <Field label="Uptime" value={uptime} />
          <Field
            label="Directory availability"
            value={item.directoryAvailability}
          />
          <Field label="Exit code" value={runtime?.exitCode ?? "Unavailable"} />
          <Field
            label="Termination reason"
            value={runtime?.terminationReason ?? "Unavailable"}
          />
          <Field
            label="Resolved executable"
            value={runtime?.resolvedExecutable ?? "Unavailable"}
          />
          <Field
            label="Started"
            value={
              runtime?.startedAt
                ? new Date(runtime.startedAt).toLocaleString()
                : "Unavailable"
            }
          />
          <Field
            label="Stopped"
            value={
              runtime?.stoppedAt
                ? new Date(runtime.stoppedAt).toLocaleString()
                : "Unavailable"
            }
          />
        </dl>
        {runtime?.lastError && (
          <p role="alert" className="text-sm text-destructive">
            {runtime.lastError}
          </p>
        )}
        {runtimeQuery.isError && (
          <p role="alert" className="text-sm text-destructive">
            Runtime status could not be loaded. Configuration remains available.
          </p>
        )}
      </section>
      <section
        className="grid min-w-0 gap-4 border-t pt-5"
        aria-labelledby="service-configuration-heading"
      >
        <h3 id="service-configuration-heading" className="font-medium">
          Configuration
        </h3>
        <dl className="grid min-w-0 gap-4 sm:grid-cols-2">
          <Field
            label="Working directory"
            value={
              <span className="font-mono break-all">
                {item.workingDirectory}
              </span>
            }
          />
          <Field
            label="Executable"
            value={
              <span className="font-mono break-all">{item.executable}</span>
            }
          />
          <Field
            label="Arguments"
            value={
              item.arguments.length ? (
                <ol className="list-inside list-decimal font-mono">
                  {item.arguments.map((arg, index) => (
                    <li className="break-all" key={index}>
                      {arg || "(empty)"}
                    </li>
                  ))}
                </ol>
              ) : (
                "None"
              )
            }
          />
          <Field
            label="Port strategy"
            value={item.portStrategy.replaceAll("_", " ").toLowerCase()}
          />
          <Field
            label="Port environment variable"
            value={item.portEnvironmentVariable ?? "None"}
          />
          <Field
            label="Port arguments"
            value={
              item.portArguments.length ? (
                <ol className="list-inside list-decimal font-mono">
                  {item.portArguments.map((arg, index) => (
                    <li className="break-all" key={index}>
                      {arg || "(empty)"}
                    </li>
                  ))}
                </ol>
              ) : (
                "None"
              )
            }
          />
          <Field
            label="Created"
            value={new Date(item.createdAt).toLocaleString()}
          />
          <Field
            label="Modified"
            value={new Date(item.updatedAt).toLocaleString()}
          />
        </dl>
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">Command preview</p>
          <pre className="mt-1 max-w-full overflow-x-auto rounded-md bg-muted p-2 font-mono text-xs">
            {createCommandPreview(item)}
          </pre>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">Quick port edit</p>
          <QuickPortEditor
            key={`${item.id}:${item.configuredPort}:${item.portStrategy}`}
            service={item}
            disabled={active}
          />
        </div>
      </section>
      <section
        className="grid gap-3 border-t pt-5"
        aria-labelledby="service-actions-heading"
      >
        <h3 id="service-actions-heading" className="font-medium">
          Service actions
        </h3>
        <ServiceControls
          projectName={project.data.name}
          projectRoot={project.data.rootPath}
          service={item}
          runtime={runtime}
          disconnected={runtimeQuery.isError}
          showDetails={false}
          onRemoved={() => router.replace(`/projects/${projectId}`)}
        />
        {item.configuredPort !== null && (
          <Button asChild className="w-fit" variant="outline">
            <Link href={`/ports?port=${item.configuredPort}`}>
              Inspect Port
            </Link>
          </Button>
        )}
        {item.category === "FRONTEND" &&
          item.configuredPort !== null &&
          runtime?.status === "RUNNING" && (
            <Button asChild className="w-fit" variant="outline">
              <a
                href={`http://127.0.0.1:${item.configuredPort}`}
                target="_blank"
                rel="noreferrer"
              >
                Open Application
              </a>
            </Button>
          )}
      </section>
    </div>
  )
}
