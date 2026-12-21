"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Ellipsis,
  FolderOpen,
  FolderPlus,
  LoaderCircle,
  PanelLeftClose,
  Pencil,
  Play,
  Plus,
  RotateCw,
  Search,
  Square,
  Trash2,
  X,
} from "lucide-react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { useMemo, useRef, useState } from "react"

import { RemoveProjectDialog } from "@/components/projects/remove-project-dialog"
import { useProjectManagementDialogs } from "@/components/projects/project-management-dialogs"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  aggregateProjectRuntime,
  projectIdFromPathname,
  type ProjectRuntimePresentation,
} from "@/lib/app-shell/sidebar-presentation"
import type { DaemonConnectionState } from "@/lib/contracts/daemon"
import type { ProjectSummary } from "@/lib/contracts/projects"
import { fetchDaemonStatus } from "@/lib/daemon/browser-client"
import {
  fetchProjects,
  projectKeys,
  ProjectApiError,
} from "@/lib/projects/browser-client"
import {
  fetchProjectRuntime,
  operateProject,
  runtimeKeys,
  RuntimeApiError,
} from "@/lib/services/runtime-browser-client"
import { cn } from "@/lib/utils"

const projectRowClass =
  "flex h-9 min-w-0 items-center gap-2 rounded-md px-2 pr-9 text-sm outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring"

const indicatorClass: Record<ProjectRuntimePresentation["state"], string> = {
  unavailable: "bg-muted-foreground/50",
  loading: "bg-amber-500 animate-pulse motion-reduce:animate-none",
  none: "border border-muted-foreground/50 bg-transparent",
  failed: "bg-destructive",
  transitioning: "bg-amber-500",
  running: "bg-emerald-500",
  stopped: "bg-muted-foreground",
  partial: "bg-amber-500",
}

function RuntimeIndicator({ status }: { status: ProjectRuntimePresentation }) {
  return (
    <span className="shrink-0" title={status.label}>
      <span
        aria-hidden="true"
        className={cn(
          "block size-2 rounded-full",
          indicatorClass[status.state]
        )}
      />
      <span className="sr-only">{status.label}</span>
    </span>
  )
}

