"use client"

import { useQuery } from "@tanstack/react-query"
import { Copy, FolderOpen, Pencil, Trash2 } from "lucide-react"
import Link from "next/link"
import { useEffect, useRef } from "react"
import {
  recordRecentProject,
  setPreference,
  usePreferences,
} from "@/lib/preferences"
import { EmptyState } from "@/components/shared/empty-state"
import { Button } from "@/components/ui/button"
import {
  fetchProject,
  projectKeys,
  ProjectApiError,
} from "@/lib/projects/browser-client"
import { useProjectManagementDialogs } from "./project-management-dialogs"
import { RemoveProjectDialog } from "./remove-project-dialog"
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
  useEffect(() => {
    if (initiallyEditing) openEditProject(projectId)
  }, [initiallyEditing, openEditProject, projectId])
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
  const availability = {
    available: "Available",
    missing: "Directory missing",
    inaccessible: "Directory inaccessible",
    unsupported: "Unsupported path",
  }[project.directoryAvailability]
  return (
    <div className="grid gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        {project.description ? (
          <p className="text-sm text-muted-foreground">{project.description}</p>
        ) : (
          <span />
        )}
        <div className="flex flex-wrap gap-2">
          <ProjectTerminalDrawer
            projectId={project.id}
            projectName={project.name}
          />
          <Button
            variant="outline"
            onClick={() => navigator.clipboard.writeText(project.rootPath)}
          >
            <Copy />
            Copy Path
          </Button>
          <Button variant="outline" onClick={() => openEditProject(project.id)}>
            <Pencil />
            Edit Project
          </Button>
          <RemoveProjectDialog project={project} redirect>
            <Button variant="destructive">
              <Trash2 />
              Remove Project
            </Button>
          </RemoveProjectDialog>
        </div>
      </div>
      <section className="grid gap-4 rounded-xl border p-5">
        <div>
          <h2 className="text-sm font-medium">Root directory</h2>
          <p className="mt-1 font-mono text-sm break-all text-muted-foreground">
            {project.rootPath}
          </p>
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
      </section>
      <ServicesSection
        projectName={project.name}
        projectId={project.id}
        projectRoot={project.rootPath}
      />
    </div>
  )
}
