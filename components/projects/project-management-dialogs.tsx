"use client"

import { useQuery } from "@tanstack/react-query"
import { LoaderCircle, RotateCw, X } from "lucide-react"
import { usePathname, useRouter } from "next/navigation"
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"

import { ProjectForm } from "@/components/projects/project-form"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { ProjectDetails } from "@/lib/contracts/projects"
import {
  fetchProject,
  projectKeys,
  ProjectApiError,
} from "@/lib/projects/browser-client"

type DialogTarget =
  | {
      kind: "create"
      instance: number
      focusDirectory?: boolean
      restoreFocus?: () => void
    }
  | {
      kind: "edit"
      projectId: string
      instance: number
      restoreFocus?: () => void
    }
  | null

type ProjectManagementDialogs = {
  openCreateProject(restoreFocus?: () => void): void
  openAddExistingProject(restoreFocus?: () => void): void
  openEditProject(projectId: string, restoreFocus?: () => void): void
}

const ProjectManagementDialogsContext =
  createContext<ProjectManagementDialogs | null>(null)

export function useProjectManagementDialogs() {
  const value = useContext(ProjectManagementDialogsContext)
  if (!value) {
    throw new Error(
      "useProjectManagementDialogs must be used inside ProjectManagementDialogProvider"
    )
  }
  return value
}

export function ProjectManagementDialogProvider({
  children,
}: {
  children: ReactNode
}) {
  const pathname = usePathname()
  const router = useRouter()
  const [target, setTarget] = useState<DialogTarget>(null)
  const [dirty, setDirty] = useState(false)
  const [pending, setPending] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const nextInstance = useRef(0)
  const legacyRouteDismissed = useRef(false)
  const previousPathname = useRef(pathname)

  const resetLifecycle = useCallback(() => {
    setDirty(false)
    setPending(false)
    setConfirmDiscard(false)
  }, [])

  const openRegistration = useCallback(
    (focusDirectory: boolean, restoreFocus?: () => void) => {
      resetLifecycle()
      nextInstance.current += 1
      setTarget({
        kind: "create",
        instance: nextInstance.current,
        focusDirectory,
        restoreFocus,
      })
    },
    [resetLifecycle]
  )

  const openCreateProject = useCallback(
    (restoreFocus?: () => void) => openRegistration(false, restoreFocus),
    [openRegistration]
  )

  const openAddExistingProject = useCallback(
    (restoreFocus?: () => void) => openRegistration(true, restoreFocus),
    [openRegistration]
  )

  const openEditProject = useCallback(
    (projectId: string, restoreFocus?: () => void) => {
      resetLifecycle()
      nextInstance.current += 1
      setTarget({
        kind: "edit",
        projectId,
        restoreFocus,
        instance: nextInstance.current,
      })
    },
    [resetLifecycle]
  )

  useEffect(() => {
    if (previousPathname.current !== pathname) {
      previousPathname.current = pathname
      setTarget(null)
      resetLifecycle()
    }
    if (pathname !== "/projects/new") {
      legacyRouteDismissed.current = false
    } else if (!legacyRouteDismissed.current && target?.kind !== "create") {
      openCreateProject()
    }
  }, [openCreateProject, pathname, resetLifecycle, target?.kind])

  const closeImmediately = useCallback(() => {
    if (pathname === "/projects/new") legacyRouteDismissed.current = true
    setTarget(null)
    resetLifecycle()
    if (pathname === "/projects/new") router.replace("/projects")
  }, [pathname, resetLifecycle, router])

  const requestClose = useCallback(() => {
    if (pending) return
    if (dirty) {
      setConfirmDiscard(true)
      return
    }
    closeImmediately()
  }, [closeImmediately, dirty, pending])

  const completeCreate = useCallback(
    (project: ProjectDetails) => {
      if (pathname === "/projects/new") legacyRouteDismissed.current = true
      setTarget(null)
      resetLifecycle()
      router.push(`/projects/${project.id}`)
    },
    [pathname, resetLifecycle, router]
  )

  const completeEdit = useCallback(() => {
    setTarget(null)
    resetLifecycle()
  }, [resetLifecycle])

  const contextValue = useMemo(
    () => ({ openCreateProject, openAddExistingProject, openEditProject }),
    [openCreateProject, openAddExistingProject, openEditProject]
  )

  return (
    <ProjectManagementDialogsContext.Provider value={contextValue}>
      {children}
      <ProjectManagementDialog
        target={target}
        dirty={dirty}
        pending={pending}
        onDirtyChange={setDirty}
        onPendingChange={setPending}
        onRequestClose={requestClose}
        onCreateComplete={completeCreate}
        onEditComplete={completeEdit}
      />
      <AlertDialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard unsaved changes?</AlertDialogTitle>
            <AlertDialogDescription>
              The values entered in this project form will be lost.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="outline">Keep editing</Button>
            </AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button variant="destructive" onClick={closeImmediately}>
                Discard changes
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </ProjectManagementDialogsContext.Provider>
  )
}

