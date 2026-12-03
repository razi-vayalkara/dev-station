"use client"

import { useEffect, useState } from "react"
import {
  Eye,
  EyeOff,
  Lock,
  LockOpen,
  Plus,
  Clipboard,
  Trash2,
} from "lucide-react"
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
const empty = (): Draft => ({ revision: 0, rows: [], dirty: false })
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
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string
  serviceId: string
  serviceName: string
}) {
  const [selected, setSelected] = useState<ServiceEnvironment>("DEVELOPMENT")
  const [drafts, setDrafts] = useState<Record<ServiceEnvironment, Draft>>({
    DEVELOPMENT: empty(),
    TESTING: empty(),
  })
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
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
  function update(profile: ServiceEnvironment, rows: Row[]) {
    setDrafts((current) => ({
      ...current,
      [profile]: { ...current[profile], rows, dirty: true },
    }))
    setError("")
  }
  function change(index: number, patch: Partial<Row>) {
    update(
      selected,
      draft.rows.map((row, position) =>
        position === index ? { ...row, ...patch } : row
      )
    )
  }
  function dismiss() {
    if (pending) return
    if (dirty && !window.confirm("Discard unsaved environment changes?")) return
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
    if (!copy && row.visible) {
      setDrafts((current) => ({
        ...current,
        [selected]: {
          ...current[selected],
          rows: current[selected].rows.map((item) =>
            item.clientId === row.clientId
              ? {
                  ...item,
                  visible: false,
                  value: item.sensitive && !item.changedValue ? "" : item.value,
                }
              : item
          ),
        },
      }))
      return
    }
    if (!row.id || row.changedValue || (!row.sensitive && row.visible)) {
      if (copy) await navigator.clipboard.writeText(row.value)
      else change(draft.rows.indexOf(row), { visible: !row.visible })
      return
    }
    setPending(true)
    setError("")
    try {
      const value = await revealEnvironmentValue(
        projectId,
        serviceId,
        selected,
        row.id
      )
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
        setError(
          parsed.error.issues[0]?.message ?? "Environment input is invalid."
        )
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
              onClick={() => setSelected(profile)}
            >
              {profile === "DEVELOPMENT" ? "Development" : "Testing"}
              {drafts[profile].dirty ? " •" : ""}
            </Button>
          ))}
        </div>
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto" role="tabpanel">
          {loading ? (
            <p role="status" className="py-6 text-muted-foreground">
              Loading variables…
            </p>
          ) : (
            <div className="grid gap-2 py-1">
              {draft.rows.map((row, index) => (
                <div
                  key={row.clientId}
                  className="grid min-w-0 gap-2 rounded-md border p-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_auto] sm:items-center"
                >
                  <Input
                    aria-label={`Variable key ${index + 1}`}
                    aria-invalid={duplicates.has(row.clientId)}
                    placeholder="KEY"
                    disabled={row.locked || pending}
                    value={row.key}
                    onChange={(event) =>
                      change(index, { key: event.target.value })
                    }
                  />
                  <Input
                    aria-label={`Variable value ${index + 1}`}
                    type={
                      row.visible && !row.sensitive
                        ? "text"
                        : row.visible
                          ? "text"
                          : "password"
                    }
                    placeholder={
                      row.sensitive &&
                      row.id &&
                      !row.changedValue &&
                      !row.visible
                        ? "Stored secret"
                        : "Value"
                    }
                    disabled={row.locked || pending}
                    value={
                      row.sensitive &&
                      row.id &&
                      !row.visible &&
                      !row.changedValue
                        ? ""
                        : row.value
                    }
                    onChange={(event) =>
                      change(index, {
                        value: event.target.value,
                        changedValue: true,
                      })
                    }
                  />
                  <div className="flex items-center gap-1 sm:justify-end">
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      type="button"
                      aria-label={`${row.locked ? "Unlock" : "Lock"} ${row.key || "variable"}`}
                      title={
                        row.id && draft.dirty
                          ? "Save changes before changing a saved row lock"
                          : undefined
                      }
                      disabled={pending || (!!row.id && draft.dirty)}
                      onClick={() => void toggleLock(row)}
                    >
                      {row.locked ? <Lock /> : <LockOpen />}
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      type="button"
                      aria-label={`${row.visible ? "Hide" : "Reveal"} ${row.key || "variable"}`}
                      disabled={pending}
                      onClick={() => void reveal(row)}
                    >
                      {row.visible ? <EyeOff /> : <Eye />}
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      type="button"
                      aria-label={`Copy ${row.key || "variable"}`}
                      disabled={pending}
                      onClick={() => void reveal(row, true)}
                    >
                      <Clipboard />
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      type="button"
                      aria-label={`Remove ${row.key || "variable"}`}
                      disabled={row.locked || pending}
                      onClick={() =>
                        update(
                          selected,
                          draft.rows.filter(
                            (item) => item.clientId !== row.clientId
                          )
                        )
                      }
                    >
                      <Trash2 />
                    </Button>
                  </div>
                  <label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-3">
                    <input
                      type="checkbox"
                      checked={row.sensitive}
                      disabled={row.locked || pending}
                      onChange={(event) =>
                        change(index, {
                          sensitive: event.target.checked,
                          visible: !event.target.checked,
                        })
                      }
                    />{" "}
                    Sensitive value
                  </label>
                </div>
              ))}
              {duplicates.size > 0 && (
                <p role="alert" className="text-xs text-destructive">
                  Variable names must be unique in this environment.
                </p>
              )}
              <Button
                className="w-fit"
                variant="outline"
                type="button"
                disabled={pending || draft.rows.length >= 64}
                onClick={() =>
                  update(selected, [
                    ...draft.rows,
                    {
                      clientId: crypto.randomUUID(),
                      key: "",
                      value: "",
                      changedValue: true,
                      locked: false,
                      sensitive: false,
                      visible: true,
                    },
                  ])
                }
              >
                <Plus /> Add variable
              </Button>
            </div>
          )}
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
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
    </Dialog>
  )
}
