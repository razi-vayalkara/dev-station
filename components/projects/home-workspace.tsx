"use client"

import { useQuery } from "@tanstack/react-query"
import { FolderOpen, FolderPlus, Plus, Search } from "lucide-react"
import Link from "next/link"
import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"

import { useProjectManagementDialogs } from "@/components/projects/project-management-dialogs"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import type { ProjectSummary } from "@/lib/contracts/projects"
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
  const [selectorOpen, setSelectorOpen] = useState(false)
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
    <div data-home-workspace className="mx-auto w-full max-w-2xl pt-4 sm:pt-8">
      <div className="mb-10">
        <h2 className="text-2xl font-semibold tracking-tight">DevStation</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Your local development workspace.
        </p>
      </div>

      <section aria-labelledby="home-start-heading" className="mb-10">
        <h3 id="home-start-heading" className="mb-3 text-sm font-semibold">
          Start
        </h3>
        <div className="grid justify-items-start gap-1">
          <StartAction icon={FolderOpen} onClick={() => setSelectorOpen(true)}>
            Open Project...
          </StartAction>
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
      <ProjectSelector
        open={selectorOpen}
        onOpenChange={setSelectorOpen}
        projects={projects}
      />
    </div>
  )
}

function StartAction({
  icon: Icon,
  onClick,
  children,
}: {
  icon: typeof FolderOpen
  onClick(): void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-3 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-ring"
    >
      <Icon aria-hidden="true" className="size-4 text-muted-foreground" />
      {children}
    </button>
  )
}

function ProjectSelector({
  open,
  onOpenChange,
  projects,
}: {
  open: boolean
  onOpenChange(open: boolean): void
  projects: { data?: ProjectSummary[]; isPending: boolean; isError: boolean }
}) {
  const router = useRouter()
  const [search, setSearch] = useState("")
  const [activeIndex, setActiveIndex] = useState(0)
  const needle = search.trim().toLocaleLowerCase()
  const filtered = (projects.data ?? []).filter((project) =>
    `${project.name} ${project.rootPath}`.toLocaleLowerCase().includes(needle)
  )
  const select = (id: string) => {
    onOpenChange(false)
    setSearch("")
    router.push(`/projects/${id}`)
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-hidden sm:max-w-lg"
        data-project-selector
      >
        <DialogHeader>
          <DialogTitle>Open Project</DialogTitle>
          <DialogDescription>Choose a registered project.</DialogDescription>
        </DialogHeader>
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            autoFocus
            aria-label="Search registered projects"
            placeholder="Search projects"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value)
              setActiveIndex(0)
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" && filtered.length) {
                event.preventDefault()
                setActiveIndex((index) => (index + 1) % filtered.length)
              }
              if (event.key === "ArrowUp" && filtered.length) {
                event.preventDefault()
                setActiveIndex(
                  (index) => (index - 1 + filtered.length) % filtered.length
                )
              }
              if (event.key === "Enter" && filtered.length) {
                event.preventDefault()
                select(filtered[Math.min(activeIndex, filtered.length - 1)].id)
              }
            }}
            className="pl-9"
          />
        </div>
        <div
          className="max-h-72 min-h-16 overflow-y-auto"
          role="listbox"
          aria-label="Registered projects"
        >
          {projects.isPending ? (
            <p role="status" className="p-3 text-sm text-muted-foreground">
              Loading projects...
            </p>
          ) : projects.isError ? (
            <p role="alert" className="p-3 text-sm text-destructive">
              Projects are temporarily unavailable.
            </p>
          ) : filtered.length === 0 ? (
            <p className="p-3 text-sm text-muted-foreground">
              {needle ? "No matching projects." : "No registered projects."}
            </p>
          ) : (
            filtered.map((project, index) => (
              <button
                key={project.id}
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => select(project.id)}
                className="block w-full min-w-0 rounded-md px-3 py-2 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-selected:bg-accent"
              >
                <span className="block truncate text-sm font-medium">
                  {project.name}
                </span>
                <span className="block truncate font-mono text-xs text-muted-foreground">
                  {project.rootPath}
                </span>
              </button>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
