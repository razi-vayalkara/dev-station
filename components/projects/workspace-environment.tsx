"use client"

import { useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog"
import { useTerminalPanel } from "@/components/terminals/terminal-panel-provider"
import { terminalKeys } from "@/lib/terminals/browser-client"
import {
  projectKeys,
  rescanWorkspace,
  applyWorkspace,
  installDependencies,
} from "@/lib/projects/browser-client"
import type { WorkspacePreview } from "@/lib/contracts/workspace-import"

type App = WorkspacePreview["applications"][number]
export function EnvironmentSummary({ app }: { app: App }) {
  const env = app.environment
  if (!env) return null
  const missing = env.tools
    .filter((t) => t.state !== "available")
    .map((t) => t.name + " " + t.state)
  return (
    <details className="text-xs break-words">
      <summary className="cursor-pointer">
        Environment & dependencies{" "}
        {missing.length > 0 && (
          <span className="text-destructive"> · {missing.join(", ")}</span>
        )}
        {env.ports.some((p) => p.conflict) && " · Possible port conflict"}
      </summary>
      <div className="mt-2 grid gap-1 border-l pl-3">
        {env.tools.map((t) => (
          <p key={t.name}>
            {t.name} {t.installed} · {t.state}{" "}
            {t.requirements.length > 0 &&
              " · requires " + t.requirements.join(", ")}{" "}
            {!t.installed && t.state === "available" && " (version unverified)"}
          </p>
        ))}
        {env.dependencies.map((d) => (
          <p key={d.directory}>
            {d.directory} · {d.state}
          </p>
        ))}
        {env.files.length > 0 && (
          <p>
            {env.files.join(", ")}{" "}
            {!env.files.includes(".env") && " · .env not found"}
          </p>
        )}
        {env.keys.length > 0 && (
          <p className="break-all">Variable names · {env.keys.join(", ")}</p>
        )}
        {env.infrastructure.length > 0 && (
          <p>Infrastructure · {env.infrastructure.join(", ")}</p>
        )}
        {env.ports.map((p) => (
          <p key={p.source + p.port}>
            Port {p.port} · {p.kind} · {p.source}{" "}
            {p.conflict && " · Possible conflict"}
          </p>
        ))}
      </div>
    </details>
  )
}

export function RescanProject({
  projectId,
  name,
}: {
  projectId: string
  name: string
}) {
  const client = useQueryClient()
  const panel = useTerminalPanel()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [preview, setPreview] = useState<WorkspacePreview>()
  const [selected, setSelected] = useState<string[]>([])
  const review = preview?.rescan
  async function perform(action: () => Promise<void>) {
    setBusy(true)
    setError("")
    try {
      await action()
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Unable to complete the request."
      )
    } finally {
      setBusy(false)
    }
  }
  function scan() {
    setOpen(true)
    setSelected([])
    setPreview(undefined)
    void perform(async () => setPreview(await rescanWorkspace(projectId)))
  }
  async function apply() {
    if (!preview || !review) return
    await applyWorkspace({
      projectId,
      scanId: preview.scanId,
      revision: preview.revision,
      baselineRevision: review.revision,
      suggestions: selected,
    })
    await client.invalidateQueries({ queryKey: projectKeys.all })
    setOpen(false)
  }
  function install(app: App, c: App["commands"][number]) {
    if (
      !preview ||
      !window.confirm(
        "Run " +
          c.name +
          " in " +
          app.directory +
          "? This can download packages and run third-party and project scripts. Continue only if you trust this project."
      )
    )
      return
    void perform(async () => {
      const session = await installDependencies({
        projectId,
        scanId: preview.scanId,
        revision: preview.revision,
        applicationId: app.id,
        commandId: c.id,
      })
      await client.invalidateQueries({ queryKey: terminalKeys.all })
      panel.setSelected(session.id)
      setOpen(false)
      panel.openPanel({ id: projectId, name })
    })
  }
  return (
    <>
      <Button type="button" variant="ghost" disabled={busy} onClick={scan}>
        <RefreshCw />
        Rescan Project
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Review changes · {name}</DialogTitle>
            <DialogDescription>
              Save the new discovery baseline and add checked services. Existing
              services and manual settings stay unchanged.
            </DialogDescription>
          </DialogHeader>
          {busy && <p role="status">Working…</p>}
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          {preview && review && (
            <>
              {preview.status === "partial" && (
                <p role="alert">
                  Incomplete scan. Resolve warnings before applying changes.{" "}
                  {preview.warnings.map((w) => w.code).join(", ")}
                </p>
              )}
              <ul className="text-sm break-all">
                {review.changes.length ? (
                  review.changes.map((change, i) => <li key={i}>{change}</li>)
                ) : (
                  <li>No changes detected.</li>
                )}
              </ul>
              {preview.applications.map((app) => (
                <section
                  key={app.id}
                  className="grid min-w-0 gap-2 border-t pt-3"
                >
                  <h3 className="font-medium break-all">
                    {app.directory} · {app.kind}
                  </h3>
                  <EnvironmentSummary app={app} />
                  <details>
                    <summary className="cursor-pointer text-sm">
                      Commands ({app.commands.length})
                    </summary>
                    {app.commands.map((c) => (
                      <p key={c.id} className="text-xs break-all">
                        {c.preview ?? c.name}
                      </p>
                    ))}
                  </details>
                  {app.suggestions
                    .filter((s) => review.eligible.includes(s.id))
                    .map((s) => (
                      <label key={s.id} className="text-sm break-all">
                        <input
                          type="checkbox"
                          disabled={busy || preview.status !== "complete"}
                          checked={selected.includes(s.id)}
                          onChange={(e) =>
                            setSelected(
                              e.target.checked
                                ? [...selected, s.id]
                                : selected.filter((id) => id !== s.id)
                            )
                          }
                        />{" "}
                        Add {s.configuration.name} ·{" "}
                        {[
                          s.configuration.executable,
                          ...s.configuration.arguments,
                        ].join(" ")}
                      </label>
                    ))}
                  {app.commands
                    .filter(
                      (c) =>
                        c.category === "suggested" &&
                        c.purpose === "install" &&
                        c.invocation &&
                        c.invocation.executable !== "make" &&
                        c.cwd === app.directory
                    )
                    .map((c) => (
                      <Button
                        key={c.id}
                        variant="outline"
                        disabled={busy || preview.status !== "complete"}
                        onClick={() => install(app, c)}
                      >
                        Install dependencies · {c.name}
                      </Button>
                    ))}
                </section>
              ))}
            </>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={scan}>
              Scan again
            </Button>
            <Button
              disabled={busy || !review || preview?.status !== "complete"}
              onClick={() => void perform(apply)}
            >
              Apply review ({selected.length} new)
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
