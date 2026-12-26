"use client"

import { useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { ArrowUp, ArrowDown, Play, Settings2, Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  profileRequest,
  type Profile,
  type Step,
  type ProfileRequest,
} from "@/lib/contracts/run-profiles"
import { runProfiles, sourceControl } from "@/lib/projects/browser-client"
import type { ServiceSummary } from "@/lib/contracts/services"
import type { Repository } from "@/lib/contracts/source-control"
import { runtimeKeys } from "@/lib/services/runtime-browser-client"
import { ArgumentEditor } from "./argument-editor"

type Draft = Pick<Profile, "name" | "configuration">
const field =
  "h-9 min-w-0 max-w-full rounded-md border bg-background px-2 text-sm"
function defaults(
  service: ServiceSummary,
  environment: Step["environment"]
): Step {
  return {
    serviceId: service.id,
    dependsOn: [],
    command: null,
    port: null,
    environment,
    healthCheck: false,
  }
}

function ProfileEditor({
  services,
  environment,
  repos,
  value,
  onChange,
}: {
  services: ServiceSummary[]
  environment: Step["environment"]
  repos: Repository[]
  value: Draft
  onChange: (draft: Draft) => void
}) {
  const { steps, branches } = value.configuration
  const name = (id: string) =>
    services.find((s) => s.id === id)?.name ?? "Removed service"
  const update = (items: Step[]) =>
    onChange({ ...value, configuration: { steps: items, branches } })
  const patch = (i: number, change: Partial<Step>) =>
    update(steps.map((s, n) => (n === i ? { ...s, ...change } : s)))
  function move(i: number, j: number) {
    const next = steps.slice()
    next.splice(j, 0, ...next.splice(i, 1))
    update(next)
  }
  function branch(repository: string, target: string) {
    const next = branches.filter((b) => b.repository !== repository)
    if (target) next.push({ repository, target })
    onChange({ ...value, configuration: { steps, branches: next } })
  }
  const applicable = repos.filter((r) =>
    r.services.some((s) => steps.some((step) => step.serviceId === s.id))
  )
  return (
    <div className="grid min-w-0 gap-4 text-sm">
      <label>
        Profile name
        <Input
          value={value.name}
          maxLength={80}
          onChange={(e) => onChange({ ...value, name: e.target.value })}
        />
      </label>
      <fieldset className="grid gap-2">
        <legend className="mb-2 font-medium">Enabled services</legend>
        {services.map((service) => {
          const enabled = steps.some((s) => s.serviceId === service.id)
          return (
            <label
              key={service.id}
              className="flex items-center gap-2 break-all"
            >
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) =>
                  update(
                    e.target.checked
                      ? [...steps, defaults(service, environment)]
                      : steps
                          .filter((s) => s.serviceId !== service.id)
                          .map((s) => ({
                            ...s,
                            dependsOn: s.dependsOn.filter(
                              (id) => id !== service.id
                            ),
                          }))
                  )
                }
              />
              {service.name}
            </label>
          )
        })}
      </fieldset>
      <h3 className="font-medium">Startup order</h3>
      {steps.map((step, i) => {
        const service = services.find((s) => s.id === step.serviceId)
        if (!service)
          return (
            <Button
              key={step.serviceId}
              variant="outline"
              onClick={() =>
                update(
                  steps
                    .filter((s) => s !== step)
                    .map((s) => ({
                      ...s,
                      dependsOn: s.dependsOn.filter(
                        (id) => id !== step.serviceId
                      ),
                    }))
                )
              }
            >
              Remove missing service
            </Button>
          )
        const command = step.command
        return (
          <section
            key={step.serviceId}
            className="grid min-w-0 gap-3 rounded-lg border p-3"
          >
            <div className="flex items-center gap-1">
              <strong className="mr-auto break-all">
                {i + 1}. {service.name}
              </strong>
              <Button
                variant="ghost"
                size="icon"
                aria-label={"Move up " + service.name}
                disabled={!i}
                onClick={() => move(i, i - 1)}
              >
                <ArrowUp />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                aria-label={"Move down " + service.name}
                disabled={i === steps.length - 1}
                onClick={() => move(i, i + 1)}
              >
                <ArrowDown />
              </Button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <label className="grid gap-1">
                Environment
                <select
                  className={field}
                  value={step.environment}
                  onChange={(e) =>
                    patch(i, {
                      environment: e.target.value as Step["environment"],
                    })
                  }
                >
                  <option value="DEVELOPMENT">Development</option>
                  <option value="TESTING">Testing</option>
                </select>
              </label>
              <label>
                Port override
                <Input
                  type="number"
                  min={1}
                  max={65535}
                  value={step.port ?? ""}
                  placeholder={String(
                    service.configuredPort ?? "Service default"
                  )}
                  onChange={(e) =>
                    patch(i, {
                      port: e.target.value ? Number(e.target.value) : null,
                    })
                  }
                />
              </label>
            </div>
            <p className="text-xs text-muted-foreground">
              Port strategy ·{" "}
              {service.portStrategy === "MONITOR_ONLY"
                ? "Monitor only. Configure the listener in the command or service."
                : service.portStrategy === "COMMAND_ARGUMENT"
                  ? "Command argument"
                  : "Environment variable"}
            </p>
            <label>
              <input
                type="checkbox"
                checked={step.healthCheck}
                onChange={(e) => patch(i, { healthCheck: e.target.checked })}
              />{" "}
              Wait for this service to own its TCP port
            </label>
            {i > 0 && (
              <fieldset className="grid gap-1">
                <legend>Requires running</legend>
                {steps.slice(0, i).map(({ serviceId: id }) => (
                  <label key={id}>
                    <input
                      type="checkbox"
                      checked={step.dependsOn.includes(id)}
                      onChange={(e) =>
                        patch(i, {
                          dependsOn: e.target.checked
                            ? [...step.dependsOn, id]
                            : step.dependsOn.filter((d) => d !== id),
                        })
                      }
                    />{" "}
                    {name(id)}
                  </label>
                ))}
              </fieldset>
            )}
            {step.dependsOn.some(
              (id) => !steps.slice(0, i).some((s) => s.serviceId === id)
            ) && (
              <p className="text-destructive">
                Move this service after {step.dependsOn.map(name).join(", ")}.
              </p>
            )}
            <label>
              <input
                type="checkbox"
                checked={!!command}
                onChange={(e) =>
                  patch(i, {
                    command: e.target.checked
                      ? {
                          executable: service.executable,
                          arguments: service.arguments,
                        }
                      : null,
                  })
                }
              />{" "}
              Override command
            </label>
            {command && (
              <>
                <label>
                  Executable
                  <Input
                    value={command.executable}
                    onChange={(e) =>
                      patch(i, {
                        command: { ...command, executable: e.target.value },
                      })
                    }
                  />
                </label>
                <ArgumentEditor
                  id={"profile-" + step.serviceId}
                  label="Arguments"
                  value={command.arguments}
                  onChange={(args) =>
                    patch(i, { command: { ...command, arguments: args } })
                  }
                />
                <p className="text-muted-foreground">
                  Commands are saved as plain text. Keep secrets in service
                  environment variables.
                </p>
              </>
            )}
          </section>
        )
      })}
      <h3 className="font-medium">Repository branches</h3>
      {applicable.length === 0 && (
        <p className="text-muted-foreground">
          No verified repository for the selected services. Branch choices are
          optional.
        </p>
      )}
      {applicable.map((repo) => {
        const target =
          branches.find((b) => b.repository === repo.id)?.target ?? ""
        return (
          <label className="grid min-w-0 gap-1 break-all" key={repo.id}>
            {repo.root}
            <select
              className={field}
              value={target}
              onChange={(e) => branch(repo.id, e.target.value)}
            >
              <option value="">Keep current branch</option>
              {target && !repo.local.some((b) => b.name === target) && (
                <option value={target}>Missing · {target}</option>
              )}
              {repo.local.map((b) => (
                <option key={b.name} value={b.name}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
        )
      })}
      {branches
        .filter((b) => !applicable.some((r) => r.id === b.repository))
        .map((b) => (
          <Button
            variant="outline"
            key={b.repository}
            onClick={() => branch(b.repository, "")}
          >
            Remove unavailable branch · {b.target}
          </Button>
        ))}
    </div>
  )
}

export function RunProfiles({
  projectId,
  services,
  environment,
  disabled,
}: {
  projectId: string
  services: ServiceSummary[]
  environment: Step["environment"]
  disabled: boolean
}) {
  const client = useQueryClient()
  const key = ["projects", projectId, "profiles"]
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => runProfiles({ action: "list", projectId }, signal),
    retry: false,
  })
  const [selected, setSelected] = useState("")
  const [draft, setDraft] = useState<
    Draft & { identity?: Pick<Profile, "id" | "revision"> }
  >()
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")
  const source = useQuery({
    queryKey: ["projects", projectId, "source-control"],
    queryFn: ({ signal }) =>
      sourceControl({ action: "status", projectId }, signal),
    enabled: !!draft,
    retry: false,
    staleTime: 10000,
  })
  const profiles = query.data?.profiles ?? []
  const current = profiles.find((p) => p.id === selected)
  const operation = useMutation({
    retry: false,
    mutationFn: async (input: ProfileRequest) => {
      if (input.action === "run" && current) {
        const branches = current.configuration.branches
        if (branches.length) {
          const state = await sourceControl({
            action: "status",
            projectId,
            refresh: true,
          })
          if (!state.available || state.partial)
            throw new Error(
              "Refresh Source Control before running this profile."
            )
          const changes: string[] = []
          input.review = branches.map(({ repository, target }) => {
            const repo = state.repositories.find((r) => r.id === repository)
            if (!repo || !repo.local.some((b) => b.name === target))
              throw new Error(
                "A saved repository or branch is unavailable. Edit this profile."
              )
            const change = repo.branch !== target
            if (change)
              changes.push(
                repo.root +
                  " · " +
                  (repo.branch ?? "Detached HEAD") +
                  " → " +
                  target
              )
            return {
              repository,
              revision: repo.revision,
              confirmSwitch: change,
            }
          })
          if (
            changes.length &&
            !window.confirm(
              "Switch these working trees before starting " +
                current.name +
                "? Changes affect all services in each repository. Completed switches remain if a later step fails.\n\n" +
                changes.join("\n")
            )
          )
            return null
        }
      }
      return runProfiles(input)
    },
    onMutate: () => {
      setError("")
      setNotice("")
    },
    onSuccess: (result, input) => {
      if (!result) return
      client.setQueryData(key, result)
      if (input.action === "run") {
        const started = result.started.map(
          (id) => services.find((s) => s.id === id)?.name ?? id
        )
        const switched = result.switched.map(
          (id) =>
            source.data?.repositories.find((r) => r.id === id)?.root ??
            current?.configuration.branches.find((b) => b.repository === id)
              ?.target
        )
        setNotice(
          [
            started.length ? "Started · " + started.join(", ") : "",
            switched.length ? "Switched · " + switched.join(", ") : "",
          ]
            .filter(Boolean)
            .join(" · ")
        )
        const failure = result.failure
        if (failure)
          setError(
            [
              services.find((s) => s.id === failure.serviceId)?.name,
              failure.message,
            ]
              .filter(Boolean)
              .join(" · ")
          )
      } else {
        setDraft(undefined)
        setSelected(
          "name" in input
            ? (result.profiles.find((p) => p.name === input.name)?.id ?? "")
            : ""
        )
      }
    },
    onError: (e) => setError(e.message),
    onSettled: (_, __, input) => {
      if (input.action === "run") {
        void client.invalidateQueries({
          queryKey: runtimeKeys.project(projectId),
        })
        void client.invalidateQueries({
          queryKey: ["projects", projectId, "source-control"],
        })
      } else void client.invalidateQueries({ queryKey: key })
    },
  })
  const busy = operation.isPending
  function open(p?: Profile) {
    setError("")
    setNotice("")
    setDraft(
      p
        ? {
            identity: { id: p.id, revision: p.revision },
            name: p.name,
            configuration: p.configuration,
          }
        : {
            name: "",
            configuration: {
              steps: services.slice(0, 32).map((s) => defaults(s, environment)),
              branches: [],
            },
          }
    )
  }
  function save() {
    if (!draft) return
    const { identity, ...content } = draft
    const parsed = profileRequest.safeParse({
      projectId,
      ...content,
      ...identity,
      action: identity ? "update" : "create",
    })
    if (!parsed.success) {
      setError(parsed.error.issues[0].message)
      return
    }
    if (
      draft.configuration.steps.some(
        (s) => !services.some((item) => item.id === s.serviceId)
      )
    ) {
      setError("Remove missing services before saving.")
      return
    }
    operation.mutate(parsed.data)
  }
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        <select
          className={field + " max-w-48"}
          aria-label="Run profile"
          disabled={busy}
          value={current?.id ?? ""}
          onChange={(e) => {
            setSelected(e.target.value)
            setError("")
            setNotice("")
          }}
        >
          <option value="">Run profile</option>
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <Button
          variant="outline"
          size="icon"
          aria-label="New run profile"
          title="New run profile"
          disabled={busy}
          onClick={() => open()}
        >
          <Plus />
        </Button>
        {current && (
          <>
            <Button
              variant="outline"
              size="icon"
              aria-label="Edit run profile"
              title="Edit run profile"
              disabled={busy}
              onClick={() => open(current)}
            >
              <Settings2 />
            </Button>
            <Button
              disabled={busy || disabled}
              onClick={() =>
                operation.mutate({
                  action: "run",
                  projectId,
                  id: current.id,
                  revision: current.revision,
                  review: [],
                })
              }
            >
              <Play />
              {busy ? "Starting…" : "Run profile"}
            </Button>
          </>
        )}
      </div>
      {notice && (
        <p role="status" className="basis-full text-sm break-all">
          {notice}
        </p>
      )}
      {!draft && (error || query.isError) && (
        <p role="alert" className="basis-full text-sm text-destructive">
          {error || query.error?.message}
        </p>
      )}
      <Dialog
        open={!!draft}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setDraft(undefined)
            setError("")
          }
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {draft?.identity ? "Edit run profile" : "New run profile"}
            </DialogTitle>
            <DialogDescription>
              Start enabled services in order using their saved environments. A
              failed step stops the sequence and leaves earlier services
              running.
            </DialogDescription>
          </DialogHeader>
          {draft && (
            <ProfileEditor
              value={draft}
              services={services}
              environment={environment}
              repos={source.data?.repositories ?? []}
              onChange={(value) =>
                setDraft({ ...value, identity: draft.identity })
              }
            />
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            {draft?.identity && (
              <Button
                variant="destructive"
                disabled={busy}
                onClick={() => {
                  if (
                    draft.identity &&
                    window.confirm(
                      "Delete this profile? Services will be kept."
                    )
                  )
                    operation.mutate({
                      action: "delete",
                      projectId,
                      ...draft.identity,
                    })
                }}
              >
                Delete profile
              </Button>
            )}
            <Button
              disabled={busy || !draft?.configuration.steps.length}
              onClick={save}
            >
              Save profile
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
