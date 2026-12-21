"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { LoaderCircle } from "lucide-react"
import { useRouter } from "next/navigation"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import {
  projectKeys,
  ProjectApiError,
  removeProject,
} from "@/lib/projects/browser-client"
import type { ProjectSummary } from "@/lib/contracts/projects"

export function RemoveProjectDialog({
  project,
  children,
  redirect = false,
  onRemoved,
  open: controlledOpen,
  onOpenChange,
  restoreFocus,
}: {
  project: ProjectSummary
  children?: React.ReactNode
  redirect?: boolean
  onRemoved?: () => void
  open?: boolean
  onOpenChange?: (open: boolean) => void
  restoreFocus?: () => void
}) {
  const [internalOpen, setInternalOpen] = useState(false)
  const open = controlledOpen ?? internalOpen
  const setOpen = onOpenChange ?? setInternalOpen
  const [error, setError] = useState("")
  const client = useQueryClient()
  const router = useRouter()
  const mutation = useMutation({
    mutationFn: () => removeProject(project.id),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: projectKeys.all })
      setOpen(false)
      onRemoved?.()
      if (redirect) router.push("/projects")
    },
    onError: (cause) =>
      setError(
        cause instanceof ProjectApiError
          ? cause.message
          : "The registration could not be removed."
      ),
  })
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!mutation.isPending) setOpen(next)
      }}
    >
      {children && <AlertDialogTrigger asChild>{children}</AlertDialogTrigger>}
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          if (!restoreFocus) return
          event.preventDefault()
          restoreFocus()
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {project.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Removing this project from Local Station does not delete its source
            files or local project directory.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <p className="truncate font-mono text-xs text-muted-foreground">
          {project.rootPath}
        </p>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel asChild>
            <Button variant="outline" disabled={mutation.isPending}>
              Cancel
            </Button>
          </AlertDialogCancel>
          <AlertDialogAction asChild>
            <Button
              variant="destructive"
              disabled={mutation.isPending}
              onClick={(event) => {
                event.preventDefault()
                mutation.mutate()
              }}
            >
              {mutation.isPending && <LoaderCircle className="animate-spin" />}
              Remove registration
            </Button>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
