"use client"

import { useCallback, useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Pencil, Plus, RefreshCw, Square, SquareTerminal } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  createTerminal,
  listTerminals,
  renameTerminal,
  terminalKeys,
  terminateTerminal,
} from "@/lib/terminals/browser-client"
import { TerminalSurface } from "./terminal-surface"

export function TerminalWorkspace({
  projectId,
  compact = false,
}: {
  projectId?: string
  compact?: boolean
}) {
  const client = useQueryClient(),
    query = useQuery({
      queryKey: terminalKeys.all,
      queryFn: ({ signal }) => listTerminals(signal),
      refetchInterval: 5_000,
    })
  const sessions = useMemo(
    () =>
      (query.data ?? []).filter(
        (item) => !projectId || item.projectId === projectId
      ),
    [query.data, projectId]
  )
  const storageKey = `devstation-terminal:${projectId ?? "global"}`
  const [selected, setSelected] = useState<string | undefined>(() => {
      try {
        return typeof window === "undefined"
          ? undefined
          : (sessionStorage.getItem(storageKey) ?? undefined)
      } catch {
        return undefined
      }
    }),
    [editing, setEditing] = useState(false),
    [name, setName] = useState("")
  function select(id: string) {
    setSelected(id)
    setEditing(false)
    try {
      sessionStorage.setItem(storageKey, id)
    } catch {
      /* Selection still works in memory. */
    }
  }
  const selectedId =
    selected && sessions.some((item) => item.id === selected)
      ? selected
      : sessions[0]?.id
  const refresh = useCallback(() => {
    void client.invalidateQueries({ queryKey: terminalKeys.all })
  }, [client])
  const create = useMutation({
    mutationFn: () => createTerminal({ projectId }),
    onSuccess: (session) => {
      select(session.id)
      refresh()
    },
  })
  const remove = useMutation({
    mutationFn: terminateTerminal,
    onSuccess: refresh,
  })
  const rename = useMutation({
    mutationFn: ({ id, value }: { id: string; value: string }) =>
      renameTerminal(id, value),
    onSuccess: () => {
      setEditing(false)
      refresh()
    },
  })
  const active = sessions.find((item) => item.id === selectedId)
  return (
    <section
      className={`flex min-h-0 min-w-0 flex-col gap-3 ${compact ? "h-full" : "h-[calc(100vh-12rem)] min-h-[32rem]"}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <div
          role="tablist"
          aria-label="Terminal sessions"
          className="flex min-w-0 flex-1 gap-1 overflow-x-auto"
          onKeyDown={(event) => {
            if (
              !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) ||
              !sessions.length
            )
              return
            const buttons = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>(
                '[role="tab"]'
              )
            )
            const current = buttons.indexOf(event.target as HTMLButtonElement)
            if (current < 0) return
            event.preventDefault()
            const next =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? sessions.length - 1
                  : (current +
                      (event.key === "ArrowRight" ? 1 : -1) +
                      sessions.length) %
                    sessions.length
            select(sessions[next].id)
            buttons[next]?.focus()
          }}
        >
          {sessions.map((session) => (
            <Button
              key={session.id}
              role="tab"
              aria-selected={session.id === selectedId}
              tabIndex={session.id === selectedId ? 0 : -1}
              variant={session.id === selectedId ? "secondary" : "ghost"}
              size="sm"
              onClick={() => select(session.id)}
            >
              <SquareTerminal />
              {session.name}
              <span
                className={`size-1.5 rounded-full ${["RUNNING", "DETACHED"].includes(session.status) ? "bg-emerald-500" : "bg-muted-foreground"}`}
              />
            </Button>
          ))}
        </div>
        <Button
          size="sm"
          onClick={() => create.mutate()}
          disabled={create.isPending}
        >
          <Plus />
          New Terminal
        </Button>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Refresh terminals"
          onClick={refresh}
        >
          <RefreshCw />
        </Button>
      </div>
      {active ? (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {editing ? (
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (name.trim())
                    rename.mutate({ id: active.id, value: name.trim() })
                }}
              >
                <Input
                  aria-label="Terminal name"
                  autoFocus
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  className="h-8 w-40"
                  maxLength={80}
                />
                <Button size="sm" type="submit">
                  Save
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  type="button"
                  onClick={() => setEditing(false)}
                >
                  Cancel
                </Button>
              </form>
            ) : (
              <>
                <span>
                  Windows PowerShell · {active.projectId ? "Project" : "Global"}{" "}
                  · {active.status.toLowerCase()}
                </span>
                <span
                  title={active.startingDirectory}
                  className="min-w-0 truncate font-mono"
                >
                  {active.startingDirectory}
                </span>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Rename terminal"
                  onClick={() => {
                    setName(active.name)
                    setEditing(true)
                  }}
                >
                  <Pencil />
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  className="ml-auto"
                  onClick={() => remove.mutate(active.id)}
                  disabled={
                    remove.isPending ||
                    !!active.exit ||
                    active.status === "TERMINATING"
                  }
                >
                  <Square />
                  Terminate
                </Button>
              </>
            )}
          </div>
          {active.exit ? (
            <p role="status" className="rounded-lg border p-4">
              {active.exit.cleanupVerified
                ? `PowerShell exited with code ${active.exit.code}.`
                : "The terminal helper closed without confirming cleanup."}
            </p>
          ) : (
            <TerminalSurface
              key={active.id}
              session={active}
              onExit={refresh}
            />
          )}
        </>
      ) : (
        <div className="grid flex-1 place-items-center rounded-xl border border-dashed p-5 text-center">
          <div>
            <SquareTerminal className="mx-auto mb-3 size-8 text-muted-foreground" />
            <p className="font-medium">
              {query.isError
                ? "Terminal daemon unavailable"
                : query.isPending
                  ? "Loading terminal sessions…"
                  : "No terminal sessions"}
            </p>
            {query.isSuccess && (
              <p className="mt-1 text-sm text-muted-foreground">
                Create a Windows PowerShell terminal to get started.
              </p>
            )}
          </div>
        </div>
      )}
      {(create.error || remove.error || rename.error) && (
        <p role="alert" className="text-sm text-destructive">
          {(create.error ?? remove.error ?? rename.error)?.message}
        </p>
      )}
    </section>
  )
}
