"use client"

import { FolderSearch } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { folderPickerRequestSchema } from "@/lib/contracts/folder-picker"
import { usePreferences } from "@/lib/preferences"
import { ProjectApiError, selectNativeFolder } from "@/lib/projects/browser-client"
import { DirectorySelector } from "./directory-selector"

const messages = {
  unavailable: "The Windows folder picker is unavailable. Check that the daemon is running on an interactive Windows desktop.",
  busy: "A Windows folder dialog is already open. Close it before trying again.",
  invalid_hint: "The starting folder is unavailable or outside the project. Check the path or use Explorer.",
  invalid_selection: "The selected folder is inaccessible or outside the allowed project directory.",
  failed: "The Windows folder picker failed. Try again or use Explorer.",
  expired: "The Windows folder picker timed out. Try again or use Explorer.",
}

export function FolderBrowse({ value, projectRoot, projectId, onSelect, disabled }: {
  value: string
  projectRoot?: string
  projectId?: string
  onSelect: (path: string) => void
  disabled?: boolean
}) {
  const { preferences, ready } = usePreferences()
  const [explorer, setExplorer] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const browse = useRef<HTMLButtonElement>(null)
  const operation = useRef<AbortController | null>(null)
  const latestSelect = useRef(onSelect)
  const latestValue = useRef(value)
  useEffect(() => {
    latestSelect.current = onSelect
    latestValue.current = value
  }, [onSelect, value])
  useEffect(() => () => operation.current?.abort(), [])

  const restoreFocus = () => {
    requestAnimationFrame(() => browse.current?.focus())
  }
  function cancel() {
    operation.current?.abort()
    operation.current = null
    setPending(false)
    restoreFocus()
  }
  async function open() {
    if (operation.current) return
    setError("")
    if (preferences.filePickerMode === "custom") {
      setExplorer(true)
      return
    }
    const controller = new AbortController()
    operation.current = controller
    setPending(true)
    const initial = value.trim() || projectRoot
    const hint = folderPickerRequestSchema.safeParse({ initialDirectory: initial })
    try {
      const result = await selectNativeFolder({ initialDirectory: hint.data?.initialDirectory, projectId }, controller.signal)
      if (controller.signal.aborted) return
      if (result.status === "selected") {
        if (latestValue.current === value) latestSelect.current(result.path)
      }
      else if (result.status !== "cancelled") setError(messages[result.status])
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof ProjectApiError ? cause.message : "The daemon connection was interrupted.")
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setPending(false)
        restoreFocus()
      }
    }
  }
  return (
    <>
      <Button ref={browse} type="button" variant="outline" disabled={disabled || !ready} aria-disabled={pending || undefined} onClick={() => void open()}>
        <FolderSearch />Browse
      </Button>
      {pending && <div className="col-span-2 flex flex-wrap items-center gap-2">
        <p className="text-xs text-muted-foreground" role="status">Waiting for Windows. Check behind the browser or in the taskbar.</p>
        <Button type="button" variant="outline" size="sm" onClick={cancel}>Cancel selection</Button>
      </div>}
      {error && <div className="col-span-2 flex flex-wrap items-center gap-2">
        <p role="alert" className="text-xs text-destructive">{error}</p>
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => { setError(""); setExplorer(true) }}>Use Local Station Explorer</Button>
      </div>}
      {explorer && <DirectorySelector open initialPath={value || projectRoot || ""} onOpenChange={setExplorer} onSelect={onSelect} restoreFocus={restoreFocus} />}
    </>
  )
}
