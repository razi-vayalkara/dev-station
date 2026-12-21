"use client"

import { useState } from "react"
import { z } from "zod"

import { Button } from "@/components/ui/button"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"

const group = z.object({
  count: z.number().int().nonnegative(),
  labels: z.array(z.string().max(80)).max(12),
})
const previewSchema = z.object({
  status: z.literal("preview"),
  confirmationId: z.string().regex(/^[a-f0-9]{32}$/),
  workload: z.object({
    running: group,
    preparing: group,
    terminals: group,
    unknown: group,
  }),
})
type Preview = z.infer<typeof previewSchema>

const groups = [
  ["running", "Running services"],
  ["preparing", "Preparing or restarting services"],
  ["terminals", "Active terminal sessions"],
  ["unknown", "Unknown or unverified workloads"],
] as const

function request(operation: "preview" | "confirm", body: object) {
  return fetch("/api/runtime-control/" + operation, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
}

export function RuntimeShutdown() {
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<Preview>()
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [status, setStatus] = useState("")

  async function loadPreview(changed = false) {
    setPreview(undefined)
    setBusy(true)
    setStatus(changed ? "Workloads changed. Review the refreshed list." : "")
    try {
      const response = await request("preview", {})
      if (!response.ok) throw new Error()
      setPreview(previewSchema.parse(await response.json()))
      setOpen(true)
    } catch {
      setStatus(
        "The controller could not verify the current workloads. Try again."
      )
    } finally {
      setBusy(false)
    }
  }

  async function confirm() {
    if (!preview || busy) return
    setBusy(true)
    try {
      const response = await request("confirm", {
        confirmationId: preview.confirmationId,
      })
      if (response.status === 409) {
        await loadPreview(true)
        return
      }
      if (response.status !== 202) throw new Error()
      setStopping(true)
      setOpen(false)
      setStatus("Local Station is shutting down.")
    } catch {
      setPreview(undefined)
      setStatus(
        "Shutdown could not be confirmed. Refresh the workload list before trying again."
      )
    } finally {
      setBusy(false)
    }
  }

  function closeDialog(value: boolean) {
    if (busy) return
    setOpen(value)
    if (!value) {
      setPreview(undefined)
      setStatus("")
    }
  }

  return (
    <section className="space-y-3 rounded-xl border bg-card p-5 text-card-foreground">
      <h2 className="text-sm font-semibold">Windows application</h2>
      <Button
        type="button"
        variant="outline"
        disabled={busy || stopping}
        onClick={() => void loadPreview()}
      >
        Shut down Local Station
      </Button>
      {!open && status && (
        <p className="text-sm text-muted-foreground" role="status">
          {status}
        </p>
      )}
      <AlertDialog open={open} onOpenChange={closeDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Shut down Local Station?</AlertDialogTitle>
            <AlertDialogDescription>
              Shutdown stops managed services and closes PowerShell sessions.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {preview && (
            <dl className="max-h-64 space-y-2 overflow-y-auto text-sm">
              {groups.map(([key, label]) => {
                const group = preview.workload[key]
                return (
                  <div key={key}>
                    <dt className="font-medium">
                      {label} ({group.count})
                    </dt>
                    {group.labels.length > 0 && (
                      <dd className="wrap-break-word text-muted-foreground">
                        {group.labels.join(", ")}
                        {group.count > group.labels.length &&
                          ` and ${group.count - group.labels.length} more`}
                      </dd>
                    )}
                  </div>
                )
              })}
            </dl>
          )}
          {status && (
            <p className="text-sm text-muted-foreground" role="status">
              {status}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </AlertDialogCancel>
            {preview ? (
              <Button
                type="button"
                variant="destructive"
                disabled={busy}
                onClick={() => void confirm()}
              >
                Shut down
              </Button>
            ) : (
              <Button
                type="button"
                disabled={busy}
                onClick={() => void loadPreview()}
              >
                Refresh workloads
              </Button>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
