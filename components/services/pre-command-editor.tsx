"use client"

import { useId, useRef, useState } from "react"
import { GripVertical, Plus, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { MAX_PRE_COMMANDS } from "@/lib/contracts/services"
import type { DirectoryDiscoveryResult } from "@/lib/contracts/discovery"
import type { CommandChoice } from "@/lib/services/recommendations"
import {
  CommandSelector,
  emptyCommand,
  type CommandDraft,
} from "./command-selector"

export type PreCommandRow = CommandDraft & { key: string; id?: string }

export function PreCommandEditor({
  rows,
  discovery,
  commands,
  errors,
  onChange,
}: {
  rows: PreCommandRow[]
  discovery?: DirectoryDiscoveryResult
  commands: CommandChoice[]
  errors: Record<string, string>
  onChange: (rows: PreCommandRow[]) => void
}) {
  const editor = useRef<HTMLDivElement>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const handles = useRef(new Map<string, HTMLButtonElement>())
  const drag = useRef<{ key: string; y: number; target?: string } | null>(null)
  const [over, setOver] = useState<string>()
  const [announcement, setAnnouncement] = useState("")
  const instructions = useId()

  function move(from: number, to: number) {
    if (from === to || to < 0 || to >= rows.length) return
    const next = [...rows]
    const [row] = next.splice(from, 1)
    next.splice(to, 0, row)
    onChange(next)
    setAnnouncement(`Moved pre-command ${from + 1} to position ${to + 1}.`)
    requestAnimationFrame(() => handles.current.get(row.key)?.focus())
  }

  function remove(index: number) {
    const next = rows.filter((_, position) => position !== index)
    onChange(next)
    requestAnimationFrame(() => {
      const key = (next[index] ?? next[index - 1])?.key
      if (key) handles.current.get(key)?.focus()
      else addButton.current?.focus()
    })
  }

  return (
    <section
      aria-labelledby="pre-commands-heading"
      className="grid min-w-0 gap-2"
    >
      <div>
        <h3 id="pre-commands-heading" className="text-sm font-medium">
          Pre-commands
        </h3>
        <p className="text-xs text-muted-foreground">
          Optional commands executed in order before starting the service.
        </p>
      </div>
      <span className="sr-only" id={instructions}>
        Drag to reorder, or press Up Arrow to move up and Down Arrow to move
        down.
      </span>
      <div
        ref={editor}
        data-pre-command-editor
        className="grid min-w-0 gap-3 rounded-lg border p-2 sm:p-3"
      >
        {rows.length > 0 && (
          <div
            aria-hidden
            className="hidden grid-cols-[2rem_minmax(0,1fr)_2rem] gap-1 sm:grid"
          >
            <div className="col-start-2 grid grid-cols-2 gap-2 text-xs font-medium text-muted-foreground">
              <span>Executable</span>
              <span>Command</span>
            </div>
          </div>
        )}
        {rows.map((row, index) => (
          <div
            key={row.key}
            data-pre-command-row={row.key}
            data-drag-over={over === row.key}
            className="grid min-w-0 grid-cols-[2rem_minmax(0,1fr)_2rem] items-start gap-1 data-[drag-over=true]:outline-1 data-[drag-over=true]:outline-ring"
            role="group"
            aria-label={`Pre-command ${index + 1}`}
          >
            <Button
              ref={(element) => {
                if (element) handles.current.set(row.key, element)
                else handles.current.delete(row.key)
              }}
              type="button"
              variant="ghost"
              size="icon-sm"
              className="cursor-grab touch-none active:cursor-grabbing"
              aria-label={`Reorder pre-command ${index + 1}`}
              aria-describedby={instructions}
              aria-keyshortcuts="ArrowUp ArrowDown"
              onKeyDown={(event) => {
                if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return
                event.preventDefault()
                move(index, index + (event.key === "ArrowUp" ? -1 : 1))
              }}
              onPointerDown={(event) => {
                if (event.button !== 0 || !event.isPrimary) return
                drag.current = { key: row.key, y: event.clientY }
                event.currentTarget.setPointerCapture(event.pointerId)
              }}
              onPointerMove={(event) => {
                const current = drag.current
                if (
                  current?.key !== row.key ||
                  Math.abs(event.clientY - current.y) < 4
                )
                  return
                const destination = document
                  .elementFromPoint(event.clientX, event.clientY)
                  ?.closest<HTMLElement>("[data-pre-command-row]")
                current.target =
                  destination && editor.current?.contains(destination)
                    ? destination.dataset.preCommandRow
                    : undefined
                setOver(current.target === row.key ? undefined : current.target)
              }}
              onPointerUp={() => {
                const to = rows.findIndex(
                  ({ key }) => key === drag.current?.target
                )
                drag.current = null
                setOver(undefined)
                move(index, to)
              }}
              onLostPointerCapture={() => {
                drag.current = null
                setOver(undefined)
              }}
            >
              <GripVertical />
            </Button>
            <CommandSelector
              id={row.key}
              name={`Pre-command ${index + 1}`}
              value={row}
              discovery={discovery}
              commands={commands}
              error={errors[row.key]}
              onChange={(value) =>
                onChange(
                  rows.map((item) =>
                    item.key === row.key ? { ...item, ...value } : item
                  )
                )
              }
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={`Remove pre-command ${index + 1}`}
              onClick={() => remove(index)}
            >
              <Trash2 />
            </Button>
          </div>
        ))}
        <Button
          ref={addButton}
          type="button"
          variant="ghost"
          size="sm"
          className="justify-self-center border-0"
          disabled={rows.length >= MAX_PRE_COMMANDS}
          onClick={() => {
            const key = "pre-" + crypto.randomUUID()
            onChange([...rows, { ...emptyCommand, key }])
            requestAnimationFrame(() =>
              document.getElementById(key + "-executable-choice")?.focus()
            )
          }}
        >
          <Plus />
          Add pre-command
        </Button>
      </div>
      {errors.collection && (
        <p className="text-xs text-destructive">{errors.collection}</p>
      )}
      <span role="status" className="sr-only">
        {announcement}
      </span>
    </section>
  )
}
