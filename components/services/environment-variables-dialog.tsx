"use client"

import { useEffect, useRef, useState } from "react"
import {
  Eye,
  EyeOff,
  FileUp,
  Lock,
  LockOpen,
  Plus,
  Clipboard,
  Trash2,
} from "lucide-react"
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
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  environmentProfileSaveSchema,
  type ServiceEnvironment,
} from "@/lib/contracts/service-environments"
import {
  fetchEnvironment,
  lockEnvironmentRow,
  revealEnvironmentValue,
  saveEnvironment,
} from "@/lib/services/environment-browser-client"
import { parseEnvironmentImport } from "@/lib/services/parse-environment-import"

type Row = {
  clientId: string
  id?: string
  key: string
  value: string
  changedValue: boolean
  locked: boolean
  sensitive: boolean
  visible: boolean
}
type Draft = { revision: number; rows: Row[]; dirty: boolean }
const profiles: ServiceEnvironment[] = ["DEVELOPMENT", "TESTING"]
const maxImportSize = 1024 * 1024
const empty = (): Draft => ({ revision: 0, rows: [], dirty: false })
const cellInputClass =
  "block h-9 w-full min-w-0 bg-transparent px-2 font-mono text-xs outline-none placeholder:text-muted-foreground focus-visible:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring aria-invalid:text-destructive disabled:text-muted-foreground"
function fromResponse(
  response: Awaited<ReturnType<typeof fetchEnvironment>>
): Draft {
  return {
    revision: response.revision,
    dirty: false,
    rows: response.rows.map((row) => ({
      clientId: row.id,
      id: row.id,
      key: row.key,
      value: row.value ?? "",
      changedValue: false,
      locked: row.locked,
      sensitive: row.sensitive,
      visible: !row.sensitive,
    })),
  }
}

