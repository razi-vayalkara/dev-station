"use client"

import { useEffect, useRef, useState } from "react"
import { AlertCircle, ClipboardPaste, Copy, Eraser } from "lucide-react"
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
import type { TerminalSession } from "@/lib/contracts/terminals"
import { attachmentTicket } from "@/lib/terminals/browser-client"
import { usePreferences } from "@/lib/preferences"

const restoringMessage = "Terminal display is restoring. Wait before typing."

function base64(bytes: Uint8Array) {
  let text = ""
  for (let index = 0; index < bytes.length; index += 0x8000)
    text += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  return btoa(text)
}
function decode(value: string) {
  const text = atob(value),
    bytes = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index++)
    bytes[index] = text.charCodeAt(index)
  return bytes
}

export function TerminalSurface({
  session,
  onExit,
}: {
  session: TerminalSession
  onExit(): void
}) {
  const container = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string>()
  const [pendingPaste, setPendingPaste] = useState<{ confirm(): void }>()
  const {
    preferences: {
      terminalCursorBlink,
      terminalCursorStyle,
      terminalScrollback,
      terminalFontSize,
    },
  } = usePreferences()
  const actions = useRef<{
    copy(): void
    paste(): void
    clear(): void
    focus(): void
  }>(undefined)
  const live = ["RUNNING", "DETACHED"].includes(session.status)
  const id = session.id
  useEffect(() => {
    if (!container.current || !live) return
    let disposed = false,
      socket: WebSocket | undefined,
      retry: ReturnType<typeof setTimeout> | undefined
    let resizeTimer: ReturnType<typeof setTimeout> | undefined
    let retries = 0
    let replayThrough = 0
    const cancellation = new AbortController()
    const disposables: Array<{ dispose(): void }> = []
    const observer = new ResizeObserver(() => {
      clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        if (container.current?.clientWidth && container.current?.clientHeight)
          fit?.fit()
      }, 75)
    })
    let fit: import("@xterm/addon-fit").FitAddon | undefined,
      terminal: import("@xterm/xterm").Terminal | undefined,
      attachmentId: string | undefined
    void Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]).then(
      ([xterm, addon]) => {
        if (disposed || !container.current) return
        terminal = new xterm.Terminal({
          disableStdin: true,
          cursorBlink: terminalCursorBlink,
          cursorStyle: terminalCursorStyle,
          convertEol: false,
          scrollback: terminalScrollback,
          fontFamily:
            getComputedStyle(container.current)
              .getPropertyValue("--font-mono")
              .trim() || "Consolas, monospace",
          fontSize: terminalFontSize,
          theme: {
            background: "#0b0d10",
            foreground: "#e5e7eb",
            cursor: "#f9fafb",
            selectionBackground: "#475569",
          },
          allowProposedApi: false,
          linkHandler: { activate() {} },
        })
        fit = new addon.FitAddon()
        terminal.loadAddon(fit)
        terminal.open(container.current)
        fit.fit()
        observer.observe(container.current)
        const surface = container.current
        const allowImmediatePaste = (text: string) => {
          if (
            !attachmentId ||
            terminal?.options.disableStdin ||
            text.length > 65_536 ||
            new TextEncoder().encode(text).length > 65_536
          )
            return false
          if (!/[\r\n]/.test(text)) return true

          // Keep the original clipboard text tied to this attachment.
          const target = attachmentId
          setPendingPaste({
            confirm() {
              if (!disposed && attachmentId === target) terminal?.paste(text)
            },
          })
          return false
        }
        const onPaste = (event: ClipboardEvent) => {
          if (
            !allowImmediatePaste(event.clipboardData?.getData("text") ?? "")
          ) {
            event.preventDefault()
            event.stopImmediatePropagation()
          }
        }
        surface.addEventListener("paste", onPaste, true)
        disposables.push({
          dispose: () => surface.removeEventListener("paste", onPaste, true),
        })
        actions.current = {
          focus() {
            terminal?.focus()
          },
          copy() {
            const selected = terminal?.getSelection()
            if (selected)
              void navigator.clipboard
                .writeText(selected)
                .catch(() => setError("Clipboard access was denied."))
          },
          paste() {
            void navigator.clipboard
              .readText()
              .then((value) => {
                if (!disposed && terminal && allowImmediatePaste(value)) {
                  terminal.paste(value)
                  terminal.focus()
                }
              })
              .catch(() => setError("Clipboard access was denied."))
          },
          clear() {
            terminal?.clear()
            terminal?.focus()
          },
        }
        disposables.push(terminal.parser.registerOscHandler(52, () => true))
        terminal.attachCustomKeyEventHandler((event) => {
          if (
            event.type === "keydown" &&
            event.ctrlKey &&
            (event.shiftKey || terminal?.hasSelection()) &&
            event.key.toLowerCase() === "c"
          ) {
            actions.current?.copy()
            event.preventDefault()
            return false
          }
          return !(event.ctrlKey && event.key.toLowerCase() === "v")
        })
        const resize = () => {
          if (container.current && terminal) {
            container.current.dataset.terminalColumns = String(terminal.cols)
            container.current.dataset.terminalRows = String(terminal.rows)
          }
          if (
            socket?.readyState === WebSocket.OPEN &&
            attachmentId &&
            terminal
          ) {
            socket.send(
              JSON.stringify({
                v: 1,
                type: "resize",
                attachmentId,
                columns: Math.max(2, Math.min(500, terminal.cols)),
                rows: Math.max(1, Math.min(200, terminal.rows)),
              })
            )
          }
        }
        disposables.push(terminal.onResize(resize))
        resize()
        disposables.push(
          terminal.onData((data) => {
            if (socket?.readyState !== WebSocket.OPEN || !attachmentId) return
            if (socket.bufferedAmount > 128 * 1024) {
              setError("Terminal input queue is full. Input was not sent.")
              return
            }
            const bytes = new TextEncoder().encode(data)
            if (bytes.length > 65_536) {
              setError("Paste exceeds the terminal input limit.")
              return
            }
            socket.send(
              JSON.stringify({
                v: 1,
                type: "input",
                attachmentId,
                data: base64(bytes),
              })
            )
          })
        )
        const retryConnection = () => {
          if (disposed) return
          if (retries >= 6) {
            setError(
              "Terminal connection unavailable. Switch tabs or reopen to retry."
            )
            return
          }
          setError("Terminal connection interrupted. Reconnecting…")
          retry = setTimeout(connect, Math.min(8_000, 500 * 2 ** retries++))
        }
        const connect = async () => {
          try {
            const issued = await attachmentTicket(id, cancellation.signal)
            if (disposed) return
            const connection = new WebSocket(
              `ws://${location.host}/api/terminals/connect`,
              ["devstation-terminal-v1", issued.ticket]
            )
            socket = connection
            connection.addEventListener("message", (event) => {
              if (disposed || socket !== connection) return
              if (typeof event.data !== "string") return
              let message: {
                type?: string
                attachmentId?: string
                data?: string
                sequence?: number
                restoration?: { gap?: boolean; latestSequence?: number }
              }
              try {
                message = JSON.parse(event.data)
              } catch {
                return
              }
              if (message.type === "attached" && message.attachmentId) {
                attachmentId = message.attachmentId
                replayThrough = message.restoration?.gap
                  ? 0
                  : (message.restoration?.latestSequence ?? 0)
                if (!terminal) return
                // Historical output can contain queries that make xterm emit replies.
                terminal.options.disableStdin = replayThrough > 0
                setError(replayThrough > 0 ? restoringMessage : undefined)
                terminal.reset()
                terminal.clear()
                resize()
                if (message.restoration?.gap)
                  terminal?.writeln(
                    "\r\n[Earlier display data was evicted. Try Ctrl+L at the prompt or redraw the running application.]"
                  )
              } else if (
                message.type === "output" &&
                message.data &&
                message.attachmentId === attachmentId
              ) {
                terminal?.write(decode(message.data), () => {
                  if (
                    disposed ||
                    socket !== connection ||
                    connection.readyState !== WebSocket.OPEN
                  )
                    return
                  connection.send(
                    JSON.stringify({
                      v: 1,
                      type: "ack",
                      attachmentId: message.attachmentId,
                      sequence: message.sequence,
                    })
                  )
                  if (
                    replayThrough > 0 &&
                    message.sequence === replayThrough &&
                    terminal
                  ) {
                    replayThrough = 0
                    terminal.options.disableStdin = false
                    setError((current) =>
                      current === restoringMessage ? undefined : current
                    )
                  }
                })
              } else if (message.type === "exit") {
                terminal?.writeln("\r\n\x1b[90m[Terminal exited]\x1b[0m")
                onExit()
              }
            })
            connection.addEventListener("close", (event) => {
              attachmentId = undefined
              if (terminal) terminal.options.disableStdin = true
              setPendingPaste(undefined)
              if (disposed || event.code === 1000) return
              if (event.reason === "TERMINAL_ALREADY_ATTACHED")
                setError(
                  "Another viewer controls this terminal. Close it and reopen this session."
                )
              else retryConnection()
            })
          } catch {
            retryConnection()
          }
        }
        void connect()
      }
    )
    return () => {
      disposed = true
      setPendingPaste(undefined)
      actions.current = undefined
      cancellation.abort()
      clearTimeout(retry)
      clearTimeout(resizeTimer)
      observer.disconnect()
      socket?.close(1000)
      for (const item of disposables) item.dispose()
      terminal?.dispose()
    }
  }, [
    id,
    live,
    onExit,
    terminalCursorBlink,
    terminalCursorStyle,
    terminalScrollback,
    terminalFontSize,
  ])
  return (
    <>
      <AlertDialog
        open={!!pendingPaste}
        onOpenChange={(open) => {
          if (!open) setPendingPaste(undefined)
        }}
      >
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            actions.current?.focus()
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              Paste multiple lines into PowerShell?
            </AlertDialogTitle>
            <AlertDialogDescription>
              PowerShell may run commands immediately. Only paste text you
              trust.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="outline">Cancel</Button>
            </AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button onClick={() => pendingPaste?.confirm()}>Paste</Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <div className="flex flex-wrap gap-1">
        <Button
          size="sm"
          variant="ghost"
          onClick={() => actions.current?.copy()}
        >
          <Copy />
          Copy
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => actions.current?.paste()}
        >
          <ClipboardPaste />
          Paste
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => actions.current?.clear()}
        >
          <Eraser />
          Clear scrollback
        </Button>
      </div>
      <div className="relative min-h-0 flex-1 overflow-hidden rounded-lg border bg-[#0b0d10] p-2">
        <div
          ref={container}
          className="h-full min-h-24"
          aria-label={`${session.name} terminal`}
        />
        {error && (
          <div
            role="status"
            className="absolute inset-x-3 top-3 flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-950/90 px-3 py-2 text-xs text-amber-100"
          >
            <AlertCircle className="size-4" />
            {error}
          </div>
        )}
      </div>
    </>
  )
}
