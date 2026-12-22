"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { LoaderCircle } from "lucide-react"
import { useRouter } from "next/navigation"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  createProject,
  importWorkspace,
  projectKeys,
  ProjectApiError,
  updateProject,
  validateDirectory,
} from "@/lib/projects/browser-client"
import type { ProjectDetails } from "@/lib/contracts/projects"
import { FolderBrowse } from "./folder-browse"
import { WorkspaceReview, useWorkspaceReview } from "./workspace-review"
import { workspaceImportSchema } from "@/lib/contracts/workspace-import"
import { Textarea } from "@/components/ui/textarea"

export function ProjectForm({
  project,
  onComplete,
  onCancel,
  onDirtyChange,
  onPendingChange,
  focusDirectory = false,
}: {
  project?: ProjectDetails
  onComplete?: (project: ProjectDetails) => void
  onCancel?: () => void
  onDirtyChange?: (dirty: boolean) => void
  onPendingChange?: (pending: boolean) => void
  focusDirectory?: boolean
}) {
  const router = useRouter()
  const client = useQueryClient()
  const [name, setName] = useState(project?.name ?? "")
  const [nameEdited, setNameEdited] = useState(Boolean(project))
  const [rootPath, setRootPath] = useState(project?.rootPath ?? "")
  const [description, setDescription] = useState(project?.description ?? "")
  const [error, setError] = useState("")
  const workspace = useWorkspaceReview(project ? "" : rootPath.trim())
  const review = workspace.current?.review
  const importing =
    review &&
    (review.applications.length > 0 || review.manualServices.length > 0)
  const dirty =
    name !== (project?.name ?? "") ||
    rootPath !== (project?.rootPath ?? "") ||
    description !== (project?.description ?? "")
  const mutation = useMutation({
    mutationFn: async () => {
      const input: {
        name: string
        description: string | null
        rootPath?: string
      } = { name: name.trim(), description: description.trim() || null }
      if (review && importing) {
        const { rootPath, ...selection } = review
        const parsed = workspaceImportSchema.safeParse({
          ...selection,
          project: { ...input, rootPath },
        })
        if (!parsed.success)
          throw new ProjectApiError(
            "INVALID_REQUEST",
            "Check for duplicate names, invalid folders, commands or ports."
          )
        return importWorkspace(parsed.data)
      }
      if (!project || rootPath !== project.rootPath)
        input.rootPath = (await validateDirectory(rootPath)).displayPath
      return project
        ? updateProject(project.id, input)
        : createProject({ ...input, rootPath: input.rootPath! })
    },
    onSuccess: async (stored) => {
      await client.invalidateQueries({ queryKey: projectKeys.all })
      await client.invalidateQueries({
        queryKey: projectKeys.detail(stored.id),
      })
      if (onComplete) onComplete(stored)
      else if (!project) router.push(`/projects/${stored.id}`)
    },
    onError: (cause) =>
      setError(
        cause instanceof ProjectApiError
          ? cause.message
          : "The project could not be saved."
      ),
  })
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange])
  useEffect(
    () => onPendingChange?.(mutation.isPending),
    [mutation.isPending, onPendingChange]
  )
  const scanning =
    workspace.valid && !workspace.skip && !workspace.failed && !review
  const disabled =
    !name.trim() || !rootPath.trim() || mutation.isPending || scanning
  function selectRoot(selected: string) {
    setRootPath(selected)
    if (!nameEdited && !name.trim())
      setName(selected.split(/[\\/]/).filter(Boolean).at(-1) ?? "")
  }
  return (
    <>
      <form
        className="grid gap-5"
        onSubmit={(event) => {
          event.preventDefault()
          if (disabled) return
          setError("")
          mutation.mutate()
        }}
      >
        <div className="grid gap-2">
          <label htmlFor="project-name" className="text-sm font-medium">
            Project name
          </label>
          <Input
            id="project-name"
            value={name}
            maxLength={120}
            onChange={(event) => {
              setName(event.target.value)
              setNameEdited(true)
            }}
            required
          />
        </div>
        <div className="grid gap-2">
          <label htmlFor="project-path" className="text-sm font-medium">
            Project directory
          </label>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
            <Input
              id="project-path"
              autoFocus={focusDirectory}
              value={rootPath}
              onChange={(event) => setRootPath(event.target.value)}
              required
              className="font-mono"
              placeholder="C:\\work\\project"
            />
            <FolderBrowse
              value={rootPath}
              onSelect={selectRoot}
              disabled={mutation.isPending}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            Enter an existing absolute local Windows directory.
          </p>
        </div>
        <div className="grid gap-2">
          <label htmlFor="project-description" className="text-sm font-medium">
            Description{" "}
            <span className="font-normal text-muted-foreground">
              (optional)
            </span>
          </label>
          <Textarea
            id="project-description"
            value={description}
            maxLength={2000}
            onChange={(event) => setDescription(event.target.value)}
            className="min-h-24"
          />
        </div>
        {!project && (
          <WorkspaceReview state={workspace} disabled={mutation.isPending} />
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={mutation.isPending}
            onClick={() =>
              onCancel
                ? onCancel()
                : router.push(project ? `/projects/${project.id}` : "/projects")
            }
          >
            Cancel
          </Button>
          <Button type="submit" disabled={disabled}>
            {mutation.isPending && <LoaderCircle className="animate-spin" />}
            {project
              ? "Save changes"
              : importing
                ? "Import project"
                : "Create Project"}
          </Button>
        </div>
      </form>
    </>
  )
}
