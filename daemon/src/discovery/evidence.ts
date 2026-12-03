import {
  discoveryLimits,
  type DiscoveryCommand,
  type DiscoveryResult,
} from "../../../lib/contracts/discovery.ts"
import {
  digest,
  type Manifest,
  type ManifestReader,
} from "./manifest-reader.ts"
import { string, version } from "./parsers.ts"

type Technology = DiscoveryResult["technologies"][number]
export type Category = Technology["category"]
export type Manager = NonNullable<
  DiscoveryResult["packageManagers"][number]["manager"]
>
export type Mapping = readonly [name: string, category: Category, id?: string]
export type Detector = (evidence: Evidence) => Promise<void>

export class Evidence {
  readonly technologies: DiscoveryResult["technologies"] = []
  readonly commands: DiscoveryResult["commands"] = []
  readonly packageManagers: DiscoveryResult["packageManagers"] = []
  readonly packages: DiscoveryResult["packages"] = []
  readonly composeServices: DiscoveryResult["composeServices"] = []

  constructor(
    readonly reader: ManifestReader,
    readonly projectId: string,
    readonly serviceId: string | null
  ) {}

  technology(
    mapping: Mapping,
    manifest: Manifest,
    declared?: unknown,
    provenance?: string
  ) {
    if (!manifest || manifest.file.status === "unreadable") return
    const [
      name,
      category,
      id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    ] = mapping
    const item = {
      id,
      name,
      category,
      source: manifest.file.path,
      version: version(declared),
      versionSource: version(declared) ? (provenance ?? null) : null,
      confidence: provenance ? ("declared" as const) : ("inferred" as const),
    }
    if (
      this.technologies.some(
        (entry) =>
          entry.id === id &&
          entry.source === item.source &&
          entry.version === item.version &&
          entry.versionSource === item.versionSource
      )
    )
      return
    if (this.technologies.length >= discoveryLimits.technologies) {
      this.reader.warn("TECHNOLOGY_LIMIT")
      return
    }
    this.technologies.push(item)
  }

  package(manifest: Manifest, name: unknown, declaredVersion?: unknown) {
    const label = string(name, 256)
    if (!label || !/^[\w@./+-]+$/.test(label)) return
    if (this.packages.length >= discoveryLimits.packages) {
      this.reader.warn("PACKAGE_LIMIT")
      return
    }
    this.packages.push({
      name: label,
      version: version(declaredVersion),
      source: manifest.file.path,
      scope: manifest.file.scope,
    })
  }

  composeService(manifest: Manifest, name: string) {
    if (this.composeServices.length >= discoveryLimits.composeServices) {
      this.reader.warn("COMPOSE_SERVICE_LIMIT", manifest.file.path)
      return
    }
    this.composeServices.push({ name, source: manifest.file.path })
  }

  command(
    input: Omit<DiscoveryCommand, "id" | "preview">,
    preview: string | null = null
  ) {
    const id = digest(
      JSON.stringify([
        this.projectId,
        this.serviceId,
        input.category,
        input.source,
        input.cwd,
        input.task,
      ])
    )
    if (this.commands.some((entry) => entry.id === id)) return
    if (this.commands.length >= discoveryLimits.commands) {
      this.reader.warn("COMMAND_LIMIT")
      return
    }
    this.commands.push({ ...input, id, preview })
  }

  declared(
    manifest: Manifest,
    cwd: string,
    name: unknown,
    manager: string | null,
    projectScript: boolean
  ) {
    const task = string(name, 256)
    if (!task || !task.trim()) {
      this.reader.warn("INVALID_COMMAND_DECLARATION", manifest.file.path)
      return
    }
    const invocation =
      projectScript && manager && /^[a-zA-Z0-9_][a-zA-Z0-9_.:@/-]*$/.test(task)
        ? {
            executable: manager,
            args: [manager === "composer" ? "run-script" : "run", task],
          }
        : null
    this.command(
      {
        category: "declared",
        name: task,
        task,
        scope: manifest.file.scope,
        source: manifest.file.path,
        cwd,
        packageManager: manager,
        confidence: "declared",
        fingerprint: manifest.file.fingerprint,
        invocation,
        reason: invocation
          ? null
          : !projectScript
            ? "The entry point requires an installed package."
            : !manager
              ? "Package-manager evidence is ambiguous."
              : "This script name requires manual review.",
      },
      invocation ? [invocation.executable, ...invocation.args].join(" ") : null
    )
  }

  suggested(
    manifest: Manifest,
    executable: string,
    args: string[],
    manager: string | null = null
  ) {
    const cwd = manifest.file.path.includes("/")
      ? manifest.file.path.slice(0, manifest.file.path.lastIndexOf("/"))
      : "."
    const preview = [executable, ...args].join(" ")
    this.command(
      {
        category: "suggested",
        name: preview,
        task: preview,
        scope: manifest.file.scope,
        source: manifest.file.path,
        cwd,
        packageManager: manager,
        confidence: "inferred",
        fingerprint: manifest.file.fingerprint,
        invocation: { executable, args },
        reason: null,
      },
      preview
    )
  }
}

export function useable(manifest: Manifest | null): manifest is Manifest {
  return manifest !== null && manifest.file.status !== "unreadable"
}
