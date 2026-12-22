"use client"

import { EnvironmentSummary } from "./workspace-environment"
import { useEffect, useState, useId } from "react"
import { FolderTree, Plus, RefreshCw, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { ArgumentEditor } from "@/components/services/argument-editor"
import { scanWorkspace } from "@/lib/projects/browser-client"
import { windowsAbsolutePathSchema } from "@/lib/contracts/projects"
import {
  serviceCreateSchema,
  serviceCategorySchema,
} from "@/lib/contracts/services"
import type {
  WorkspaceImport,
  WorkspacePreview,
} from "@/lib/contracts/workspace-import"

type Config = WorkspaceImport["manualServices"][number]
type Candidate = WorkspacePreview["applications"][number]
export type Review = Omit<WorkspaceImport, "project"> & { rootPath: string }
type Draft = { source: string; preview: WorkspacePreview; review: Review }

function initial(source: string, preview: WorkspacePreview): Draft {
  return {
    source,
    preview,
    review: {
      rootPath: preview.rootPath,
      scanId: preview.scanId,
      revision: preview.revision,
      requestId: crypto.randomUUID(),
      applications: preview.applications
        .filter((a) => a.suggestions.length)
        .map((a) => ({
          applicationId: a.id,
          services: a.suggestions.map((s) => ({
            suggestionId: s.id,
            configuration: s.configuration,
          })),
        })),
      manualServices: [],
    },
  }
}

export function useWorkspaceReview(path: string) {
  const [iteration, setIteration] = useState(0)
  const [draft, setDraft] = useState<Draft>()
  const [failure, setFailure] = useState<string>()
  const [manual, setManual] = useState<string>()
  const source = JSON.stringify([path, iteration])
  const valid = windowsAbsolutePathSchema.safeParse(path).success
  const skip = manual === source
  useEffect(() => {
    if (!valid || skip) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const preview = await scanWorkspace(path, controller.signal)
        if (!controller.signal.aborted) setDraft(initial(source, preview))
      } catch {
        if (!controller.signal.aborted) setFailure(source)
      }
    }, 400)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [source, path, valid, skip])
  const current = draft?.source === source && !skip ? draft : undefined
  return {
    valid,
    skip,
    current,
    failed: failure === source,
    change: (review: Review) => {
      if (current)
        setDraft({
          ...current,
          review: { ...review, requestId: crypto.randomUUID() },
        })
    },
    rescan: () => setIteration((n) => n + 1),
    disable: () => setManual(source),
  }
}

