"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import {
  ExternalLink,
  Eye,
  FileText,
  LoaderCircle,
  Network,
  Pencil,
  Play,
  RotateCw,
  Square,
  Trash2,
} from "lucide-react"
import Link from "next/link"
import { useState } from "react"

import { Button } from "@/components/ui/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import type { ServiceRuntime } from "@/lib/contracts/runtime"
import type { ServiceSummary } from "@/lib/contracts/services"
import {
  operateService,
  RuntimeApiError,
  runtimeKeys,
} from "@/lib/services/runtime-browser-client"
import { RemoveServiceDialog } from "./remove-service-dialog"
import { ServiceFormDialog } from "./service-form"
import { ServiceLogViewer } from "./service-log-viewer"

export const activeStatuses = new Set([
  "STARTING",
  "RUNNING",
  "STOPPING",
  "UNKNOWN",
])
export const statusStyle = {
  STOPPED: "text-muted-foreground",
  STARTING: "text-amber-600 dark:text-amber-400",
  RUNNING: "text-green-600 dark:text-green-400",
  STOPPING: "text-amber-600 dark:text-amber-400",
  FAILED: "text-destructive",
  UNKNOWN: "text-destructive",
} as const

export function ServiceStatus({
  runtime,
  disconnected,
}: {
  runtime?: ServiceRuntime
  disconnected: boolean
}) {
  const status = runtime?.status
  return (
    <span
      className={
        disconnected || !status ? "text-destructive" : statusStyle[status]
      }
      role="status"
    >
      {disconnected
        ? "Daemon unavailable"
        : status
          ? status.charAt(0) + status.slice(1).toLowerCase()
          : "Status unavailable"}
    </span>
  )
}

function IconAction({
  label,
  children,
  disabled,
  title,
  onClick,
}: {
  label: string
  children: React.ReactNode
  disabled?: boolean
  title?: string
  onClick?: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={label}
          disabled={disabled}
          title={title}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

export function ServiceControls({
  projectName,
  projectRoot,
  service,
  runtime,
  disconnected,
  showDetails = true,
  onRemoved,
}: {
  projectName: string
  projectRoot: string
  service: ServiceSummary
  runtime?: ServiceRuntime
  disconnected: boolean
  showDetails?: boolean
  onRemoved?: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState("")
  const client = useQueryClient()
  const status = runtime?.status
  const active = !!status && activeStatuses.has(status)
  const mutation = useMutation({
    mutationFn: (operation: "start" | "stop" | "restart") =>
      operateService(service.projectId, service.id, operation),
    retry: false,
    onSuccess: () => setError(""),
    onError: (cause) =>
      setError(
        cause instanceof RuntimeApiError
          ? cause.message
          : "The process operation failed."
      ),
    onSettled: () =>
      client.invalidateQueries({
        queryKey: runtimeKeys.project(service.projectId),
      }),
  })
  const busy =
    !runtime ||
    mutation.isPending ||
    status === "STARTING" ||
    status === "STOPPING"
  const configurationLocked = !runtime || disconnected || active
  return (
    <>
      <div
        className="flex flex-wrap items-center gap-1"
        aria-label={`Actions for ${service.name}`}
      >
        <IconAction
          label={`Start ${service.name}`}
          disabled={
            disconnected || busy || status === "RUNNING" || status === "UNKNOWN"
          }
          onClick={() => mutation.mutate("start")}
        >
          {mutation.isPending && mutation.variables === "start" ? (
            <LoaderCircle className="animate-spin" />
          ) : (
            <Play />
          )}
        </IconAction>
        <IconAction
          label={`Stop ${service.name}`}
          disabled={disconnected || busy || !active || status === "UNKNOWN"}
          onClick={() => mutation.mutate("stop")}
        >
          <Square />
        </IconAction>
        <IconAction
          label={`Restart ${service.name}`}
          disabled={disconnected || busy || status !== "RUNNING"}
          onClick={() => mutation.mutate("restart")}
        >
          <RotateCw />
        </IconAction>
        {showDetails && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                asChild
                size="icon"
                variant="ghost"
                aria-label={`View details for ${service.name}`}
              >
                <Link
                  href={`/projects/${service.projectId}/services/${service.id}`}
                >
                  <Eye />
                </Link>
              </Button>
            </TooltipTrigger>
            <TooltipContent>View details for {service.name}</TooltipContent>
          </Tooltip>
        )}
        <ServiceLogViewer
          projectName={projectName}
          projectId={service.projectId}
          service={service}
          compact
          icon={<FileText />}
        />
        {service.configuredPort !== null && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                asChild
                size="icon"
                variant="ghost"
                aria-label={`Inspect port for ${service.name}`}
              >
                <Link href={`/ports?port=${service.configuredPort}`}>
                  <Network />
                </Link>
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              Inspect port {service.configuredPort}
            </TooltipContent>
          </Tooltip>
        )}
        {service.category === "FRONTEND" &&
          service.configuredPort !== null &&
          status === "RUNNING" && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  asChild
                  size="icon"
                  variant="ghost"
                  aria-label={`Open application for ${service.name}`}
                >
                  <a
                    href={`http://127.0.0.1:${service.configuredPort}`}
                    target="_blank"
                    rel="noreferrer"
                    title="Expected local URL; listening readiness is not verified"
                  >
                    <ExternalLink />
                  </a>
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                Open application for {service.name}
              </TooltipContent>
            </Tooltip>
          )}
        <IconAction
          label={`Edit ${service.name}`}
          disabled={configurationLocked}
          title={active ? "Stop the service before editing" : undefined}
          onClick={() => setEditing(true)}
        >
          <Pencil />
        </IconAction>
        <RemoveServiceDialog service={service} onRemoved={onRemoved}>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Remove ${service.name}`}
            title={`Remove ${service.name}`}
            disabled={configurationLocked}
          >
            <Trash2 />
          </Button>
        </RemoveServiceDialog>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {editing && (
        <ServiceFormDialog
          open
          projectId={service.projectId}
          projectRoot={projectRoot}
          service={service}
          onOpenChange={setEditing}
        />
      )}
    </>
  )
}
