"use client"

import { PanelLeftOpen } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { usePathname } from "next/navigation"
import Link from "next/link"

import { KillPortDialog } from "@/components/ports/kill-port-dialog"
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
  sidebarCollapsed,
  onOpenProjects,
}: {
  sidebarCollapsed: boolean
  onOpenProjects(): void
}) {
  const pathname = usePathname()
  const activeModule = moduleFromPathname(pathname)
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
            : "DevStation"

  return (
    <header
      data-main-workspace-header
      className="flex h-13 shrink-0 items-center gap-2 border-b bg-background px-3 sm:px-4"
    >
      {activeModule === "projects" && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className={sidebarCollapsed ? "lg:inline-flex" : "lg:hidden"}
              aria-label="Open projects navigation"
              onClick={onOpenProjects}
            >
              <PanelLeftOpen />
            </Button>
          </TooltipTrigger>
          <TooltipContent sideOffset={6}>Projects navigation</TooltipContent>
        </Tooltip>
      )}
      <div className="min-w-0">
        {serviceId && projectId ? (
          <div className="flex min-w-0 items-center gap-1 text-sm">
            <span className="text-muted-foreground">Projects /</span>
            <Link
              className="truncate text-muted-foreground hover:underline"
              href={`/projects/${projectId}`}
            >
              {projectName ?? "Project"}
            </Link>
            <span className="text-muted-foreground">/</span>
            <h1 className="truncate font-semibold">
              {service.data?.name ?? "Service"}
            </h1>
          </div>
        ) : (
          <>
            {projectId && (
              <span className="mr-1 text-xs text-muted-foreground">
                Projects /
              </span>
            )}
            <h1 className="inline truncate text-sm font-semibold">{title}</h1>
          </>
        )}
      </div>
      <div className="ml-auto shrink-0">
        <KillPortDialog />
      </div>
    </header>
  )
}
