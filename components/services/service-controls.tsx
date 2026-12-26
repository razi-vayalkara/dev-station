"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import {
  Braces,
  Eye,
  FileText,
  Globe,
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
import { useToast } from "@/components/ui/toast"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import type { ServiceRuntime } from "@/lib/contracts/runtime"
import type { ServiceSummary } from "@/lib/contracts/services"
import type { DevelopmentPort } from "@/lib/contracts/ports"
import {
  openPortBrowser,
  PortApiError,
  portKeys,
} from "@/lib/ports/browser-client"
import { cn } from "@/lib/utils"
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
  "PREPARING",
  "STARTING",
  "RUNNING",
  "STOPPING",
  "UNKNOWN",
])
export const statusStyle = {
  STOPPED: "text-muted-foreground",
  PREPARING: "text-amber-600 dark:text-amber-400",
  STARTING: "text-amber-600 dark:text-amber-400",
  RUNNING: "text-green-600 dark:text-green-400",
  STOPPING: "text-amber-600 dark:text-amber-400",
  FAILED: "text-destructive",
  UNKNOWN: "text-destructive",
} as const

export function ServiceStatus({
  runtime,
  disconnected,
  compact = false,
}: {
  runtime?: ServiceRuntime
  disconnected: boolean
  compact?: boolean
}) {
  const status = runtime?.status
  const animate =
    !disconnected &&
    (status === "RUNNING" ||
      status === "PREPARING" ||
      status === "STARTING" ||
      status === "STOPPING")
  return (
    <span
      className={cn(
        disconnected || !status ? "text-destructive" : statusStyle[status],
        compact && "inline-flex items-center gap-1.5 text-xs"
      )}
      role="status"
    >
      {compact && (
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full bg-current",
            animate && "motion-safe:animate-pulse"
          )}
        />
      )}
      <span>
        {disconnected
          ? "Daemon unavailable"
          : status
            ? status.charAt(0) + status.slice(1).toLowerCase()
            : "Status unavailable"}
        {!disconnected && status === "PREPARING" && runtime?.preparation && (
          <>
            {" "}
            &middot; Pre-command{" "}
            {Math.min(
              runtime.preparation.completedSteps + 1,
              runtime.preparation.totalSteps
            )}{" "}
            of {runtime.preparation.totalSteps} (
            {runtime.preparation.completedSteps} complete)
          </>
        )}
      </span>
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
  browserListener,
}: {
  projectName: string
  projectRoot: string
  service: ServiceSummary
  runtime?: ServiceRuntime
  disconnected: boolean
  presentation?: "compact" | "overview"
  onRemoved?: () => void
  launchEnvironment?: ServiceEnvironment
  browserListener?: DevelopmentPort
}) {
  const [editing, setEditing] = useState(false)
  const [editingEnvironment, setEditingEnvironment] = useState(false)
  const environmentButton = useRef<HTMLButtonElement>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const restoringEnvironmentFocus = useRef(false)
  const [error, setError] = useState("")
  const { error: showErrorToast } = useToast()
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
  const browser = useMutation({
    mutationFn: openPortBrowser,
    retry: false,
    onError: (cause) => {
      showErrorToast(
        cause instanceof PortApiError
          ? cause.message
          : "The default browser could not be opened."
      )
      if (cause instanceof PortApiError && cause.code === "LISTENER_CHANGED")
        void client.invalidateQueries({ queryKey: portKeys.development() })
    },
  })
  const busy =
    !runtime ||
    mutation.isPending ||
    status === "STARTING" ||
    status === "STOPPING"
  const configurationLocked = !runtime || disconnected || active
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
          disabled={disconnected || busy || active}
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
          disabled={disconnected || busy || status !== "RUNNING"}
          onClick={() => mutation.mutate("restart")}
        >
          <RotateCw />
        </ServiceAction>
        {compact &&
          browserListener &&
          !disconnected &&
          status === "RUNNING" && (
            <ServiceAction
              compactLabel={`Open ${service.name} in default browser`}
              disabled={browser.isPending}
              onClick={() => browser.mutate(browserListener.id)}
            >
              <Globe />
            </ServiceAction>
          )}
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