function ProjectRow({
  project,
  selected,
  daemonState,
  onNavigate,
  onEdit,
}: {
  project: ProjectSummary
  selected: boolean
  daemonState?: DaemonConnectionState
  onNavigate?(): void
  onEdit(projectId: string): void
}) {
  const client = useQueryClient()
  const [menuOpen, setMenuOpen] = useState(false)
  const [operationMessage, setOperationMessage] = useState("")
  const runtime = useQuery({
    queryKey: runtimeKeys.project(project.id),
    queryFn: ({ signal }) => fetchProjectRuntime(project.id, signal),
    enabled: selected,
    retry: 1,
    staleTime: 2_000,
    refetchInterval: false,
  })
  const status = aggregateProjectRuntime({
    serviceCount: project.serviceCount,
    summary: runtime.data?.summary,
    daemonState,
    pending: runtime.isPending && selected,
    error: runtime.isError,
    dataUpdatedAt: runtime.dataUpdatedAt,
  })
  const summary = runtime.data?.summary
  const reliable = !["unavailable", "loading"].includes(status.state)
  const lifecycle = useMutation({
    mutationFn: (operation: "start" | "stop") =>
      operateProject(project.id, operation),
    retry: false,
    onSuccess: (result) => {
      const failures = result.results.flatMap((item) =>
        item.error ? [item.error.message] : []
      )
      setOperationMessage(
        failures.length
          ? `${project.name}: ${failures.join(" ")}`
          : `${project.name} services updated.`
      )
    },
    onError: (error) =>
      setOperationMessage(
        error instanceof RuntimeApiError
          ? error.message
          : "The project operation failed."
      ),
    onSettled: () =>
      client.invalidateQueries({ queryKey: runtimeKeys.project(project.id) }),
  })

  return (
    <li className="group relative" data-project-navigation-item>
      <Link
        href={`/projects/${project.id}`}
        aria-current={selected ? "page" : undefined}
        title={project.name}
        onClick={onNavigate}
        className={cn(
          projectRowClass,
          selected && "bg-sidebar-accent text-sidebar-accent-foreground"
        )}
      >
        <FolderOpen aria-hidden="true" className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{project.name}</span>
        <RuntimeIndicator status={status} />
      </Link>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={`Actions for ${project.name}`}
            className={cn(
              "absolute top-1.5 right-1 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
              menuOpen && "opacity-100"
            )}
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="start" className="w-52">
          <DropdownMenuItem asChild>
            <Link href={`/projects/${project.id}`} onClick={onNavigate}>
              <FolderOpen /> Open Project
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onEdit(project.id)}>
            <Pencil /> Edit Project
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={
              !reliable ||
              !project.serviceCount ||
              lifecycle.isPending ||
              summary?.running === summary?.total
            }
            onSelect={() => lifecycle.mutate("start")}
          >
            <Play /> Start All Services
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={
              !reliable ||
              !project.serviceCount ||
              lifecycle.isPending ||
              !summary ||
              summary.running +
                summary.preparing +
                summary.starting +
                summary.stopping ===
                0
            }
            onSelect={() => lifecycle.mutate("stop")}
          >
            <Square /> Stop All Services
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <RemoveProjectDialog
            project={project}
            redirect={selected}
            onRemoved={onNavigate}
          >
            <DropdownMenuItem
              variant="destructive"
              onSelect={(event) => event.preventDefault()}
            >
              <Trash2 /> Remove Project
            </DropdownMenuItem>
          </RemoveProjectDialog>
        </DropdownMenuContent>
      </DropdownMenu>
      {lifecycle.isPending && (
        <LoaderCircle
          aria-label={`Updating ${project.name} services`}
          className="absolute top-3 right-9 size-3 animate-spin"
        />
      )}
      {operationMessage && (
        <p role="status" className="px-2 py-1 text-xs text-muted-foreground">
          {operationMessage}
        </p>
      )}
    </li>
  )
}

