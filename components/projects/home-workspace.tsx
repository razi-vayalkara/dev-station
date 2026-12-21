"use client"

import { useQuery } from "@tanstack/react-query"
import { FolderOpen, FolderPlus, Plus } from "lucide-react"
import Link from "next/link"
import { useEffect } from "react"

import { useProjectManagementDialogs } from "@/components/projects/project-management-dialogs"
import { fetchProjects, projectKeys } from "@/lib/projects/browser-client"
import {
  reconcileRecentProjects,
  setPreference,
  usePreferences,
} from "@/lib/preferences"

export function HomeWorkspace() {
  const { openCreateProject, openAddExistingProject } =
    useProjectManagementDialogs()
  const { preferences, ready } = usePreferences()
  const projects = useQuery({
    queryKey: projectKeys.all,
    queryFn: ({ signal }) => fetchProjects(signal),
    retry: 1,
    staleTime: 5_000,
  })

  useEffect(() => {
    if (!ready || !projects.isSuccess) return
    const reconciled = reconcileRecentProjects(
      preferences.recentProjects,
      new Set(projects.data.map((project) => project.id))
    )
    if (reconciled.length !== preferences.recentProjects.length)
      setPreference("recentProjects", reconciled)
  }, [ready, projects.isSuccess, projects.data, preferences.recentProjects])

  const recent = preferences.recentProjects
    .map((entry) => projects.data?.find((project) => project.id === entry.id))
    .filter((project) => project !== undefined)
    .slice(0, 5)

  return (
    <div className="flex min-h-full flex-col">
      <div data-home-workspace className="mx-auto my-auto w-full max-w-2xl">
        <div className="mb-10">
          <h2 className="text-2xl font-semibold tracking-tight">Local Station</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            Your local development workspace.
          </p>
        </div>

        <section aria-labelledby="home-start-heading" className="mb-10">
          <h3 id="home-start-heading" className="mb-3 text-sm font-semibold">
            Start
          </h3>
          <div className="grid justify-items-start gap-1">
            <StartAction icon={Plus} onClick={openCreateProject}>
              Create Project...
            </StartAction>
            <StartAction icon={FolderPlus} onClick={openAddExistingProject}>
              Add Existing Project...
            </StartAction>
          </div>
        </section>

        <section aria-labelledby="home-recent-heading">
          <h3 id="home-recent-heading" className="mb-3 text-sm font-semibold">
            Recent
          </h3>
          {!ready || projects.isPending ? (
            <p role="status" className="text-sm text-muted-foreground">
              Loading recent projects...
            </p>
          ) : projects.isError ? (
            <p role="status" className="text-sm text-muted-foreground">
              Recent projects are temporarily unavailable.
            </p>
          ) : recent.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No recently opened projects.
            </p>
          ) : (
            <ul className="grid gap-1">
              {recent.map((project) => (
                <li key={project.id} className="min-w-0">
                  <Link
                    href={`/projects/${project.id}`}
                    className="flex min-w-0 items-start gap-3 rounded-md px-2 py-2 hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <FolderOpen
                      aria-hidden="true"
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    />
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium">
                        {project.name}
                      </span>
                      <span
                        className="block truncate font-mono text-xs text-muted-foreground"
                        title={project.rootPath}
                      >
                        {project.rootPath}
                      </span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  )
}

function StartAction({
  icon: Icon,
  onClick,
  children,
}: {
  icon: typeof FolderOpen
  onClick(restoreFocus: () => void): void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={(event) => {
        const trigger = event.currentTarget
        onClick(() => trigger.focus({ preventScroll: true }))
      }}
      className="flex items-center gap-3 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-ring"
    >
      <Icon aria-hidden="true" className="size-4 text-muted-foreground" />
      {children}
    </button>
  )
}
