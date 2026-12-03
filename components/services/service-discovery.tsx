"use client"

import { useQuery } from "@tanstack/react-query"
import { Code2, Copy, FileCode2, RefreshCw } from "lucide-react"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type {
  DiscoveryCommand,
  DiscoveryResult,
} from "@/lib/contracts/discovery"
import {
  discoveryKey,
  fetchDiscovery,
} from "@/lib/services/discovery-browser-client"
import { ServiceApiError } from "@/lib/services/browser-client"

const categories = ["all", "configured", "declared", "suggested"] as const
const categoryLabels: Record<string, string> = {
  language: "Language",
  framework: "Framework",
  runtime: "Runtime",
  "package-manager": "Package manager",
  library: "Library",
  data: "Data and ORM",
  tooling: "Development tooling",
  container: "Container tooling",
}
const compare = new Intl.Collator(undefined, { numeric: true })
const warningLabels: Record<string, string> = {
  MANIFEST_NOT_INSPECTED: "A recognized file could not be inspected.",
  MANIFEST_SIZE_LIMIT: "A manifest exceeded the read limit.",
  MALFORMED_MANIFEST: "A manifest could not be parsed safely.",
  PACKAGE_MANAGER_CONFLICT:
    "Package-manager evidence is conflicting or unsupported.",
  INVALID_COMMAND_DECLARATION:
    "One or more command declarations were invalid or too long.",
  DIRECTORY_ENTRY_LIMIT:
    "The directory entry limit prevented project-file enumeration.",
  DIRECTORY_NOT_INSPECTED: "The directory entries could not be inspected.",
  ANCESTOR_LIMIT: "Workspace discovery reached its parent directory limit.",
  MULTIPLE_DOTNET_TARGETS:
    "Multiple .NET targets were found. Select a target in the project before using CLI commands.",
}
const fileLabels = {
  parsed: "Parsed",
  presence: "Presence only",
  unreadable: "Unavailable",
  malformed: "Malformed",
} as const
const warningsDisplayedByFile = new Set([
  "MANIFEST_NOT_INSPECTED",
  "MANIFEST_SIZE_LIMIT",
  "MALFORMED_MANIFEST",
])
const label = (value: string) => value.charAt(0).toUpperCase() + value.slice(1)
const scopeLabel = (value: "service" | "workspace") =>
  value === "service" ? "Service" : "Workspace"

function CommandList({ commands }: { commands: DiscoveryCommand[] }) {
  const [filter, setFilter] = useState<(typeof categories)[number]>("all")
  const [search, setSearch] = useState("")
  const [copyStatus, setCopyStatus] = useState("")
  const needle = search.trim().toLowerCase()
  const filtered = commands.filter(
    (command) =>
      (filter === "all" || filter === command.category) &&
      [
        command.name,
        command.category,
        command.preview,
        command.source,
        command.cwd,
      ].some((value) => value?.toLowerCase().includes(needle))
  )
  async function copy(command: DiscoveryCommand) {
    if (!command.preview) return
    try {
      await navigator.clipboard.writeText(command.preview)
      setCopyStatus("Command copied.")
    } catch {
      setCopyStatus(
        "Could not copy the command. You can select its preview and copy it manually."
      )
    }
  }
  return (
    <section
      className="grid min-w-0 gap-3 border-t pt-5"
      aria-labelledby="discovery-commands"
    >
      <h3 id="discovery-commands" className="font-medium">
        Available Commands
      </h3>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Input
          type="search"
          className="w-full sm:w-64"
          aria-label="Search commands"
          placeholder="Search commands"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <div
          role="group"
          aria-label="Command classification"
          className="flex flex-wrap gap-1"
        >
          {categories.map((category) => (
            <Button
              key={category}
              size="sm"
              variant={filter === category ? "secondary" : "ghost"}
              type="button"
              aria-pressed={filter === category}
              onClick={() => setFilter(category)}
            >
              {label(category)}
            </Button>
          ))}
        </div>
      </div>
      {filtered.length === 0 && (
        <p className="text-sm text-muted-foreground">No matching commands.</p>
      )}
      <ul className="min-w-0 divide-y">
        {filtered.map((command) => (
          <li
            key={command.id}
            className="flex min-w-0 flex-wrap items-start justify-between gap-2 py-2"
            data-discovery-command={command.category}
          >
            <div className="grid min-w-0 flex-1 gap-1 [overflow-wrap:anywhere]">
              <p className="text-sm font-medium">
                <bdi>{command.name}</bdi>{" "}
                <span className="text-xs font-normal text-muted-foreground">
                  {label(command.category)}
                </span>
              </p>
              {command.preview && command.preview !== command.name && (
                <code className="text-xs select-text">
                  <bdi>{command.preview}</bdi>
                </code>
              )}
              <p className="text-xs text-muted-foreground">
                {scopeLabel(command.scope)} · Directory{" "}
                <bdi className="font-mono">{command.cwd}</bdi>
                {command.source && (
                  <>
                    {" "}
                    · Source <bdi className="font-mono">{command.source}</bdi>
                  </>
                )}
              </p>
              {command.reason && (
                <p className="text-xs text-muted-foreground">
                  {command.reason}
                </p>
              )}
            </div>
            {command.preview && (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={"Copy " + command.name}
                onClick={() => void copy(command)}
              >
                <Copy />
              </Button>
            )}
          </li>
        ))}
      </ul>
      <p
        role="status"
        className={copyStatus ? "text-xs text-muted-foreground" : "sr-only"}
      >
        {copyStatus}
      </p>
    </section>
  )
}

