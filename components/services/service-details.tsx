"use client"

import { ServiceBranch } from "@/components/projects/source-control"

import { useQuery } from "@tanstack/react-query"
import { ArrowLeft, Copy, FolderOpen } from "lucide-react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useEffect, useRef, useState } from "react"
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
import {
  createCommandPreview,
  previewStructuredCommand,
} from "@/lib/services/configuration"
import {
  fetchProjectRuntime,
  runtimeKeys,
} from "@/lib/services/runtime-browser-client"
import { useExecutionEnvironment } from "@/lib/services/execution-environment-preference"
import { ServiceDiscovery } from "./service-discovery"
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
  const [copyStatus, setCopyStatus] = useState("")
  const [launchEnvironment] = useExecutionEnvironment(projectId)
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
    <Button asChild variant="ghost">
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
        className="grid min-w-0 gap-4 rounded-xl border p-5"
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
          <Field label="Process ID" value={runtime?.pid ?? "Unavailable"} />
          <Field
            label="Launch environment"
            value={
              runtime?.launchEnvironment === "TESTING"
                ? "Testing"
                : runtime?.launchEnvironment === "DEVELOPMENT"
                  ? "Development"
                  : "Not started"
            }
          />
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
        <dl className="min-w-0">
          <Field
            label="Working directory"
            value={
              <span className="font-mono break-all">
                {item.workingDirectory}
              </span>
            }
          />
        </dl>
        <hr className="border-border" />
        <ServiceBranch projectId={projectId} serviceId={serviceId} standalone />
        <ServiceControls
          projectName={project.data.name}
          projectRoot={project.data.rootPath}
          service={item}
          runtime={runtime}
          disconnected={runtimeQuery.isError}
          launchEnvironment={launchEnvironment}
          presentation="overview"
          onRemoved={() => router.replace(`/projects/${projectId}`)}
        />
      </section>
      <ServiceDiscovery
        key={
          projectId +
          "/" +
          serviceId +
          "/" +
          project.data.updatedAt +
          "/" +
          item.updatedAt
        }
        projectId={projectId}
        projectName={project.data.name}
        serviceId={serviceId}
        workingDirectory={item.workingDirectory}
        projectRevision={project.data.updatedAt}
        serviceRevision={item.updatedAt}
        refreshConfiguration={() =>
          Promise.all([project.refetch(), service.refetch()])
        }
      />
      <section
        className="grid min-w-0 gap-4 border-t pt-5"
        aria-labelledby="service-configuration-heading"
      >
        <h3 id="service-configuration-heading" className="font-medium">
          Configuration
        </h3>
        <dl className="grid min-w-0 gap-4 sm:grid-cols-2">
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
            label="Created"
            value={new Date(item.createdAt).toLocaleString()}
          />
          <Field
            label="Modified"
            value={new Date(item.updatedAt).toLocaleString()}
          />
        </dl>
        {item.preCommands.length > 0 && (
          <div className="grid min-w-0 gap-1">
            <h4 className="text-xs text-muted-foreground">Pre-commands</h4>
            <ol className="list-inside list-decimal">
              {item.preCommands.map((command, index) => {
                const preview = previewStructuredCommand(
                  command.executable,
                  command.arguments
                )
                return (
                  <li
                    key={command.id}
                    className="min-w-0 text-sm wrap-anywhere"
                  >
                    <code className="text-xs">{preview}</code>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Copy pre-command ${index + 1}`}
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(preview)
                          setCopyStatus("Pre-command copied.")
                        } catch {
                          setCopyStatus(
                            "Could not copy the pre-command. Select its text to copy it manually."
                          )
                        }
                      }}
                    >
                      <Copy />
                    </Button>
                  </li>
                )
              })}
            </ol>
            <p
              role="status"
              className={
                copyStatus ? "text-xs text-muted-foreground" : "sr-only"
              }
            >
              {copyStatus}
            </p>
          </div>
        )}
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">Command preview</p>
          <pre className="mt-1 max-w-full overflow-x-auto rounded-md bg-muted p-2 font-mono text-xs">
            {createCommandPreview(item)}
          </pre>
        </div>
      </section>
    </div>
  )
}
