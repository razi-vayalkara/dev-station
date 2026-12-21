"use client"

import { useQuery } from "@tanstack/react-query"
import { Code, FolderOpen } from "lucide-react"
import Image from "next/image"
import { useState } from "react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { editorNames, type EditorId } from "@/lib/contracts/project-actions"
import { setPreference, usePreferences } from "@/lib/preferences"
import { fetchProjectEditors, openProjectRoot, ProjectApiError } from "@/lib/projects/browser-client"

function errorMessage(error: unknown) {
  return error instanceof ProjectApiError ? error.message : "Local Station could not reach the local daemon."
}

export function ProjectQuickActions({ projectId }: { projectId: string }) {
  const { preferences } = usePreferences()
  const [open, setOpen] = useState(false)
  const [choice, setChoice] = useState<EditorId | null>(null)
  const [launchingEditor, setLaunchingEditor] = useState(false)
  const [openingExplorer, setOpeningExplorer] = useState(false)
  const [editorError, setEditorError] = useState("")
  const [explorerError, setExplorerError] = useState("")
  const query = useQuery({
    queryKey: ["project-editors"],
    queryFn: ({ signal }) => fetchProjectEditors(signal),
    enabled: open,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const editors = query.data?.editors ?? []
  const selected = editors.find(({ id }) => id === (choice ?? preferences.preferredEditor))?.id
    ?? editors[0]?.id

  function changeOpen(next: boolean) {
    if (launchingEditor) return
    setChoice(null)
    setEditorError("")
    setOpen(next)
  }

  async function launchEditor(editor: EditorId) {
    setEditorError("")
    setLaunchingEditor(true)
    try {
      await openProjectRoot(projectId, { action: "editor", editor })
      setPreference("preferredEditor", editor)
      setOpen(false)
    } catch (error) {
      setEditorError(errorMessage(error))
      if (error instanceof ProjectApiError && error.code === "EDITOR_NOT_FOUND") {
        void query.refetch()
      }
    } finally {
      setLaunchingEditor(false)
    }
  }

  async function showInExplorer() {
    setExplorerError("")
    setOpeningExplorer(true)
    try {
      await openProjectRoot(projectId, { action: "explorer" })
    } catch (error) {
      setExplorerError(errorMessage(error))
    } finally {
      setOpeningExplorer(false)
    }
  }

  return (
    <>
      <Dialog open={open} onOpenChange={changeOpen}>
        <DialogTrigger asChild>
          <Button type="button" variant="outline">
            <Code /> Open in IDE
          </Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Open in IDE</DialogTitle>
            <DialogDescription>
              Choose an editor to open the registered project folder.
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid min-w-0 gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              if (selected && !launchingEditor && !query.isFetching && !query.isError) {
                void launchEditor(selected)
              }
            }}
          >
            {query.isPending && <p role="status" className="text-sm text-muted-foreground">Looking for installed editors…</p>}
            {query.isError && <p role="alert" className="text-sm text-destructive">{errorMessage(query.error)}</p>}
            {query.isSuccess && !editors.length && (
              <p className="text-sm text-muted-foreground">
                No supported editors were found. Install an editor or put its full .exe path in <code>%LOCALAPPDATA%\DevStation\custom-editor.txt</code>, then refresh.
              </p>
            )}
            {query.data?.customEditorUnavailable && (
              <p role="status" className="text-sm text-destructive">The configured custom editor is unavailable. Check its local .exe path and refresh.</p>
            )}
            {!query.isError && editors.length > 0 && (
              <fieldset className="grid max-h-72 gap-2 overflow-y-auto p-1" disabled={launchingEditor}>
                <legend className="sr-only">Installed editors</legend>
                {editors.map(({ id, icon }) => (
                  <label key={id} className="flex min-w-0 cursor-pointer items-center gap-3 rounded-md border px-3 py-2 text-sm has-checked:border-primary has-checked:bg-accent">
                    <input
                      type="radio"
                      name="editor"
                      className="size-4 shrink-0 accent-primary"
                      checked={selected === id}
                      onChange={() => setChoice(id)}
                    />
                    {icon ? (
                      <Image src={`data:image/png;base64,${icon}`} alt="" width={24} height={24} unoptimized className="shrink-0" />
                    ) : (
                      <Code aria-hidden="true" className="size-6 shrink-0 text-muted-foreground" />
                    )}
                    <span>{editorNames[id]}</span>
                  </label>
                ))}
              </fieldset>
            )}
            {editorError && <p role="alert" className="text-sm text-destructive">{editorError}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={query.isFetching || launchingEditor} onClick={() => void query.refetch()}>
                Refresh editors
              </Button>
              <Button type="submit" disabled={!selected || query.isError || query.isFetching || launchingEditor}>
                {launchingEditor ? "Opening…" : "Open project"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <Button type="button" variant="outline" disabled={openingExplorer} onClick={() => void showInExplorer()}>
        <FolderOpen /> {openingExplorer ? "Opening Explorer…" : "Show in File Explorer"}
      </Button>
      {explorerError && <p role="alert" className="basis-full text-sm text-destructive">{explorerError}</p>}
    </>
  )
}
