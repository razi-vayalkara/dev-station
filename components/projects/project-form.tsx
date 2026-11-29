"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { FolderSearch, LoaderCircle } from "lucide-react"
import { useRouter } from "next/navigation"
import { useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { createProject, projectKeys, ProjectApiError, updateProject, validateDirectory } from "@/lib/projects/browser-client"
import type { ProjectDetails } from "@/lib/contracts/projects"
import { DirectorySelector } from "./directory-selector"

export function ProjectForm({ project, onComplete, onCancel }: { project?: ProjectDetails; onComplete?: () => void; onCancel?: () => void }) {
  const router = useRouter(); const client = useQueryClient()
  const [name, setName] = useState(project?.name ?? ""); const [nameEdited, setNameEdited] = useState(Boolean(project))
  const [rootPath, setRootPath] = useState(project?.rootPath ?? ""); const [description, setDescription] = useState(project?.description ?? "")
  const [browserOpen, setBrowserOpen] = useState(false); const [error, setError] = useState("")
  const browseButton = useRef<HTMLButtonElement>(null)
  const mutation = useMutation({ mutationFn: async () => {
    const input: { name: string; description: string | null; rootPath?: string } = { name: name.trim(), description: description.trim() || null }
    if (!project || rootPath !== project.rootPath) input.rootPath = (await validateDirectory(rootPath)).displayPath
    return project ? updateProject(project.id, input) : createProject({ ...input, rootPath: input.rootPath! })
  }, onSuccess: async (stored) => { await client.invalidateQueries({ queryKey: projectKeys.all }); await client.invalidateQueries({ queryKey: projectKeys.detail(stored.id) }); if (project) onComplete?.(); else router.push(`/projects/${stored.id}`) }, onError: (cause) => setError(cause instanceof ProjectApiError ? cause.message : "The project could not be saved.") })
  const disabled = !name.trim() || !rootPath.trim() || mutation.isPending
  return <><form className="grid gap-5" onSubmit={(event) => { event.preventDefault(); if (disabled) return; setError(""); mutation.mutate() }}>
    <div className="grid gap-2"><label htmlFor="project-name" className="text-sm font-medium">Project name</label><Input id="project-name" value={name} maxLength={120} onChange={(event) => { setName(event.target.value); setNameEdited(true) }} required /></div>
    <div className="grid gap-2"><label htmlFor="project-path" className="text-sm font-medium">Project directory</label><div className="flex gap-2"><Input id="project-path" value={rootPath} onChange={(event) => setRootPath(event.target.value)} required className="font-mono" placeholder="C:\\work\\project" /><Button ref={browseButton} type="button" variant="outline" onClick={() => setBrowserOpen(true)}><FolderSearch />Browse</Button></div><p className="text-xs text-muted-foreground">Enter an existing absolute local Windows directory.</p></div>
    <div className="grid gap-2"><label htmlFor="project-description" className="text-sm font-medium">Description <span className="font-normal text-muted-foreground">(optional)</span></label><textarea id="project-description" value={description} maxLength={2000} onChange={(event) => setDescription(event.target.value)} className="min-h-24 rounded-lg border bg-transparent px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" /></div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <div className="flex justify-end gap-2"><Button type="button" variant="outline" disabled={mutation.isPending} onClick={() => onCancel ? onCancel() : router.push(project ? `/projects/${project.id}` : "/projects")}>Cancel</Button><Button type="submit" disabled={disabled}>{mutation.isPending && <LoaderCircle className="animate-spin" />}{project ? "Save changes" : "Register Project"}</Button></div>
  </form>
    <DirectorySelector key={browserOpen ? rootPath : "closed"} open={browserOpen} initialPath={rootPath} onOpenChange={setBrowserOpen} restoreFocus={() => browseButton.current?.focus()} onSelect={(selected) => { setRootPath(selected); if (!nameEdited && !name.trim()) { const suggested = selected.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? ""; setName(suggested) } }} />
  </>
}
