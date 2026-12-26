"use client"

import { SourceControl } from "@/components/projects/source-control"

import { useQuery } from "@tanstack/react-query"
import { Copy, Ellipsis, FolderOpen, Pencil, Trash2 } from "lucide-react"
import Link from "next/link"
import { useEffect, useRef, useState } from "react"
import {
  recordRecentProject,
  setPreference,
  usePreferences,
} from "@/lib/preferences"
import { EmptyState } from "@/components/shared/empty-state"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  fetchProject,
  projectKeys,
  ProjectApiError,
} from "@/lib/projects/browser-client"
import { useProjectManagementDialogs } from "./project-management-dialogs"
import { RemoveProjectDialog } from "./remove-project-dialog"
import { RescanProject } from "./workspace-environment"
import { ProjectQuickActions } from "./project-quick-actions"
import { ServicesSection } from "@/components/services/services-section"
import { ProjectTerminalDrawer } from "@/components/terminals/project-terminal-drawer"

export function ProjectDetailsView({
  projectId,
  initiallyEditing = false,
}: {
  projectId: string
  initiallyEditing?: boolean
}) {
  const { openEditProject } = useProjectManagementDialogs()
  const { preferences, ready } = usePreferences()
  const recordedProjectId = useRef<string | null>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const removeButton = useRef<HTMLButtonElement>(null)
  const menuButton = useRef<HTMLButtonElement>(null)
  const menuAction = useRef<(() => void) | null>(null)
  const restoringFocus = useRef(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [copyFeedback, setCopyFeedback] = useState("")
  useEffect(() => {
    if (initiallyEditing) openEditProject(projectId)
  }, [initiallyEditing, openEditProject, projectId])
  useEffect(() => {
    const trigger = menuButton.current
    if (!menuOpen || !trigger) return
    const observer = new ResizeObserver(() => {
      if (!trigger.getClientRects().length) setMenuOpen(false)
    })
    observer.observe(trigger)
    return () => observer.disconnect()
  }, [menuOpen])
  const query = useQuery({
    queryKey: projectKeys.detail(projectId),
    queryFn: ({ signal }) => fetchProject(projectId, signal),
    retry: (count, error) =>
      !(
        error instanceof ProjectApiError && error.code === "PROJECT_NOT_FOUND"
      ) && count < 1,
  })
  useEffect(() => {
    if (
      !ready ||
      !query.isSuccess ||
      query.data.id !== projectId ||
      recordedProjectId.current === projectId
    )
      return
    recordedProjectId.current = projectId
    setPreference(
      "recentProjects",
      recordRecentProject(preferences.recentProjects, projectId, Date.now())
    )
  }, [
    ready,
    projectId,
    query.isSuccess,
    query.data,
    preferences.recentProjects,
  ])
  if (query.isLoading)
    return <div className="h-64 animate-pulse rounded-xl bg-muted" />
  if (query.isError || !query.data)
    return (
      <EmptyState
        icon={<FolderOpen />}
        title={
          query.error instanceof ProjectApiError &&
          query.error.code === "PROJECT_NOT_FOUND"
            ? "Project not found"
            : "Project unavailable"
        }
        description="The project could not be loaded. Its registration has not been changed."
        actions={
          <Button asChild variant="outline">
            <Link href="/projects">Back to Home</Link>
          </Button>
        }
      />
    )
  const project = query.data
  function restoreFocus(button: HTMLButtonElement | null) {
    const trigger = button?.getClientRects().length
      ? button
      : menuButton.current
    restoringFocus.current = true
    trigger?.focus()
    restoringFocus.current = false
  }
  const edit = () =>
    openEditProject(project.id, () => restoreFocus(editButton.current))
  const remove = () => setRemoving(true)
  async function copyPath() {
    try {
      await navigator.clipboard.writeText(project.rootPath)
      setCopyFeedback("Path copied.")
    } catch {
      setCopyFeedback("The path could not be copied.")
    }
  }
  const availability = {
    available: "Available",
    missing: "Directory missing",
    inaccessible: "Directory inaccessible",
    unsupported: "Unsupported path",
  }[project.directoryAvailability]
  return (
    <div className="grid gap-6">
      {project.description && (
        <p className="text-sm break-words text-muted-foreground">
          {project.description}
        </p>
      )}
      <section
        aria-labelledby="project-root-directory"
        className="@container grid min-w-0 gap-4 rounded-xl border p-5"
      >
        <div className="flex min-w-0 items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="project-root-directory" className="text-sm font-medium">
              Root directory
            </h2>
            <p className="mt-1 font-mono text-sm break-all text-muted-foreground">
              {project.rootPath}
            </p>
          </div>
          <div className="hidden shrink-0 gap-1 @min-[360px]:flex">
            {[
              {
                label: "Edit Project",
                Icon: Pencil,
                ref: editButton,
                action: edit,
              },
              {
                label: "Remove Project",
                Icon: Trash2,
                ref: removeButton,
                action: remove,
              },
            ].map(({ label, Icon, ref, action }) => (
              <Tooltip key={label}>
                <TooltipTrigger
                  asChild
                  onFocus={(event) => {
                    if (restoringFocus.current) event.preventDefault()
                  }}
                >
                  <Button
                    ref={ref}
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label={label}
                    onClick={action}
                  >
                    <Icon />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{label}</TooltipContent>
              </Tooltip>
            ))}
          </div>
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger asChild>
              <Button
                ref={menuButton}
                type="button"
                size="icon"
                variant="ghost"
                className="@min-[360px]:hidden"
                aria-label="Project actions"
              >
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="w-40"
              onCloseAutoFocus={(event) => {
                const action = menuAction.current
                menuAction.current = null
                if (action) {
                  event.preventDefault()
                  action()
                } else if (!menuButton.current?.getClientRects().length) {
                  event.preventDefault()
                  restoreFocus(editButton.current)
                }
              }}
            >
              <DropdownMenuItem
                onSelect={() => {
                  menuAction.current = edit
                }}
              >
                <Pencil /> Edit Project
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => {
                  menuAction.current = remove
                }}
              >
                <Trash2 /> Remove Project
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div className="flex flex-wrap gap-x-8 gap-y-3 text-sm">
          <div>
            <span className="text-muted-foreground">Directory status</span>
            <p
              className={
                project.directoryAvailability === "available"
                  ? "text-foreground"
                  : "text-destructive"
              }
            >
              {availability}
            </p>
          </div>
          <div>
            <span className="text-muted-foreground">Created</span>
            <p>{new Date(project.createdAt).toLocaleString()}</p>
          </div>
          <div>
            <span className="text-muted-foreground">Modified</span>
            <p>{new Date(project.updatedAt).toLocaleString()}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <ProjectQuickActions key={project.id} projectId={project.id} />
          <RescanProject key={project.id + "-rescan"} projectId={project.id} name={project.name} />
          <ProjectTerminalDrawer
            projectId={project.id}
            projectName={project.name}
          />
          <Button type="button" variant="ghost" onClick={() => void copyPath()}>
            <Copy />
            Copy Path
          </Button>
          <span
            role="status"
            className="text-xs text-muted-foreground empty:sr-only"
          >
            {copyFeedback}
          </span>
        </div>
        <RemoveProjectDialog
          project={project}
          redirect
          open={removing}
          onOpenChange={setRemoving}
          restoreFocus={() => restoreFocus(removeButton.current)}
        />
      </section>
      <SourceControl key={project.id} projectId={project.id} />
      <ServicesSection
        projectName={project.name}
        projectId={project.id}
        projectRoot={project.rootPath}
      />
    </div>
  )
}