function ServiceEditor({
  value,
  onChange,
  commands = [],
}: {
  value: Config
  onChange: (value: Config) => void
  commands?: Candidate["commands"]
}) {
  const argumentId = useId()
  const patch = (fields: Partial<Config>) => onChange({ ...value, ...fields })
  const alternatives = commands.filter(
    (c) => c.invocation && c.mode === "service"
  )
  return (
    <details className="min-w-0 rounded-md border p-3">
      <summary className="cursor-pointer font-medium break-all">
        {value.name || "New service"}{" "}
        <span className="font-mono text-xs text-muted-foreground">
          {[value.executable, ...value.arguments].join(" ")}
        </span>
      </summary>
      <div className="mt-3 grid gap-3">
        <label>
          Service name
          <Input
            maxLength={120}
            required
            value={value.name}
            onChange={(e) => patch({ name: e.target.value })}
          />
        </label>
        <label>
          Category
          <select
            className="block w-full rounded-md border bg-background p-2"
            value={value.category}
            onChange={(e) =>
              patch({ category: serviceCategorySchema.parse(e.target.value) })
            }
          >
            {serviceCategorySchema.options.map((category) => (
              <option key={category}>{category}</option>
            ))}
          </select>
        </label>
        <label>
          Working directory
          <Input
            required
            value={value.workingDirectory}
            onChange={(e) => patch({ workingDirectory: e.target.value })}
          />
        </label>
        {alternatives.length > 0 && (
          <label>
            Detected commands
            <select
              value=""
              className="block w-full rounded-md border bg-background p-2"
              onChange={(e) => {
                const cmd = alternatives.find(
                  (c) => c.id === e.target.value
                )?.invocation
                if (cmd)
                  patch({ executable: cmd.executable, arguments: cmd.args })
              }}
            >
              <option value="">Choose a command</option>
              {alternatives.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.preview ?? c.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Executable
          <Input
            required
            value={value.executable}
            onChange={(e) => patch({ executable: e.target.value })}
          />
        </label>
        <ArgumentEditor
          id={argumentId}
          label="Arguments"
          value={value.arguments}
          onChange={(args) => patch({ arguments: args })}
        />
        <label>
          Port to monitor (optional)
          <Input
            type="number"
            min={1}
            max={65535}
            value={value.configuredPort ?? ""}
            onChange={(e) =>
              patch({
                configuredPort: e.target.value ? Number(e.target.value) : null,
              })
            }
          />
        </label>
      </div>
    </details>
  )
}

export function WorkspaceReview({
  state,
  disabled,
}: {
  state: ReturnType<typeof useWorkspaceReview>
  disabled: boolean
}) {
  const { current, change } = state
  if (!state.valid) return null
  if (state.skip)
    return (
      <Button
        type="button"
        variant="outline"
        onClick={state.rescan}
        disabled={disabled}
      >
        Scan folder
      </Button>
    )
  const preview = current?.preview
  const review = current?.review
  const selected = review?.applications ?? []
  const manual = review?.manualServices ?? []
  const count = selected.reduce((n, a) => n + a.services.length, manual.length)
  return (
    <fieldset disabled={disabled} className="grid min-w-0 gap-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <FolderTree className="size-4" />
        <strong className="mr-auto">Workspace preview</strong>
        <Button type="button" variant="ghost" size="sm" onClick={state.rescan}>
          <RefreshCw />
          Rescan
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={state.disable}>
          Register manually
        </Button>
      </div>
      {!current &&
        (state.failed ? (
          <p role="status">
            Couldn’t scan this folder. Retry or register manually.
          </p>
        ) : (
          <div role="status">
            Scanning folder…
            <Skeleton className="mt-2 h-12" />
          </div>
        ))}
      {preview && review && (
        <>
          <p role="status" className="text-muted-foreground">
            {preview.structure} ·{" "}
            {
              preview.applications.filter((a) => a.kind === "application")
                .length
            }{" "}
            applications · {preview.repositories.length} repositories · {count}{" "}
            services selected
          </p>
          <p className="font-mono text-xs break-all">{preview.rootPath}</p>
          {preview.repositories.map((r) => (
            <div key={r.id} className="text-xs break-all">
              Git · {r.rootPath}
              {r.branch && " · " + r.branch}
            </div>
          ))}
          {preview.status === "partial" && (
            <details className="text-amber-700 dark:text-amber-400">
              <summary className="cursor-pointer">
                Partial scan · Review warnings
              </summary>
              {preview.warnings.map((w, i) => (
                <p className="break-all" key={i}>
                  {w.code.toLowerCase().replaceAll("_", " ")} {w.source}
                </p>
              ))}
            </details>
          )}
          {!preview.applications.length && (
            <p>
              No applications detected. Add a service or create an empty
              project.
            </p>
          )}
          {preview.applications.map((a) => {
            const selection = selected.find((s) => s.applicationId === a.id)
            const rest = selected.filter((s) => s !== selection)
            const set = (
              services: Review["applications"][number]["services"]
            ) =>
              change({
                ...review,
                applications: [...rest, { applicationId: a.id, services }],
              })
            const manager = a.packageManagers.find((m) => m.cwd === a.directory)
            return (
              <div key={a.id} className="grid min-w-0 gap-2 border-t pt-3">
                <label className="flex items-center gap-2 font-medium">
                  <input
                    type="checkbox"
                    checked={!!selection}
                    onChange={(e) =>
                      e.target.checked
                        ? set(
                            a.suggestions.map((s) => ({
                              suggestionId: s.id,
                              configuration: s.configuration,
                            }))
                          )
                        : change({ ...review, applications: rest })
                    }
                  />
                  {a.name}{" "}
                  <span className="text-xs font-normal text-muted-foreground">
                    {a.kind}
                  </span>
                </label>
                <p className="text-xs break-all text-muted-foreground">
                  {[
                    a.directory,
                    ...new Set(a.technologies.map((t) => t.name)),
                    manager?.manager ??
                      (manager ? "Choose a package manager" : ""),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
                {manager?.status === "ambiguous" && (
                  <label>
                    Configure a script manually
                    <select
                      className="block w-full rounded-md border bg-background p-2"
                      value=""
                      onChange={(event) => {
                        if (!event.target.value) return
                        const [executable, task] = event.target.value.split(" ")
                        const config = serviceCreateSchema.parse({
                          name: a.name,
                          category: "CUSTOM",
                          executable,
                          arguments: ["run", task],
                          workingDirectory:
                            a.directory === "."
                              ? preview.rootPath
                              : [
                                  preview.rootPath.replace(/[\\/]$/, ""),
                                  a.directory.replaceAll("/", "\\"),
                                ].join("\\"),
                        })
                        change({
                          ...review,
                          applications: selection
                            ? selected
                            : [
                                ...selected,
                                { applicationId: a.id, services: [] },
                              ],
                          manualServices: [...manual, config],
                        })
                      }}
                    >
                      <option value="">Choose manager and command</option>
                      {a.commands
                        .filter(
                          (c) =>
                            c.category === "declared" &&
                            c.source?.endsWith("package.json") &&
                            /^[a-zA-Z0-9_][a-zA-Z0-9_.:@/-]*$/.test(c.name)
                        )
                        .flatMap((c) =>
                          ["npm", "pnpm", "yarn", "bun"].map((m) => (
                            <option key={m + c.id} value={m + " " + c.name}>
                              {m} run {c.name}
                            </option>
                          ))
                        )}
                    </select>
                  </label>
                )}
                <EnvironmentSummary app={a} />
                {a.commands.length > 0 && (
                  <details>
                    <summary className="cursor-pointer text-xs">
                      {a.commands.length} commands and tasks
                    </summary>
                    {a.commands.map((c) => (
                      <p key={c.id} className="text-xs break-all">
                        {c.preview ?? c.name} · {c.purpose} {c.reason}
                      </p>
                    ))}
                  </details>
                )}
                {selection &&
                  a.suggestions.map((s) => {
                    const item = selection.services.find(
                      (x) => x.suggestionId === s.id
                    )
                    const others = selection.services.filter((x) => x !== item)
                    return (
                      <div className="grid min-w-0 gap-2" key={s.id}>
                        <label className="flex gap-2">
                          <input
                            type="checkbox"
                            checked={!!item}
                            onChange={(e) =>
                              set(
                                e.target.checked
                                  ? [
                                      ...others,
                                      {
                                        suggestionId: s.id,
                                        configuration: s.configuration,
                                      },
                                    ]
                                  : others
                              )
                            }
                          />
                          Include {s.configuration.name}
                        </label>
                        {item && (
                          <ServiceEditor
                            value={item.configuration}
                            commands={a.commands}
                            onChange={(configuration) =>
                              set([...others, { ...item, configuration }])
                            }
                          />
                        )}
                      </div>
                    )
                  })}
              </div>
            )
          })}
          {manual.map((service, i) => (
            <div key={i} className="flex min-w-0 items-start gap-1">
              <div className="min-w-0 flex-1">
                <ServiceEditor
                  value={service}
                  onChange={(value) =>
                    change({
                      ...review,
                      manualServices: manual.map((s, n) =>
                        i === n ? value : s
                      ),
                    })
                  }
                />
              </div>
              <Button
                type="button"
                variant="ghost"
                aria-label="Remove manual service"
                onClick={() =>
                  change({
                    ...review,
                    manualServices: manual.filter((_, n) => n !== i),
                  })
                }
              >
                <Trash2 />
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            onClick={() =>
              change({
                ...review,
                manualServices: [
                  ...manual,
                  serviceCreateSchema.parse({
                    name: "Service " + (manual.length + 1),
                    executable: "npm",
                    category: "CUSTOM",
                    workingDirectory: preview.rootPath,
                  }),
                ],
              })
            }
          >
            <Plus />
            Add manual service
          </Button>
        </>
      )}
    </fieldset>
  )
}