function ProjectManagementDialog({
  target,
  dirty,
  pending,
  onDirtyChange,
  onPendingChange,
  onRequestClose,
  onCreateComplete,
  onEditComplete,
}: {
  target: DialogTarget
  dirty: boolean
  pending: boolean
  onDirtyChange(dirty: boolean): void
  onPendingChange(pending: boolean): void
  onRequestClose(): void
  onCreateComplete(project: ProjectDetails): void
  onEditComplete(project: ProjectDetails): void
}) {
  const editingId = target?.kind === "edit" ? target.projectId : null
  const project = useQuery({
    queryKey: projectKeys.detail(editingId ?? ""),
    queryFn: ({ signal }) => fetchProject(editingId!, signal),
    enabled: Boolean(editingId),
    retry: (count, error) =>
      !(
        error instanceof ProjectApiError && error.code === "PROJECT_NOT_FOUND"
      ) && count < 1,
  })
  const creating = target?.kind === "create"
  const title = creating ? "Create project" : "Edit project"

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onRequestClose()
      }}
    >
      {target && (
        <DialogContent
          showCloseButton={false}
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl"
          onPointerDownOutside={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            if (target.restoreFocus) {
              event.preventDefault()
              target.restoreFocus()
            }
          }}
          onEscapeKeyDown={(event) => {
            if (pending) event.preventDefault()
          }}
          data-project-management-dialog
          data-project-dialog-kind={target.kind}
          data-project-dialog-dirty={dirty || undefined}
        >
          <DialogHeader className="pr-8">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {creating
                ? "Register an existing local directory with Local Station. Its contents will not be modified."
                : "Update the project metadata or choose another existing directory."}
            </DialogDescription>
          </DialogHeader>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="absolute top-2 right-2"
            aria-label={`Close ${title.toLocaleLowerCase()} dialog`}
            disabled={pending}
            onClick={onRequestClose}
          >
            <X />
          </Button>
          {creating ? (
            <ProjectForm
              key={`create:${target.instance}`}
              focusDirectory={target.focusDirectory}
              onCancel={onRequestClose}
              onComplete={onCreateComplete}
              onDirtyChange={onDirtyChange}
              onPendingChange={onPendingChange}
            />
          ) : project.isPending ? (
            <div
              className="flex min-h-40 items-center justify-center text-muted-foreground"
              role="status"
            >
              <LoaderCircle className="mr-2 animate-spin" /> Loading project
            </div>
          ) : project.isError || !project.data ? (
            <div className="grid gap-3 rounded-lg bg-destructive/10 p-4">
              <p role="alert" className="text-sm text-destructive">
                The selected project could not be loaded. No changes were made.
              </p>
              <Button
                type="button"
                variant="outline"
                className="w-fit"
                onClick={() => project.refetch()}
              >
                <RotateCw /> Retry
              </Button>
            </div>
          ) : (
            <ProjectForm
              key={`edit:${target.projectId}:${target.instance}`}
              project={project.data}
              onCancel={onRequestClose}
              onComplete={onEditComplete}
              onDirtyChange={onDirtyChange}
              onPendingChange={onPendingChange}
            />
          )}
        </DialogContent>
      )}
    </Dialog>
  )
}