function TechnologyEvidence({ result }: { result: DiscoveryResult }) {
  const order = Object.keys(categoryLabels)
  const technologies = result.technologies.toSorted(
    (a, b) =>
      order.indexOf(a.category) - order.indexOf(b.category) ||
      compare.compare(a.name, b.name) ||
      compare.compare(a.source, b.source)
  )
  return (
    <>
      {result.status === "unknown" && (
        <p className="text-sm text-muted-foreground">
          No supported stack was found in this service directory.
        </p>
      )}
      {result.status === "partial" && (
        <p className="text-sm text-muted-foreground">
          Discovery returned partial results. Review the evidence warnings
          below.
        </p>
      )}
      {result.warnings.length > 0 && (
        <ul
          className="grid gap-1 text-sm [overflow-wrap:anywhere] text-muted-foreground"
          aria-label="Discovery warnings"
        >
          {result.warnings.map(({ code, source }) => (
            <li key={code + "/" + source}>
              {warningLabels[code] ?? "A discovery limit was reached."}
              {source && (
                <>
                  {" "}
                  <bdi className="font-mono">{source}</bdi>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {result.packageManagers.map((item) => (
        <div key={item.cwd} className="text-sm [overflow-wrap:anywhere]">
          <span className="font-medium">Package manager</span>{" "}
          {item.manager ?? "Ambiguous"}{" "}
          {item.version && <> · Declared {item.version}</>}
          {item.status === "assumed" && <> · Assumed default</>}
          {" · "}
          <bdi className="font-mono">{item.cwd}</bdi>
          {item.status === "ambiguous" && item.evidence.length > 0 && (
            <ul className="mt-1 pl-4 text-xs text-muted-foreground">
              {item.evidence.map((entry) => (
                <li key={entry.source + entry.kind}>
                  {entry.manager} · {label(entry.kind)} ·{" "}
                  <bdi>{entry.source}</bdi>
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
      {technologies.length > 0 && (
        <ul className="grid min-w-0 gap-x-5 gap-y-3 sm:grid-cols-2 xl:grid-cols-3">
          {technologies.map((entry, index) => (
            <li
              key={entry.id + "/" + index}
              className="flex min-w-0 gap-2 text-sm [overflow-wrap:anywhere]"
            >
              <Code2
                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <p className="font-medium">
                  {entry.name}
                  {entry.version && (
                    <>
                      {" "}
                      <bdi>{entry.version}</bdi>
                    </>
                  )}
                </p>
                <p className="text-xs text-muted-foreground">
                  {categoryLabels[entry.category]} · {label(entry.confidence)}
                  {entry.versionSource && <> · {entry.versionSource}</>}
                </p>
                <p className="font-mono text-xs text-muted-foreground">
                  <bdi>{entry.source}</bdi>
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

export function ServiceDiscovery({
  projectId,
  serviceId,
  projectRevision,
  serviceRevision,
  refreshConfiguration,
}: {
  projectId: string
  serviceId: string
  projectRevision: string
  serviceRevision: string
  refreshConfiguration: () => Promise<unknown>
}) {
  const [rescanning, setRescanning] = useState(false)
  const query = useQuery({
    queryKey: discoveryKey(
      projectId,
      serviceId,
      projectRevision,
      serviceRevision
    ),
    queryFn: ({ signal }) =>
      fetchDiscovery(
        projectId,
        serviceId,
        projectRevision,
        serviceRevision,
        signal
      ),
    staleTime: 0,
    gcTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const errorCode =
    query.error instanceof ServiceApiError ? query.error.code : undefined
  const stale = errorCode === "STALE_DISCOVERY"
  const result =
    stale || errorCode === "PROJECT_ROOT_CHANGED" ? undefined : query.data
  async function rescan() {
    if (rescanning || query.isFetching) return
    setRescanning(true)
    try {
      if (stale) await refreshConfiguration()
      else await query.refetch()
    } finally {
      setRescanning(false)
    }
  }
  const pending = rescanning || query.isFetching
  return (
    <>
      <section
        className="grid min-w-0 gap-3 border-t pt-5"
        aria-labelledby="discovery-stack"
        aria-busy={pending}
      >
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <h3 id="discovery-stack" className="font-medium">
            Technology Stack
          </h3>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => void rescan()}
          >
            <RefreshCw className={pending ? "animate-spin" : undefined} />
            {pending ? "Scanning…" : "Rescan"}
          </Button>
        </div>
        {query.isPending && (
          <p role="status" className="text-sm text-muted-foreground">
            Scanning service manifests…
          </p>
        )}
        {query.isError && (
          <p role="alert" className="text-sm text-destructive">
            {query.error instanceof ServiceApiError
              ? query.error.message
              : "Could not scan the service. Try Rescan."}
            {result && " Results below are from the last successful scan."}
          </p>
        )}
        {result && (
          <>
            <p className="text-xs text-muted-foreground">
              Last successful scan{" "}
              <time dateTime={result.scannedAt}>
                {new Date(result.scannedAt).toLocaleString()}
              </time>
            </p>
            <TechnologyEvidence result={result} />
          </>
        )}
      </section>
      {result && (
        <>
          <CommandList commands={result.commands} />
          <section
            className="grid min-w-0 gap-3 border-t pt-5"
            aria-labelledby="discovery-files"
          >
            <h3 id="discovery-files" className="font-medium">
              Detected Files
            </h3>
            {result.files.length === 0 && (
              <p className="text-sm text-muted-foreground">
                No recognized files were found.
              </p>
            )}
            <ul className="min-w-0 divide-y">
              {result.files.map((file) => (
                <li
                  key={file.path}
                  className="flex min-w-0 gap-2 py-2 text-sm [overflow-wrap:anywhere]"
                >
                  <FileCode2
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <p className="font-mono">
                      <bdi>{file.path}</bdi>
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {file.type} · {scopeLabel(file.scope)} ·{" "}
                      {fileLabels[file.status]}
                    </p>
                    {result.packages
                      .filter(({ source }) => source === file.path)
                      .map(({ name, version }) => (
                        <p key={name} className="text-xs text-muted-foreground">
                          Package <bdi>{name}</bdi>
                          {version && (
                            <>
                              {" "}
                              · Declared <bdi>{version}</bdi>
                            </>
                          )}
                        </p>
                      ))}
                    {result.composeServices
                      .filter(({ source }) => source === file.path)
                      .map(({ name }) => (
                        <p key={name} className="text-xs text-muted-foreground">
                          Compose service <bdi>{name}</bdi>
                        </p>
                      ))}
                    {result.warnings
                      .filter(
                        ({ code, source }) =>
                          source === file.path &&
                          warningsDisplayedByFile.has(code)
                      )
                      .map(({ code }) => (
                        <p key={code} className="text-xs text-muted-foreground">
                          {warningLabels[code]}
                        </p>
                      ))}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </>
  )
}
