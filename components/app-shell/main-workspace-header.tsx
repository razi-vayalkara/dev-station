"use client"

import { PanelLeftOpen } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { usePathname } from "next/navigation"
import Link from "next/link"
import type { Ref } from "react"

import { usePortsWorkspace } from "@/components/ports/ports-workspace-provider"
import { KillPortDialog } from "@/components/ports/kill-port-dialog"
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import { Button } from "@/components/ui/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  moduleFromPathname,
  projectIdFromPathname,
  serviceIdFromPathname,
} from "@/lib/app-shell/sidebar-presentation"
import { fetchProjects, projectKeys } from "@/lib/projects/browser-client"
import { fetchService, serviceKeys } from "@/lib/services/browser-client"

export function MainWorkspaceHeader({
  projectsNavigationButton,
  sidebarCollapsed,
  onOpenProjects,
}: {
  projectsNavigationButton: Ref<HTMLButtonElement>
  sidebarCollapsed: boolean
  onOpenProjects(): void
}) {
  const pathname = usePathname()
  const activeModule = moduleFromPathname(pathname)
  const ports = usePortsWorkspace()
  const navigationLabel = activeModule === "ports" ? "Ports" : "Projects"
  const projectId = projectIdFromPathname(pathname)
  const serviceId = serviceIdFromPathname(pathname)
  const projects = useQuery({
    queryKey: projectKeys.all,
    queryFn: ({ signal }) => fetchProjects(signal),
    enabled: activeModule === "projects",
    retry: 1,
    staleTime: 5_000,
  })
  const projectName = projects.data?.find(
    (project) => project.id === projectId
  )?.name
  const service = useQuery({
    queryKey: serviceKeys.detail(projectId ?? "", serviceId ?? ""),
    queryFn: ({ signal }) => fetchService(projectId!, serviceId!, signal),
    enabled: !!projectId && !!serviceId,
    retry: 1,
  })
  const title =
    activeModule === "ports"
      ? "Ports"
      : activeModule === "settings"
        ? "Settings"
        : projectId
          ? (projectName ?? "Project")
          : activeModule === "projects"
            ? "Home"
            : "Local Station"

  return (
    <header
      data-main-workspace-header
      className="flex h-13 shrink-0 items-center gap-2 border-b bg-background px-3 sm:px-4"
    >
      {(activeModule === "projects" || activeModule === "ports") && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              ref={projectsNavigationButton}
              type="button"
              size="icon-sm"
              variant="ghost"
              className={sidebarCollapsed ? "lg:inline-flex" : "lg:hidden"}
              aria-label={`Open ${navigationLabel.toLowerCase()} navigation`}
              onClick={onOpenProjects}
            >
              <PanelLeftOpen />
            </Button>
          </TooltipTrigger>
          <TooltipContent sideOffset={6}>
            {navigationLabel} navigation
          </TooltipContent>
        </Tooltip>
      )}
      <Breadcrumb className="min-w-0">
        <BreadcrumbList className="flex-nowrap gap-1 text-sm font-normal">
          {projectId && (
            <>
              <BreadcrumbItem className="shrink-0">Projects</BreadcrumbItem>
              <BreadcrumbSeparator>/</BreadcrumbSeparator>
            </>
          )}
          {serviceId && projectId && (
            <>
              <BreadcrumbItem className="min-w-0">
                <BreadcrumbLink asChild className="truncate hover:underline">
                  <Link href={`/projects/${projectId}`}>{title}</Link>
                </BreadcrumbLink>
              </BreadcrumbItem>
              <BreadcrumbSeparator>/</BreadcrumbSeparator>
            </>
          )}
          <BreadcrumbItem className="min-w-0">
            <h1 className="min-w-0">
              <BreadcrumbPage className="block truncate">
                {serviceId ? (service.data?.name ?? "Service") : title}
              </BreadcrumbPage>
            </h1>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>
      {activeModule === "ports" && (
        <div className="ml-auto shrink-0">
          <KillPortDialog
            initialPort={
              ports?.status === "listening" ? ports.selected?.port : undefined
            }
          />
        </div>
      )}
    </header>
  )
}
