"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import {
  Braces,
  Eye,
  FileText,
  LoaderCircle,
  Pencil,
  Play,
  RotateCw,
  Square,
  Trash2,
} from "lucide-react"
import Link from "next/link"
import { useRef, useState } from "react"

import { Button } from "@/components/ui/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import type { ServiceRuntime } from "@/lib/contracts/runtime"
import {
  PRE_COMMAND_START_BLOCKED,
  type ServiceSummary,
} from "@/lib/contracts/services"
import {
  operateService,
  RuntimeApiError,
  runtimeKeys,
} from "@/lib/services/runtime-browser-client"
import { RemoveServiceDialog } from "./remove-service-dialog"
import { ServiceFormDialog } from "./service-form"
import { ServiceLogViewer } from "./service-log-viewer"
import { EnvironmentVariablesDialog } from "./environment-variables-dialog"
import type { ServiceEnvironment } from "@/lib/contracts/service-environments"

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

function ServiceAction({
  compactLabel,
  text,
  children,
  disabled,
  title,
  onClick,
  buttonRef,
  onFocus,
}: {
  compactLabel: string
  text?: string
  children: React.ReactNode
  disabled?: boolean
  title?: string
  onClick?: () => void
  buttonRef?: React.Ref<HTMLButtonElement>
  onFocus?: React.FocusEventHandler<HTMLButtonElement>
}) {
  const label = text ? undefined : compactLabel
  const button = (
    <Button
      ref={buttonRef}
      type="button"
      size={text ? "default" : "icon"}
      variant="ghost"
      aria-label={label}
      disabled={disabled}
      title={title}
      onClick={onClick}
    >
      {children}
      {text}
    </Button>
  )
  return text ? (
    button
  ) : (
    <Tooltip>
      <TooltipTrigger asChild onFocus={onFocus}>
        {button}
      </TooltipTrigger>
      <TooltipContent>{compactLabel}</TooltipContent>
    </Tooltip>
  )
}

export function ServiceControls({
  projectName,
  projectRoot,
  service,
  runtime,
  disconnected,
  presentation = "compact",
  onRemoved,
  launchEnvironment = "DEVELOPMENT",
}: {
  projectName: string
  projectRoot: string
  service: ServiceSummary
  runtime?: ServiceRuntime
  disconnected: boolean
  presentation?: "compact" | "overview"
  onRemoved?: () => void
  launchEnvironment?: ServiceEnvironment
}) {
  const [editing, setEditing] = useState(false)
  const [editingEnvironment, setEditingEnvironment] = useState(false)
  const environmentButton = useRef<HTMLButtonElement>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const restoringEnvironmentFocus = useRef(false)
  const [error, setError] = useState("")
  const client = useQueryClient()
  const status = runtime?.status
  const active = !!status && activeStatuses.has(status)
  const mutation = useMutation({
    mutationFn: (operation: "start" | "stop" | "restart") =>
      operateService(
        service.projectId,
        service.id,
        operation,
        launchEnvironment
      ),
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
  const startupBlocked = service.preCommands.length > 0
  const compact = presentation === "compact"
  return (
    <>
      <div
        className="flex flex-wrap items-center gap-1"
        role={compact ? undefined : "group"}
        aria-label={`Actions for ${service.name}`}
      >
        <ServiceAction
          compactLabel={`Start ${service.name}`}
          text={compact ? undefined : "Start"}
          disabled={
            startupBlocked ||
            disconnected ||
            busy ||
            status === "RUNNING" ||
            status === "UNKNOWN"
          }
          title={startupBlocked ? PRE_COMMAND_START_BLOCKED : undefined}
          onClick={() => mutation.mutate("start")}
        >
          {mutation.isPending && mutation.variables === "start" ? (
            <LoaderCircle className="animate-spin" />
          ) : (
            <Play />
          )}
        </ServiceAction>
        <ServiceAction
          compactLabel={`Stop ${service.name}`}
          text={compact ? undefined : "Stop"}
          disabled={disconnected || busy || !active || status === "UNKNOWN"}
          onClick={() => mutation.mutate("stop")}
        >
          <Square />
        </ServiceAction>
        <ServiceAction
          compactLabel={`Restart ${service.name}`}
          text={compact ? undefined : "Restart"}
          disabled={
            startupBlocked || disconnected || busy || status !== "RUNNING"
          }
          title={startupBlocked ? PRE_COMMAND_START_BLOCKED : undefined}
          onClick={() => mutation.mutate("restart")}
        >
          <RotateCw />
        </ServiceAction>
        {compact && (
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
          compact={compact}
          icon={<FileText />}
        />
        <ServiceAction
          compactLabel={`Environment Variables for ${service.name}`}
          text={compact ? undefined : "Environment variables"}
          buttonRef={environmentButton}
          onFocus={(event) => {
            if (restoringEnvironmentFocus.current) event.preventDefault()
          }}
          disabled={disconnected}
          onClick={() => setEditingEnvironment(true)}
        >
          <Braces />
        </ServiceAction>
        <ServiceAction
          compactLabel={`Edit ${service.name}`}
          text={compact ? undefined : "Edit service"}
          buttonRef={editButton}
          disabled={configurationLocked}
          title={active ? "Stop the service before editing" : undefined}
          onClick={() => setEditing(true)}
        >
          <Pencil />
        </ServiceAction>
        <RemoveServiceDialog
          service={service}
          onRemoved={onRemoved}
          showTriggerTooltip={compact}
        >
          <Button
            type="button"
            variant="ghost"
            size={compact ? "icon" : "default"}
            aria-label={compact ? `Remove ${service.name}` : undefined}
            title={compact ? `Remove ${service.name}` : undefined}
            disabled={configurationLocked}
          >
            <Trash2 />
            {!compact && "Remove service"}
          </Button>
        </RemoveServiceDialog>
      </div>
      {startupBlocked && (
        <p className="text-xs text-muted-foreground">
          {PRE_COMMAND_START_BLOCKED}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {editingEnvironment && (
        <EnvironmentVariablesDialog
          open
          onOpenChange={setEditingEnvironment}
          projectId={service.projectId}
          serviceId={service.id}
          serviceName={service.name}
          restoreFocus={() => {
            restoringEnvironmentFocus.current = true
            environmentButton.current?.focus()
            restoringEnvironmentFocus.current = false
          }}
        />
      )}
      {editing && (
        <ServiceFormDialog
          open
          projectId={service.projectId}
          projectRoot={projectRoot}
          service={service}
          onOpenChange={setEditing}
          restoreFocus={compact ? undefined : () => editButton.current?.focus()}
        />
      )}
    </>
  )
}
