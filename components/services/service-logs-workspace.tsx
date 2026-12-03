"use client"

import { useEffect, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { List, ScrollText, Server } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { fetchServices, serviceKeys } from "@/lib/services/browser-client"
import {
  fetchProjectRuntime,
  runtimeKeys,
} from "@/lib/services/runtime-browser-client"
import {
  SESSION_LIST_MAX_WIDTH,
  SESSION_LIST_MIN_WIDTH,
  clampSessionListWidth,
} from "@/lib/terminals/panel-presentation"
import { cn } from "@/lib/utils"
import { ResizeSeparator } from "@/components/terminals/resize-separator"
import { useTerminalPanel } from "@/components/terminals/terminal-panel-provider"
import { WorkspaceHeader } from "@/components/terminals/workspace-header"
import { ServiceLogContent } from "./service-log-viewer"

const activeStatuses = new Set([
  "PREPARING",
  "STARTING",
  "RUNNING",
  "STOPPING",
  "UNKNOWN",
])

export function ServiceLogsWorkspace() {
  const panel = useTerminalPanel()
  const service = panel.service
  if (service?.executionId && service.serviceName) {
    return (
      <section
        data-service-logs-workspace
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        <WorkspaceHeader />
        <ServiceLogContent
          key={service.executionId}
          projectId={service.projectId}
          projectName={service.projectName}
          service={{ id: service.serviceId, name: service.serviceName }}
          executionId={service.executionId}
        />
      </section>
    )
  }
  return <ProjectServiceLogsWorkspace />
}

function ProjectServiceLogsWorkspace() {
  const panel = useTerminalPanel()
  const container = useRef<HTMLElement>(null)
  const [availableWidth, setAvailableWidth] = useState(900)
  const context = panel.service
  const projectId = context?.projectId ?? ""
  const services = useQuery({
    queryKey: serviceKeys.all(projectId),
    queryFn: ({ signal }) => fetchServices(projectId, signal),
    enabled: !!context,
    retry: 1,
  })
  const runtimes = useQuery({
    queryKey: runtimeKeys.project(projectId),
    queryFn: ({ signal }) => fetchProjectRuntime(projectId, signal),
    enabled: !!context,
    retry: 1,
    refetchInterval: (query) =>
      query.state.data?.services.some((runtime) =>
        activeStatuses.has(runtime.status)
      )
        ? 2_000
        : 10_000,
  })

  useEffect(() => {
    if (!container.current) return
    const update = () =>
      setAvailableWidth(container.current?.clientWidth ?? 900)
    const observer = new ResizeObserver(update)
    observer.observe(container.current)
    update()
    return () => observer.disconnect()
  }, [])

  const listWidth = clampSessionListWidth(
    panel.serviceListWidth,
    availableWidth
  )
  useEffect(() => {
    if (listWidth !== panel.serviceListWidth)
      panel.setServiceListWidth(listWidth)
  }, [listWidth, panel])

  const selected = services.data?.find(
    (service) => service.id === context?.serviceId
  )
  const runtime = runtimes.data?.services.find(
    (item) => item.serviceId === selected?.id
  )
  const select = (serviceId: string) => {
    if (!context) return
    panel.openLogs({ ...context, serviceId })
  }

  return (
    <>
      <section
        ref={container}
        data-service-logs-workspace
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        <WorkspaceHeader
          actions={
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="sm:hidden"
                  aria-label="Select service logs"
                  disabled={!services.data?.length}
                >
                  <List />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                {services.data?.map((service) => (
                  <DropdownMenuItem
                    key={service.id}
                    onSelect={() => select(service.id)}
                  >
                    <Server />
                    <span className="truncate">{service.name}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          }
        />
        <div className="flex min-h-0 min-w-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {!context ? (
              <div className="m-2 grid flex-1 place-items-center border border-dashed p-5 text-center">
                <div>
                  <ScrollText className="mx-auto mb-2 size-7 text-muted-foreground" />
                  <p className="text-sm font-medium">No service selected</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Use View Logs on a project service to choose live output.
                  </p>
                </div>
              </div>
            ) : selected ? (
              <ServiceLogContent
                key={`${context.projectId}:${selected.id}`}
                projectName={context.projectName}
                projectId={context.projectId}
                service={selected}
                runtime={runtime}
              />
            ) : (
              <div className="grid flex-1 place-items-center p-5 text-center text-sm text-muted-foreground">
                {services.isPending
                  ? "Loading project services…"
                  : services.isError
                    ? "Project services are unavailable."
                    : "The selected service is no longer available."}
              </div>
            )}
          </div>
          {!!context && !!services.data?.length && (
            <div className="hidden min-h-0 shrink-0 sm:flex">
              <ResizeSeparator
                orientation="vertical"
                label="Resize service log list"
                value={listWidth}
                minimum={SESSION_LIST_MIN_WIDTH}
                maximum={Math.max(
                  SESSION_LIST_MIN_WIDTH,
                  Math.min(SESSION_LIST_MAX_WIDTH, availableWidth - 240)
                )}
                onChange={(value) =>
                  panel.setServiceListWidth(
                    clampSessionListWidth(value, availableWidth)
                  )
                }
              />
              <aside
                data-service-log-list
                className="flex min-h-0 flex-col border-l bg-muted/20"
                style={{ width: listWidth }}
              >
                <div className="shrink-0 px-2 py-1.5 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                  {context.projectName} services
                </div>
                <div
                  role="tablist"
                  aria-label={`${context.projectName} service logs`}
                  className="min-h-0 flex-1 overflow-y-auto p-1"
                  onKeyDown={(event) => {
                    if (
                      !["ArrowUp", "ArrowDown", "Home", "End"].includes(
                        event.key
                      )
                    )
                      return
                    const buttons = Array.from(
                      event.currentTarget.querySelectorAll<HTMLButtonElement>(
                        '[role="tab"]'
                      )
                    )
                    const current = buttons.indexOf(
                      document.activeElement as HTMLButtonElement
                    )
                    if (current < 0) return
                    event.preventDefault()
                    const next =
                      event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? buttons.length - 1
                          : (current +
                              (event.key === "ArrowDown" ? 1 : -1) +
                              buttons.length) %
                            buttons.length
                    buttons[next]?.click()
                    buttons[next]?.focus()
                  }}
                >
                  {services.data.map((service) => {
                    const serviceRuntime = runtimes.data?.services.find(
                      (item) => item.serviceId === service.id
                    )
                    const active = service.id === context.serviceId
                    return (
                      <Button
                        key={service.id}
                        role="tab"
                        size="sm"
                        variant={active ? "secondary" : "ghost"}
                        className="mb-0.5 w-full min-w-0 justify-start"
                        aria-selected={active}
                        tabIndex={active ? 0 : -1}
                        aria-label={`${service.name} logs, runtime ${serviceRuntime?.status.toLocaleLowerCase() ?? "unavailable"}`}
                        onClick={() => select(service.id)}
                      >
                        <Server />
                        <span className="truncate">{service.name}</span>
                        <span
                          aria-hidden="true"
                          className={cn(
                            "ml-auto size-1.5 rounded-full",
                            serviceRuntime?.status === "RUNNING"
                              ? "bg-emerald-500"
                              : serviceRuntime?.status === "FAILED"
                                ? "bg-destructive"
                                : "bg-muted-foreground"
                          )}
                        />
                      </Button>
                    )
                  })}
                </div>
              </aside>
            </div>
          )}
        </div>
      </section>
    </>
  )
}