export function EnvironmentVariablesDialog({
  open,
  onOpenChange,
  projectId,
  serviceId,
  serviceName,
  restoreFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string
  serviceId: string
  serviceName: string
  restoreFocus: () => void
}) {
  const [selected, setSelected] = useState<ServiceEnvironment>("DEVELOPMENT")
  const [drafts, setDrafts] = useState<Record<ServiceEnvironment, Draft>>({
    DEVELOPMENT: empty(),
    TESTING: empty(),
  })
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [error, setError] = useState("")
  const [importOpen, setImportOpen] = useState(false)
  const [importText, setImportText] = useState("")
  const [validation, setValidation] = useState<{
    profile: ServiceEnvironment
    message: string
    cell?: { rowId: string; field: "key" | "value" }
  } | null>(null)
  const newRow = useRef<string | null>(null)
  useEffect(() => {
    if (!open) return
    let cancelled = false
    Promise.all(
      profiles.map((profile) => fetchEnvironment(projectId, serviceId, profile))
    )
      .then(([development, testing]) => {
        if (!cancelled)
          setDrafts({
            DEVELOPMENT: fromResponse(development),
            TESTING: fromResponse(testing),
          })
      })
      .catch(() => {
        if (!cancelled)
          setError("Saved environment variables could not be loaded.")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, projectId, serviceId])
  const draft = drafts[selected]
  const dirty = profiles.some((profile) => drafts[profile].dirty)
  const currentValidation = validation?.profile === selected ? validation : null
  function update(profile: ServiceEnvironment, rows: Row[]) {
    setDrafts((current) => ({
      ...current,
      [profile]: { ...current[profile], rows, dirty: true },
    }))
    setError("")
    if (validation?.profile === profile) setValidation(null)
  }
  function change(index: number, patch: Partial<Row>) {
    update(
      selected,
      draft.rows.map((row, position) =>
        position === index ? { ...row, ...patch } : row
      )
    )
  }
  function importVariables(text: string) {
    try {
      if (
        text.length > maxImportSize ||
        new TextEncoder().encode(text).length > maxImportSize
      ) {
        throw new Error("Import up to 1 MiB of environment text.")
      }
      const entries = parseEnvironmentImport(text)
      if (!entries.length)
        throw new Error("Enter at least one KEY=value assignment.")
      if (draft.rows.length + entries.length > 64) {
        throw new Error("An environment can contain up to 64 variables.")
      }

      const rows = entries.map((entry) => ({
        ...entry,
        locked: false,
        sensitive: true,
      }))
      const result = environmentProfileSaveSchema.safeParse({
        revision: draft.revision,
        rows,
      })
      if (!result.success) throw new Error(result.error.issues[0].message)

      const existing = new Set(draft.rows.map((row) => row.key.toUpperCase()))
      if (rows.some((row) => existing.has(row.key.toUpperCase()))) {
        throw new Error(
          "The import contains a variable that already exists in this environment."
        )
      }

      update(selected, [
        ...draft.rows,
        ...rows.map((row) => ({
          ...row,
          clientId: crypto.randomUUID(),
          changedValue: true,
          visible: false,
        })),
      ])
      return true
    } catch (cause) {
      setValidation(null)
      setError(
        cause instanceof Error
          ? cause.message
          : "Variables could not be imported."
      )
      return false
    }
  }
  async function importFile(file: File) {
    setValidation(null)
    if (file.size > maxImportSize) {
      setError("Choose an environment file up to 1 MiB.")
      return
    }
    setPending(true)
    setError("")
    try {
      importVariables(await file.text())
    } catch {
      setError("The environment file could not be read.")
    } finally {
      setPending(false)
    }
  }
  function dismiss() {
    if (pending) return
    if (dirty) return setConfirmDiscard(true)
    discard()
  }
  function discard() {
    setConfirmDiscard(false)
    setDrafts({ DEVELOPMENT: empty(), TESTING: empty() })
    onOpenChange(false)
  }
  async function toggleLock(row: Row) {
    if (!row.id) {
      change(draft.rows.indexOf(row), { locked: !row.locked })
      return
    }
    setPending(true)
    setError("")
    try {
      const result = await lockEnvironmentRow(
        projectId,
        serviceId,
        selected,
        row.id,
        !row.locked,
        draft.revision
      )
      setDrafts((current) => ({
        ...current,
        [selected]: {
          ...current[selected],
          revision: result.revision,
          rows: current[selected].rows.map((item) =>
            item.clientId === row.clientId
              ? { ...item, locked: !row.locked }
              : item
          ),
        },
      }))
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "The row lock could not be changed."
      )
    } finally {
      setPending(false)
    }
  }
  async function reveal(row: Row, copy = false) {
    if (!copy && (row.visible || !row.id || row.changedValue)) {
      setDrafts((current) => ({
        ...current,
        [selected]: {
          ...current[selected],
          rows: current[selected].rows.map((item) =>
            item.clientId === row.clientId
              ? {
                  ...item,
                  visible: !row.visible,
                  value: item.sensitive && !item.changedValue ? "" : item.value,
                }
              : item
          ),
        },
      }))
      return
    }
    setPending(true)
    setError("")
    try {
      const value =
        !row.id || row.changedValue || (copy && !row.sensitive && row.visible)
          ? row.value
          : await revealEnvironmentValue(projectId, serviceId, selected, row.id)
      if (copy) await navigator.clipboard.writeText(value)
      else
        setDrafts((current) => ({
          ...current,
          [selected]: {
            ...current[selected],
            rows: current[selected].rows.map((item) =>
              item.clientId === row.clientId
                ? { ...item, value, visible: true }
                : item
            ),
          },
        }))
    } catch {
      setError("The value could not be revealed or copied.")
    } finally {
      setPending(false)
    }
  }
  async function save() {
    setValidation(null)
    const changed = profiles.filter((profile) => drafts[profile].dirty)
    for (const profile of changed) {
      const value = {
        revision: drafts[profile].revision,
        rows: drafts[profile].rows.map((row) => ({
          ...(row.id ? { id: row.id } : {}),
          key: row.key,
          ...(row.changedValue || !row.id ? { value: row.value } : {}),
          locked: row.locked,
          sensitive: row.sensitive,
        })),
      }
      const parsed = environmentProfileSaveSchema.safeParse(value)
      if (!parsed.success) {
        setSelected(profile)
        const issue = parsed.error.issues[0]
        const [collection, index, field] = issue?.path ?? []
        const row =
          typeof index === "number" ? drafts[profile].rows[index] : undefined
        setError("")
        setValidation({
          profile,
          message: issue?.message ?? "Environment input is invalid.",
          cell:
            collection === "rows" &&
            row &&
            (field === "key" || field === "value")
              ? { rowId: row.clientId, field }
              : undefined,
        })
        return
      }
    }
    setPending(true)
    setError("")
    try {
      for (const profile of changed) {
        const input = {
          revision: drafts[profile].revision,
          rows: drafts[profile].rows.map((row) => ({
            ...(row.id ? { id: row.id } : {}),
            key: row.key,
            ...(row.changedValue || !row.id ? { value: row.value } : {}),
            locked: row.locked,
            sensitive: row.sensitive,
          })),
        }
        const saved = await saveEnvironment(
          projectId,
          serviceId,
          profile,
          input
        )
        setDrafts((current) => ({ ...current, [profile]: fromResponse(saved) }))
      }
      onOpenChange(false)
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Environment changes could not be saved."
      )
    } finally {
      setPending(false)
    }
  }
  const duplicates = new Set(
    draft.rows
      .filter((row, index) =>
        draft.rows.some(
          (other, otherIndex) =>
            otherIndex !== index &&
            other.key.toUpperCase() === row.key.toUpperCase()
        )
      )
      .map((row) => row.clientId)
  )
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) dismiss()
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[min(90dvh,800px)] min-w-0 flex-col sm:max-w-[820px]"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          restoreFocus()
        }}
      >
        <DialogHeader>
          <DialogTitle>Environment Variables</DialogTitle>
          <DialogDescription>
            {serviceName}. Changes apply on the next start or restart.
          </DialogDescription>
        </DialogHeader>
        <div
          role="tablist"
          aria-label="Service environment"
          className="flex gap-2 border-b pb-2"
        >
          {profiles.map((profile) => (
            <Button
              key={profile}
              role="tab"
              aria-selected={selected === profile}
              variant={selected === profile ? "secondary" : "ghost"}
              size="sm"
              disabled={pending}
              onClick={() => setSelected(profile)}
            >
              {profile === "DEVELOPMENT" ? "Development" : "Testing"}
              {drafts[profile].dirty ? " •" : ""}
            </Button>
          ))}
        </div>
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto" role="tabpanel">
          {!loading && (
            <div className="mb-2 space-y-2">
              <Button
                variant="outline"
                size="sm"
                type="button"
                aria-expanded={importOpen}
                aria-controls="environment-import"
                disabled={pending}
                onClick={() => {
                  setImportOpen(!importOpen)
                  if (importOpen) setImportText("")
                }}
              >
                <FileUp /> Import variables
              </Button>
              {importOpen && (
                <div
                  id="environment-import"
                  className="space-y-3 rounded-lg border p-3"
                >
                  <label className="block space-y-1 text-sm">
                    <span>Choose an environment file</span>
                    <Input
                      type="file"
                      disabled={pending}
                      onChange={(event) => {
                        const file = event.currentTarget.files?.[0]
                        event.currentTarget.value = ""
                        if (file) void importFile(file)
                      }}
                    />
                  </label>
                  <label className="block space-y-1 text-sm">
                    <span>Paste environment variables</span>
                    <Textarea
                      className="max-h-36 font-mono"
                      placeholder="KEY=value"
                      autoComplete="off"
                      spellCheck={false}
                      disabled={pending}
                      value={importText}
                      onChange={(event) => setImportText(event.target.value)}
                    />
                  </label>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={pending || !importText.trim()}
                    onClick={() => {
                      if (importVariables(importText)) setImportText("")
                    }}
                  >
                    Add pasted variables
                  </Button>
                </div>
              )}
            </div>
          )}
          {loading ? (
            <p role="status" className="py-6 text-muted-foreground">
              Loading variables…
            </p>
          ) : (
            <div className="min-w-0 overflow-x-auto rounded-lg border">
              <table
                aria-label="Environment variables"
                className="w-full min-w-[248px] table-fixed text-left text-xs"
              >
                <colgroup>
                  <col className="w-[29%]" />
                  <col />
                  <col className="w-[122px]" />
                </colgroup>
                <thead className="bg-muted/50 text-muted-foreground">
                  <tr className="divide-x border-b">
                    <th scope="col" className="px-2 py-1.5 font-medium">
                      Variable
                    </th>
                    <th scope="col" className="px-2 py-1.5 font-medium">
                      Value
                    </th>
                    <th
                      scope="col"
                      className="px-2 py-1.5 text-center font-medium"
                    >
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="[&>tr]:border-b">
                  {draft.rows.map((row, index) => {
                    const field =
                      currentValidation?.cell?.rowId === row.clientId
                        ? currentValidation.cell.field
                        : null
                    const duplicate = duplicates.has(row.clientId)
                    const name = row.key || "variable"
                    const multiline = row.visible && /[\r\n]/.test(row.value)
                    const ValueInput = multiline ? "textarea" : "input"
                    const masked =
                      row.sensitive &&
                      row.id &&
                      !row.changedValue &&
                      !row.visible
                    const actions = [
                      {
                        id: "visibility",
                        label: `${row.visible ? "Hide" : "Reveal"} ${name}`,
                        Icon: row.visible ? EyeOff : Eye,
                        run: () => void reveal(row),
                      },
                      {
                        id: "lock",
                        label: `${row.locked ? "Unlock" : "Lock"} ${name}`,
                        Icon: row.locked ? Lock : LockOpen,
                        disabled: !!row.id && draft.dirty,
                        title:
                          row.id && draft.dirty
                            ? "Save changes before changing a saved row lock"
                            : undefined,
                        run: () => void toggleLock(row),
                      },
                      {
                        id: "remove",
                        label: `Remove ${name}`,
                        Icon: Trash2,
                        disabled: row.locked,
                        run: () =>
                          update(
                            selected,
                            draft.rows.filter(
                              (item) => item.clientId !== row.clientId
                            )
                          ),
                      },
                      {
                        id: "copy",
                        label: `Copy ${name}`,
                        Icon: Clipboard,
                        run: () => void reveal(row, true),
                      },
                    ]
                    return (
                      <tr key={row.clientId} className="divide-x">
                        <td className={row.locked ? "bg-muted/30" : undefined}>
                          <input
                            ref={(input) => {
                              if (input && newRow.current === row.clientId) {
                                newRow.current = null
                                input.focus()
                              }
                            }}
                            className={cellInputClass}
                            aria-label={`Variable key ${index + 1}`}
                            aria-invalid={duplicate || field === "key"}
                            aria-describedby={
                              duplicate
                                ? "environment-duplicate-error"
                                : field === "key"
                                  ? "environment-editor-error"
                                  : undefined
                            }
                            placeholder="KEY"
                            disabled={row.locked || pending}
                            value={row.key}
                            onChange={(event) =>
                              change(index, { key: event.target.value })
                            }
                          />
                        </td>
                        <td className={row.locked ? "bg-muted/30" : undefined}>
                          <ValueInput
                            className={
                              multiline
                                ? `${cellInputClass} h-20 resize-y py-1`
                                : cellInputClass
                            }
                            aria-label={`Variable value ${index + 1}`}
                            aria-invalid={field === "value"}
                            aria-describedby={
                              field === "value"
                                ? "environment-editor-error"
                                : undefined
                            }
                            type={
                              multiline
                                ? undefined
                                : row.visible
                                  ? "text"
                                  : "password"
                            }
                            autoComplete="off"
                            placeholder={masked ? "Stored secret" : "Value"}
                            disabled={row.locked || pending}
                            value={masked ? "" : row.value}
                            onChange={(event) =>
                              change(index, {
                                value: event.target.value,
                                changedValue: true,
                              })
                            }
                          />
                        </td>
                        <td>
                          <div className="flex items-center justify-center">
                            {actions.map(
                              ({ id, label, Icon, disabled, title, run }) => (
                                <Tooltip key={id}>
                                  <TooltipTrigger asChild>
                                    <Button
                                      size="icon-sm"
                                      variant="ghost"
                                      type="button"
                                      aria-label={label}
                                      title={title}
                                      disabled={pending || disabled}
                                      onClick={run}
                                    >
                                      <Icon />
                                    </Button>
                                  </TooltipTrigger>
                                  <TooltipContent className="wrap-anywhere">
                                    {label}
                                  </TooltipContent>
                                </Tooltip>
                              )
                            )}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
                <tfoot>
                  <tr>
                    <td colSpan={3} className="p-1 text-center">
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        disabled={pending || draft.rows.length >= 64}
                        onClick={() => {
                          const clientId = crypto.randomUUID()
                          newRow.current = clientId
                          update(selected, [
                            ...draft.rows,
                            {
                              clientId,
                              key: "",
                              value: "",
                              changedValue: true,
                              locked: false,
                              sensitive: true,
                              visible: true,
                            },
                          ])
                        }}
                      >
                        <Plus /> Add variable
                      </Button>
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
          {duplicates.size > 0 && (
            <p
              id="environment-duplicate-error"
              role="alert"
              className="mt-2 text-xs text-destructive"
            >
              Variable names must be unique in this environment.
            </p>
          )}
        </div>
        {(currentValidation || error) && (
          <p
            id="environment-editor-error"
            role="alert"
            className="text-sm text-destructive"
          >
            {currentValidation?.message ?? error}
          </p>
        )}
        <DialogFooter>
          <Button
            variant="outline"
            type="button"
            disabled={pending}
            onClick={dismiss}
          >
            Cancel
          </Button>
          <Button
            type="button"
            disabled={loading || pending || !dirty || duplicates.size > 0}
            onClick={() => void save()}
          >
            {pending ? "Saving…" : "Save Changes"}
          </Button>
        </DialogFooter>
      </DialogContent>
      <AlertDialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Discard unsaved environment changes?
            </AlertDialogTitle>
            <AlertDialogDescription>
              You’ll lose any unsaved changes in Development and Testing.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="outline">Keep editing</Button>
            </AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button variant="destructive" onClick={discard}>
                Discard changes
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  )
}
