"use client"

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import {
  ChevronDown,
  List,
  Pencil,
  Plus,
  RefreshCw,
  SquareTerminal,
  Trash2,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import type { TerminalSession } from "@/lib/contracts/terminals"
import {
  SESSION_LIST_MAX_WIDTH,
  SESSION_LIST_MIN_WIDTH,
  clampSessionListWidth,
} from "@/lib/terminals/panel-presentation"
import {
  createTerminal,
  listTerminals,
  renameTerminal,
  terminalKeys,
  terminateTerminal,
} from "@/lib/terminals/browser-client"
import { cn } from "@/lib/utils"
import { ResizeSeparator } from "./resize-separator"
import { TerminalSurface } from "./terminal-surface"
import { useTerminalPanel } from "./terminal-panel-provider"
import { WorkspaceControls, WorkspaceTabs } from "./workspace-header"

const deleteKey = ["terminals", "delete"] as const
const deleteLabel = "Delete terminal"

function canDelete(session: TerminalSession) {
  return !session.exit && session.status !== "TERMINATING"
}

function IconButton({
  label,
  children,
  ...props
}: React.ComponentProps<typeof Button> & { label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label={label} {...props}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent sideOffset={5}>{label}</TooltipContent>
    </Tooltip>
  )
}

function SessionList({
  sessions,
  selectedId,
  onSelect,
  editingId,
  name,
  setName,
  onEdit,
  onRename,
  onDelete,
  deleting,
}: {
  sessions: TerminalSession[]
  selectedId?: string
  onSelect(id: string): void
  editingId?: string
  name: string
  setName(value: string): void
  onEdit(session: TerminalSession): void
  onRename(id: string): void
  onDelete(session: TerminalSession, trigger?: HTMLButtonElement): void
  deleting: boolean
}) {
  return (
    <div
      role="tablist"
      aria-label="Terminal sessions"
      className="min-h-0 flex-1 overflow-y-auto p-1"
      onKeyDown={(event) => {
        if (
          !sessions.length ||
          !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)
        )
          return
        const buttons = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>(
            '[role="tab"]'
          )
        )
        const current = buttons.indexOf(
          document.activeElement as HTMLButtonElement
        )
        if (current < 0) return
        event.preventDefault()
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? sessions.length - 1
              : (current +
                  (event.key === "ArrowDown" ? 1 : -1) +
                  sessions.length) %
                sessions.length
        onSelect(sessions[next].id)
        buttons[next]?.focus()
      }}
    >
      {sessions.map((session) => (
        <div
          key={session.id}
          className="group mb-0.5 flex min-w-0 items-center gap-0.5"
        >
          {editingId === session.id ? (
            <form
              className="flex min-w-0 flex-1 items-center gap-1 px-1"
              onSubmit={(event) => {
                event.preventDefault()
                if (name.trim()) onRename(session.id)
              }}
            >
              <Input
                autoFocus
                aria-label="Terminal name"
                className="h-7 min-w-0"
                maxLength={80}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              <Button size="xs" type="submit">
                Save
              </Button>
            </form>
          ) : (
            <Button
              role="tab"
              aria-selected={session.id === selectedId}
              tabIndex={session.id === selectedId ? 0 : -1}
              title={`${session.name} — ${session.startingDirectory}`}
              variant={session.id === selectedId ? "secondary" : "ghost"}
              size="sm"
              className="min-w-0 flex-1 justify-start"
              onClick={() => onSelect(session.id)}
            >
              <SquareTerminal />
              <span className="truncate">{session.name}</span>
              <span
                className={cn(
                  "ml-auto size-1.5 rounded-full",
                  ["RUNNING", "DETACHED"].includes(session.status)
                    ? "bg-emerald-500"
                    : "bg-muted-foreground"
                )}
                title={session.status.toLowerCase()}
              />
            </Button>
          )}
          {editingId !== session.id && (
            <>
              <IconButton
                label={`Rename ${session.name}`}
                className="opacity-0 group-hover:opacity-100 focus:opacity-100"
                onClick={() => onEdit(session)}
              >
                <Pencil />
              </IconButton>
              <IconButton
                label={deleteLabel}
                className="text-destructive opacity-0 group-hover:opacity-100 focus:opacity-100 aria-disabled:group-hover:opacity-50 aria-disabled:focus:opacity-50"
                disabled={!deleting && !canDelete(session)}
                aria-disabled={deleting || undefined}
                onClick={(event) => onDelete(session, event.currentTarget)}
              >
                <Trash2 />
              </IconButton>
            </>
          )}
        </div>
      ))}
    </div>
  )
}