export function ProjectsContextualSidebar({
  mode,
  onCollapse,
  onNavigate,
  onManageProject,
}: {
  mode: "desktop" | "drawer"
  onCollapse(): void
  onNavigate?(): void
  onManageProject(
    open: (restoreFocus?: () => void) => void,
    trigger: HTMLButtonElement
  ): void
}) {
  const { openCreateProject, openAddExistingProject, openEditProject } =
    useProjectManagementDialogs()
  const pathname = usePathname()
  const selectedId = projectIdFromPathname(pathname)
  const searchRef = useRef<HTMLInputElement>(null)
  const [searchVisible, setSearchVisible] = useState(false)
  const [search, setSearch] = useState("")
  const projects = useQuery({
    queryKey: projectKeys.all,
    queryFn: ({ signal }) => fetchProjects(signal),
    retry: 1,
    staleTime: 5_000,
  })
  const daemon = useQuery({
    queryKey: ["daemon", "status"],
    queryFn: ({ signal }) => fetchDaemonStatus(signal),
    retry: 1,
  })
  const filtered = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase()
    if (!needle) return projects.data ?? []
    return (projects.data ?? []).filter((project) =>
      `${project.name} ${project.description ?? ""} ${project.rootPath}`
        .toLocaleLowerCase()
        .includes(needle)
    )
  }, [projects.data, search])
  const disconnected =
    projects.error instanceof ProjectApiError &&
    ["DAEMON_UNAVAILABLE", "DAEMON_NOT_CONFIGURED"].includes(
      projects.error.code
    )

  const revealSearch = () => {
    setSearchVisible(true)
    requestAnimationFrame(() => searchRef.current?.focus())
  }

  return (
    <aside
      aria-label="Projects navigation"
      data-projects-contextual-sidebar
      data-sidebar-mode={mode}
      className="flex h-full min-h-0 min-w-0 flex-col bg-sidebar text-sidebar-foreground"
    >
      <div className="flex h-13 shrink-0 items-center gap-2 border-b px-2">
        <span className="min-w-0 flex-1 truncate px-1 text-sm font-semibold">
          Local Station
        </span>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Search projects"
              onClick={revealSearch}
            >
              <Search />
            </Button>
          </TooltipTrigger>
          <TooltipContent sideOffset={5}>Search projects</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={
                mode === "desktop"
                  ? "Collapse projects sidebar"
                  : "Close projects navigation"
              }
              onClick={onCollapse}
            >
              {mode === "desktop" ? <PanelLeftClose /> : <X />}
            </Button>
          </TooltipTrigger>
          <TooltipContent sideOffset={5}>
            {mode === "desktop" ? "Collapse sidebar" : "Close navigation"}
          </TooltipContent>
        </Tooltip>
      </div>

      <div className="grid shrink-0 gap-2 border-b p-2">
        {searchVisible && (
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={searchRef}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return
                if (search) setSearch("")
                else setSearchVisible(false)
              }}
              aria-label="Search registered projects"
              placeholder="Search projects"
              className="h-8 pr-8 pl-8 text-sm"
            />
            {!!search && (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="Clear project search"
                className="absolute top-1 right-1"
                onClick={() => {
                  setSearch("")
                  searchRef.current?.focus()
                }}
              >
                <X />
              </Button>
            )}
          </div>
        )}
        <button
          type="button"
          className={projectRowClass}
          onClick={(event) =>
            onManageProject(openCreateProject, event.currentTarget)
          }
        >
          <Plus aria-hidden="true" className="size-4 shrink-0" /> Create Project
        </button>
        <button
          type="button"
          className={projectRowClass}
          onClick={(event) =>
            onManageProject(openAddExistingProject, event.currentTarget)
          }
        >
          <FolderPlus aria-hidden="true" className="size-4 shrink-0" /> Add
          Project
        </button>
      </div>

      <div
        className="min-h-0 flex-1 overflow-y-auto p-2"
        data-project-sidebar-scroll
      >
        {projects.isPending ? (
          <div aria-label="Loading projects" className="grid gap-1.5">
            {[1, 2, 3, 4].map((item) => (
              <div
                key={item}
                className="h-9 animate-pulse rounded-md bg-muted motion-reduce:animate-none"
              />
            ))}
          </div>
        ) : projects.isError ? (
          <div className="grid justify-items-start gap-2 p-2 text-xs text-muted-foreground">
            <p>
              {disconnected
                ? "The daemon is unavailable."
                : "Projects could not be loaded."}
            </p>
            <Button
              size="xs"
              variant="outline"
              onClick={() => projects.refetch()}
            >
              <RotateCw /> Retry
            </Button>
          </div>
        ) : !projects.data?.length ? (
          <p className="p-2 text-xs text-muted-foreground">
            No registered projects yet.
          </p>
        ) : !filtered.length ? (
          <div className="grid justify-items-start gap-2 p-2 text-xs text-muted-foreground">
            <p>No projects match this search.</p>
            <Button size="xs" variant="ghost" onClick={() => setSearch("")}>
              Clear search
            </Button>
          </div>
        ) : (
          <nav aria-label="Registered projects">
            <ul className="grid grid-cols-1 gap-0.5">
              {filtered.map((project) => (
                <ProjectRow
                  key={project.id}
                  project={project}
                  selected={project.id === selectedId}
                  daemonState={daemon.data?.state}
                  onNavigate={onNavigate}
                  onEdit={openEditProject}
                />
              ))}
            </ul>
          </nav>
        )}
      </div>
    </aside>
  )
}
