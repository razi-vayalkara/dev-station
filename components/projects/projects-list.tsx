"use client"

import { useQuery } from "@tanstack/react-query"
import {
  Copy,
  Ellipsis,
  Eye,
  FolderOpen,
  Pencil,
  Plus,
  Search,
  Trash2,
} from "lucide-react"
import Link from "next/link"
import { useMemo, useState } from "react"
import { EmptyState } from "@/components/shared/empty-state"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { fetchProjects, projectKeys } from "@/lib/projects/browser-client"
import { useProjectManagementDialogs } from "./project-management-dialogs"
import { RemoveProjectDialog } from "./remove-project-dialog"

export function ProjectsList() {
  const [search, setSearch] = useState("")
  const { openCreateProject, openEditProject } = useProjectManagementDialogs()
  const query = useQuery({
    queryKey: projectKeys.all,
    queryFn: ({ signal }) => fetchProjects(signal),
    retry: 1,
    staleTime: 5_000,
  })
  const filtered = useMemo(
    () =>
      query.data?.filter((project) =>
        `${project.name} ${project.description ?? ""} ${project.rootPath}`
          .toLowerCase()
          .includes(search.toLowerCase())
      ) ?? [],
    [query.data, search]
  )
  if (query.isLoading)
    return (
      <div className="grid gap-3" aria-label="Loading projects">
        {[1, 2, 3].map((item) => (
          <div key={item} className="h-28 animate-pulse rounded-xl bg-muted" />
        ))}
      </div>
    )
  if (query.isError)
    return (
      <EmptyState
        icon={<FolderOpen />}
        title="Projects unavailable"
        description="The daemon or database could not be reached. Your registrations have not been changed."
        actions={<Button onClick={() => query.refetch()}>Try again</Button>}
      />
    )
  if (!query.data?.length)
    return (
      <EmptyState
        icon={<FolderOpen />}
        title="No projects yet"
        description="Register an existing local directory to get started."
        actions={
          <Button type="button" onClick={openCreateProject}>
            <Plus />
            Add Project
          </Button>
        }
      />
    )
  return (
    <div className="grid gap-4">
      <div className="relative max-w-md">
        <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search projects"
          className="pl-9"
        />
      </div>
      {filtered.length === 0 ? (
        <EmptyState
          icon={<Search />}
          title="No matching projects"
          description="Try a different name, description, or path."
        />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {filtered.map((project) => (
            <article
              key={project.id}
              className="grid gap-3 rounded-xl border p-4"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <Link
                    href={`/projects/${project.id}`}
                    className="font-medium hover:underline"
                  >
                    {project.name}
                  </Link>
                  {project.description && (
                    <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">
                      {project.description}
                    </p>
                  )}
                </div>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Actions for ${project.name}`}
                    >
                      <Ellipsis />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem asChild>
                      <Link href={`/projects/${project.id}`}>
                        <Eye />
                        View project
                      </Link>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => openEditProject(project.id)}
                    >
                      <Pencil />
                      Edit project
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() =>
                        navigator.clipboard.writeText(project.rootPath)
                      }
                    >
                      <Copy />
                      Copy project path
                    </DropdownMenuItem>
                    <RemoveProjectDialog project={project}>
                      <DropdownMenuItem
                        variant="destructive"
                        onSelect={(event) => event.preventDefault()}
                      >
                        <Trash2 />
                        Remove registration
                      </DropdownMenuItem>
                    </RemoveProjectDialog>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              <p
                className="truncate font-mono text-xs text-muted-foreground"
                title={project.rootPath}
              >
                {project.rootPath}
              </p>
              <p className="text-xs text-muted-foreground">
                {project.serviceCount} configured{" "}
                {project.serviceCount === 1 ? "service" : "services"}
              </p>
            </article>
          ))}
        </div>
      )}
    </div>
  )
}