export function TerminalWorkspace({ projectId }: { projectId?: string }) {
  const panel = useTerminalPanel(),
    client = useQueryClient(),
    container = useRef<HTMLElement>(null)
  const deleteTrigger = useRef<HTMLButtonElement>(null)
  const restoreDeleteFocus = useRef<HTMLButtonElement>(null)
  const [availableWidth, setAvailableWidth] = useState(900),
    [editingId, setEditingId] = useState<string>(),
    [name, setName] = useState("")
  const query = useQuery({
    queryKey: terminalKeys.all,
    queryFn: ({ signal }) => listTerminals(signal),
    refetchInterval: 5_000,
  })
  const sessions = query.data ?? []
  const deleting = useIsMutating({ mutationKey: deleteKey }) > 0
  const selectedId =
    panel.selected && sessions.some((item) => item.id === panel.selected)
      ? panel.selected
      : sessions[0]?.id
  const active = sessions.find((item) => item.id === selectedId)
  const refresh = useCallback(() => {
    void client.invalidateQueries({ queryKey: terminalKeys.all })
  }, [client])
  const create = useMutation({
    mutationFn: (targetProjectId?: string) =>
      createTerminal(targetProjectId ? { projectId: targetProjectId } : {}),
    onSuccess: (session) => {
      panel.setSelected(session.id)
      refresh()
    },
  })
  const remove = useMutation({
    mutationKey: deleteKey,
    mutationFn: terminateTerminal,
    onMutate: () => sessions,
    onSuccess: async ({ id }, _target, previous) => {
      await client.cancelQueries({ queryKey: terminalKeys.all })
      const currentSessions =
        client.getQueryData<TerminalSession[]>(terminalKeys.all) ?? previous
      const remaining = new Set(
        currentSessions
          .filter((session) => session.id !== id)
          .map(({ id }) => id)
      )
      const index = previous.findIndex((session) => session.id === id)
      const adjacent =
        previous
          .slice(index + 1)
          .find((session) => remaining.has(session.id)) ??
        previous
          .slice(0, index)
          .findLast((session) => remaining.has(session.id))
      panel.setSelected((current) => {
        if (current && remaining.has(current)) return current
        const selected = previous.some((session) => session.id === current)
          ? current
          : previous[0]?.id
        return selected === id ? adjacent?.id : current
      })
      const trigger = deleteTrigger.current
      if (
        trigger &&
        (document.activeElement === trigger ||
          (!trigger.isConnected && document.activeElement === document.body))
      )
        restoreDeleteFocus.current = trigger
      client.setQueryData<TerminalSession[]>(terminalKeys.all, (current) =>
        current?.filter((session) => session.id !== id)
      )
      refresh()
    },
    onSettled: () => {
      deleteTrigger.current = null
    },
  })
  function deleteSession(
    session: TerminalSession,
    trigger?: HTMLButtonElement
  ) {
    if (!canDelete(session) || client.isMutating({ mutationKey: deleteKey }))
      return
    deleteTrigger.current =
      trigger && document.activeElement === trigger ? trigger : null
    remove.mutate(session.id)
  }
  const rename = useMutation({
    mutationFn: ({ id, value }: { id: string; value: string }) =>
      renameTerminal(id, value),
    onSuccess: () => {
      setEditingId(undefined)
      refresh()
    },
  })

  useLayoutEffect(() => {
    const trigger = restoreDeleteFocus.current
    if (deleting || !trigger || trigger.isConnected) return
    restoreDeleteFocus.current = null
    if (document.activeElement !== document.body) return
    const next = container.current?.querySelector<HTMLButtonElement>(
      '[data-terminal-session-list] [role="tab"][aria-selected="true"]'
    )
    if (next?.getClientRects().length) next.focus()
    else
      container.current
        ?.querySelector<HTMLButtonElement>('button[aria-label="New terminal"]')
        ?.focus()
  }, [deleting, query.data, selectedId])

  useEffect(() => {
    if (!container.current) return
    const update = () =>
        setAvailableWidth(container.current?.clientWidth ?? 900),
      observer = new ResizeObserver(update)
    observer.observe(container.current)
    update()
    return () => observer.disconnect()
  }, [])
  const listWidth = clampSessionListWidth(panel.listWidth, availableWidth)
  useEffect(() => {
    if (listWidth !== panel.listWidth) panel.setListWidth(listWidth)
  }, [listWidth, panel])
  const error = create.error ?? remove.error ?? rename.error

  return (
    <>
      <section
        ref={container}
        data-terminal-workspace
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        <div className="flex h-9 shrink-0 items-center gap-1 border-b px-2">
          <WorkspaceTabs />
          <div className="ml-auto flex items-center gap-0.5">
            <Button
              size="sm"
              onClick={() => create.mutate(projectId)}
              disabled={create.isPending}
              aria-label="New terminal"
            >
              <Plus />
              <span className="hidden sm:inline">New Terminal</span>
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="outline"
                  aria-label="Terminal creation options"
                  disabled={create.isPending}
                >
                  <ChevronDown />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                {projectId && (
                  <DropdownMenuItem onSelect={() => create.mutate(projectId)}>
                    <SquareTerminal />
                    New at project root
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={() => create.mutate(undefined)}>
                  <SquareTerminal />
                  New global PowerShell
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="sm:hidden"
                  aria-label="Select terminal"
                >
                  <List />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                {sessions.map((session) => (
                  <div
                    key={session.id}
                    role="group"
                    aria-label={session.name}
                    className="flex items-center gap-0.5"
                  >
                    <DropdownMenuItem
                      className="min-w-0 flex-1"
                      onSelect={() => panel.setSelected(session.id)}
                    >
                      <SquareTerminal />
                      <span className="truncate">{session.name}</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      asChild
                      disabled={deleting || !canDelete(session)}
                      onSelect={() => deleteSession(session)}
                    >
                      <IconButton
                        label={deleteLabel}
                        className="justify-center p-0 text-destructive"
                      >
                        <Trash2 />
                      </IconButton>
                    </DropdownMenuItem>
                  </div>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <IconButton label="Refresh terminals" onClick={refresh}>
              <RefreshCw />
            </IconButton>
            <IconButton
              label={
                panel.listVisible ? "Hide terminal list" : "Show terminal list"
              }
              className="hidden sm:inline-flex"
              aria-pressed={panel.listVisible}
              onClick={() => panel.setListVisible(!panel.listVisible)}
            >
              <List />
            </IconButton>
            <WorkspaceControls />
          </div>
        </div>
        <div className="flex min-h-0 min-w-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 p-2">
            {active ? (
              active.exit ? (
                <div
                  role="status"
                  className="grid flex-1 place-items-center text-sm text-muted-foreground"
                >
                  {active.exit.cleanupVerified
                    ? `PowerShell exited with code ${active.exit.code}.`
                    : "The terminal helper closed without confirming cleanup."}
                </div>
              ) : (
                <TerminalSurface
                  key={active.id}
                  session={active}
                  onExit={refresh}
                />
              )
            ) : (
              <div className="grid flex-1 place-items-center border border-dashed p-5 text-center">
                <div>
                  <SquareTerminal className="mx-auto mb-2 size-7 text-muted-foreground" />
                  <p className="text-sm font-medium">
                    {query.isError
                      ? "Terminal daemon unavailable"
                      : query.isPending
                        ? "Loading terminal sessions…"
                        : "No terminal sessions"}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Create a Windows PowerShell terminal to get started.
                  </p>
                </div>
              </div>
            )}
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error.message}
              </p>
            )}
          </div>
          {panel.listVisible && (
            <div className="hidden min-h-0 shrink-0 sm:flex">
              <ResizeSeparator
                orientation="vertical"
                label="Resize terminal session list"
                value={listWidth}
                minimum={SESSION_LIST_MIN_WIDTH}
                maximum={Math.max(
                  SESSION_LIST_MIN_WIDTH,
                  Math.min(SESSION_LIST_MAX_WIDTH, availableWidth - 240)
                )}
                onChange={(value) =>
                  panel.setListWidth(
                    clampSessionListWidth(value, availableWidth)
                  )
                }
              />
              <aside
                data-terminal-session-list
                className="flex min-h-0 flex-col border-l bg-muted/20"
                style={{ width: listWidth }}
              >
                <div className="shrink-0 px-2 py-1.5 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                  Sessions
                </div>
                <SessionList
                  sessions={sessions}
                  selectedId={selectedId}
                  onSelect={panel.setSelected}
                  editingId={editingId}
                  name={name}
                  setName={setName}
                  onEdit={(session) => {
                    setEditingId(session.id)
                    setName(session.name)
                  }}
                  onRename={(id) => rename.mutate({ id, value: name.trim() })}
                  onDelete={deleteSession}
                  deleting={deleting}
                />
              </aside>
            </div>
          )}
        </div>
      </section>
    </>
  )
}
