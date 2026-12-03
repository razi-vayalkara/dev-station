"use client"

import { useQuery } from "@tanstack/react-query"
import { Copy, FolderOpen, Pencil, Trash2 } from "lucide-react"
import Link from "next/link"
import { useState } from "react"
import { EmptyState } from "@/components/shared/empty-state"
import { PageHeader } from "@/components/shared/page-header"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { fetchProject, projectKeys, ProjectApiError } from "@/lib/projects/browser-client"
import { ProjectForm } from "./project-form"
import { RemoveProjectDialog } from "./remove-project-dialog"

export function ProjectDetailsView({ projectId, initiallyEditing = false }: { projectId: string; initiallyEditing?: boolean }) {
  const [editing, setEditing] = useState(initiallyEditing)
  const query = useQuery({ queryKey: projectKeys.detail(projectId), queryFn: ({ signal }) => fetchProject(projectId, signal), retry: (count, error) => !(error instanceof ProjectApiError && error.code === "PROJECT_NOT_FOUND") && count < 1 })
  if (query.isLoading) return <div className="h-64 animate-pulse rounded-xl bg-muted" />
  if (query.isError || !query.data) return <EmptyState icon={<FolderOpen />} title={query.error instanceof ProjectApiError && query.error.code === "PROJECT_NOT_FOUND" ? "Project not found" : "Project unavailable"} description="The project could not be loaded. Its registration has not been changed." actions={<Button asChild variant="outline"><Link href="/projects">Back to Projects</Link></Button>} />
  const project = query.data; const availability = { available: "Available", missing: "Directory missing", inaccessible: "Directory inaccessible", unsupported: "Unsupported path" }[project.directoryAvailability]
  return <div className="grid gap-6"><div className="text-sm text-muted-foreground"><Link href="/projects" className="hover:text-foreground">Projects</Link><span aria-hidden="true"> / </span><span>{project.name}</span></div><PageHeader title={project.name} description={project.description ?? undefined} actions={<div className="flex flex-wrap gap-2"><Button variant="outline" onClick={() => navigator.clipboard.writeText(project.rootPath)}><Copy />Copy Path</Button><Button variant="outline" onClick={() => setEditing(true)}><Pencil />Edit Project</Button><RemoveProjectDialog project={project} redirect><Button variant="destructive"><Trash2 />Remove Project</Button></RemoveProjectDialog></div>} />
    <section className="grid gap-4 rounded-xl border p-5"><div><h2 className="text-sm font-medium">Root directory</h2><p className="mt-1 break-all font-mono text-sm text-muted-foreground">{project.rootPath}</p></div><div className="flex flex-wrap gap-x-8 gap-y-3 text-sm"><div><span className="text-muted-foreground">Directory status</span><p className={project.directoryAvailability === "available" ? "text-foreground" : "text-destructive"}>{availability}</p></div><div><span className="text-muted-foreground">Created</span><p>{new Date(project.createdAt).toLocaleString()}</p></div><div><span className="text-muted-foreground">Modified</span><p>{new Date(project.updatedAt).toLocaleString()}</p></div></div></section>
    <section className="grid gap-3 rounded-xl border p-5"><div><h2 className="font-medium">Services</h2><p className="text-sm text-muted-foreground">{project.serviceCount} configured. Service management arrives in the next phase.</p></div>{project.serviceCount === 0 && <p className="text-sm text-muted-foreground">No services configured.</p>}</section>
    <Dialog open={editing} onOpenChange={setEditing}><DialogContent className="max-w-xl"><DialogHeader><DialogTitle>Edit project</DialogTitle><DialogDescription>Update project metadata or select another existing directory.</DialogDescription></DialogHeader><ProjectForm project={project} onCancel={() => setEditing(false)} onComplete={() => setEditing(false)} /></DialogContent></Dialog>
  </div>
}
