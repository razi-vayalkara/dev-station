"use client"

import { PanelLeftOpen } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { usePathname } from "next/navigation"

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
} from "@/lib/app-shell/sidebar-presentation"
import { fetchProjects, projectKeys } from "@/lib/projects/browser-client"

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
  const title =
    activeModule === "ports"
      ? "Ports"
      : activeModule === "settings"
        ? "Settings"
        : pathname === "/projects/new"
          ? "Add Project"
          : projectId
            ? (projectName ?? "Project")
            : activeModule === "projects"
              ? "Projects"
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
        {projectId && (
          <span className="mr-1 text-xs text-muted-foreground">Projects /</span>
        )}
        <h1 className="inline truncate text-sm font-semibold">{title}</h1>
      </div>
      <div className="ml-auto shrink-0">
        <KillPortDialog />
      </div>
    </header>
  )
}
