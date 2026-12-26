"use client"

import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { GitBranch, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { sourceControl } from "@/lib/projects/browser-client"
import type { Repository, SourceRequest } from "@/lib/contracts/source-control"

const key = (projectId: string) =>
  ["projects", projectId, "source-control"] as const
function useSource(projectId: string, poll: boolean) {
  return useQuery({
    queryKey: key(projectId),
    queryFn: ({ signal }) =>
      sourceControl({ action: "status", projectId }, signal),
    staleTime: 10000,
    refetchInterval: poll ? 30000 : false,
    retry: false,
  })
}
function branch(repo: Repository) {
  return repo.branch ?? "Detached HEAD · " + repo.head?.slice(0, 8)
}

export function ServiceBranch({
  projectId,
  serviceId,
  standalone = false,
}: {
  projectId: string
  serviceId: string
  standalone?: boolean
}) {
  const query = useSource(projectId, standalone)
  const repo = query.data?.repositories.find((r) =>
    r.services.some((s) => s.id === serviceId)
  )
  if (!repo || query.isError) return null
  return (
    <span
      title={repo.root}
      className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
    >
      <GitBranch className="size-3 shrink-0" />
      <span className="break-all">{branch(repo)}</span>
    </span>
  )
}

function RepositoryRow({
  repo,
  disabled,
  onSwitch,
}: {
  repo: Repository
  disabled: boolean
  onSwitch: (target: string) => void
}) {
  const [target, setTarget] = useState("")
  const blocked =
    disabled || repo.busy || repo.dirty || repo.untracked || !repo.head
  const labels = [
    repo.dirty && "Tracked changes",
    repo.untracked && "Untracked files",
    repo.busy && "Git operation in progress",
    !repo.head && "No commits",
  ].filter(Boolean)
  return (
    <article className="grid min-w-0 gap-2 border-t py-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex min-w-0 items-center gap-2 font-medium">
          <GitBranch className="size-4 shrink-0" />
          <span className="break-all">{branch(repo)}</span>
        </h3>
        <span
          className={
            labels.length
              ? "text-amber-600 dark:text-amber-400"
              : "text-muted-foreground"
          }
        >
          {labels.join(" · ") || "Clean"}
        </span>
      </div>
      <p className="font-mono text-xs break-all text-muted-foreground">
        {repo.root} · {repo.kind}
      </p>
      {repo.upstream && (
        <p className="break-all">
          {repo.upstream} · {repo.ahead} ahead · {repo.behind} behind
        </p>
      )}
      {repo.applications.length > 0 && (
        <p className="break-all">
          Applications · {repo.applications.join(", ")}
        </p>
      )}
      {repo.services.length > 0 && (
        <p className="break-all">
          Services · {repo.services.map((s) => s.name).join(", ")}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <select
          className="max-w-full min-w-0 rounded-md border bg-background px-2 py-1.5 text-sm"
          aria-label={"Local branch for " + repo.root}
          value={target}
          disabled={blocked}
          onChange={(e) => setTarget(e.target.value)}
        >
          <option value="">Select local branch</option>
          {repo.local.map((b) => (
            <option
              key={b.name}
              value={b.name}
              disabled={b.name === repo.branch}
            >
              {b.name}
            </option>
          ))}
        </select>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={blocked || !target}
          onClick={() => {
            if (
              window.confirm(
                "Switch the entire working tree at " +
                  repo.root +
                  " from " +
                  branch(repo) +
                  " to " +
                  target +
                  "? This affects all applications and services in this repository."
              )
            )
              onSwitch(target)
          }}
        >
          Switch branch
        </Button>
      </div>
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">
          Local branches ({repo.local.length}) · Remote-tracking branches (
          {repo.remote.length})
        </summary>
        <p className="mt-2 break-all">
          Local · {repo.local.map((b) => b.name).join(", ") || "None"}
        </p>
        <p className="break-all">
          Remotes · {repo.remotes.join(", ") || "None"}
        </p>
        <p className="break-all">
          Remote-tracking · {repo.remote.join(", ") || "None"}
        </p>
      </details>
    </article>
  )
}

export function SourceControl({ projectId }: { projectId: string }) {
  const client = useQueryClient()
  const query = useSource(projectId, true)
  const mutation = useMutation({
    mutationFn: (input: SourceRequest) => sourceControl(input),
    onMutate: () => client.cancelQueries({ queryKey: key(projectId) }),
    onSuccess: (data) => client.setQueryData(key(projectId), data),
    onSettled: (_data, _error, input) => {
      if (input.action === "switch")
        void client.invalidateQueries({ queryKey: ["projects"] })
    },
    retry: false,
  })
  const busy = query.isFetching || mutation.isPending
  const state = query.data
  return (
    <section
      className="min-w-0 rounded-xl border bg-card px-5"
      aria-label="Source Control"
    >
      <div className="flex items-center justify-between gap-3 py-3">
        <h2 className="font-semibold">Source Control</h2>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() =>
            mutation.mutate({ action: "status", projectId, refresh: true })
          }
        >
          <RefreshCw className={busy ? "animate-spin" : ""} />
          Refresh
        </Button>
      </div>
      {query.isPending && (
        <p role="status" className="pb-4 text-sm">
          Checking local repositories…
        </p>
      )}
      {(mutation.error || query.error) && (
        <p role="alert" className="pb-4 text-sm text-destructive">
          {(mutation.error ?? query.error)?.message}
        </p>
      )}
      {state && !state.available && (
        <p className="pb-4 text-sm">
          Git is unavailable. Services can still run.
        </p>
      )}
      {state?.partial && (
        <p className="pb-4 text-sm">
          Some repository information is unavailable. Switching is disabled
          until a complete refresh.
        </p>
      )}
      {state?.available && !state.partial && !state.repositories.length && (
        <p className="pb-4 text-sm text-muted-foreground">
          No Git working trees found.
        </p>
      )}
      {state?.repositories.map((repo) => (
        <RepositoryRow
          key={repo.id + repo.revision}
          repo={repo}
          disabled={busy || state.partial || query.isError}
          onSwitch={(target) =>
            mutation.mutate({
              action: "switch",
              projectId,
              repository: repo.id,
              revision: repo.revision,
              target,
              confirmed: true,
            })
          }
        />
      ))}
    </section>
  )
}
