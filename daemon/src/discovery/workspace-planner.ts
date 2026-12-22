import { randomUUID } from "node:crypto"
import path from "node:path"
import {
  DISCOVERY_RESPONSE_BYTES,
  discoveryLimits,
} from "../../../lib/contracts/discovery.ts"
import { serviceCreateSchema } from "../../../lib/contracts/services.ts"
import {
  workspacePreviewSchema,
  type WorkspacePreview,
} from "../../../lib/contracts/workspace-import.ts"
import { detectors } from "./detector-registry.ts"
import { Evidence } from "./evidence.ts"
import { digest, inside, ManifestReader } from "./manifest-reader.ts"
import { workspaceCommands } from "./workspace-commands.ts"
import {
  inspectEnvironment,
  markConflicts,
  toolCache,
} from "./workspace-environment.ts"
import { scanWorkspace } from "./workspace-scanner.ts"
import { FilesystemError } from "../services/filesystem.ts"

type Application = WorkspacePreview["applications"][number]
function title(value: string) {
  return (
    value
      .replace(/[-_]+/g, " ")
      .replace(/(^|\s)\S/g, (s) => s.toUpperCase())
      .trim()
      .slice(0, 100) || "Workspace"
  )
}
const backend = new Set([
  "nestjs",
  "express",
  "hono",
  "koa",
  "fastify",
  "django",
  "flask",
  "fastapi",
  "rails",
  "laravel",
  "asp-net-core",
  "spring-boot",
  "go",
])
const frontend = new Set([
  "nextjs",
  "vite",
  "react",
  "react-native",
  "expo",
  "angular",
  "nuxt",
  "sveltekit",
  "astro",
  "vue",
  "flutter",
  "streamlit",
])

let active = 0
export async function planWorkspace(
  input: unknown,
  signal?: AbortSignal
): Promise<WorkspacePreview> {
  signal?.throwIfAborted()
  if (active >= 2) throw new Error("Workspace planning capacity reached")
  active++
  try {
    const inventory = await scanWorkspace(input, signal)
    const { rootPath, warnings } = inventory
    const deadline = AbortSignal.timeout(20000)
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline
    const check = () => stop.throwIfAborted()
    const reader = new ManifestReader(rootPath, rootPath)
    const identity = await reader.verifyServiceDirectory()
    const repositories = inventory.repositories.map((r) => ({
      id: randomUUID(),
      rootPath: r.rootPath,
      kind:
        r.marker === "directory" ? ("standard" as const) : ("unknown" as const),
      branch: null,
    }))
    const preview: WorkspacePreview = {
      rootPath,
      scanId: randomUUID(),
      revision: "0".repeat(64),
      name: title(path.basename(rootPath)),
      warnings,
      repositories,
      applications: [],
      structure: inventory.structure,
      status: inventory.status,
    }
    const fingerprints = [digest(JSON.stringify([identity, inventory]))]
    function warn(code: string, source: string | null) {
      preview.status = "partial"
      if (
        warnings.length < discoveryLimits.warnings &&
        !warnings.some((w) => w.code === code && w.source === source)
      )
        warnings.push({ code, source })
    }
    const lookup = toolCache(stop)
    const names = new Set<string>()
    let size = Buffer.byteLength(JSON.stringify(preview))
    for (const candidate of inventory.candidates) {
      const { directory, repository, markers, documentation } = candidate
      const absolute = path.join(rootPath, directory)
      const boundary =
        repository && inside(rootPath, repository) ? repository : rootPath
      const local = new ManifestReader(
        rootPath,
        absolute,
        check,
        stop,
        boundary
      )
      const evidence = new Evidence(local, "workspace", null)
      try {
        check()
        const before = await local.verifyServiceDirectory()
        if (!documentation) {
          for (const marker of markers)
            if (
              /^(?:pom\.xml|build\.gradle(?:\.kts)?|[\w.-]+\.[cf]sproj)$/i.test(
                marker
              )
            )
              await local.readWorkspaceFile(marker)
          for (const detect of detectors) {
            check()
            await detect(evidence)
          }
        }
        const { commands, preferred } = documentation
          ? {
              commands: [],
              preferred: new Map<string, Application["commands"][number]>(),
            }
          : await workspaceCommands(evidence, markers)
        if (before !== (await local.verifyServiceDirectory())) {
          warn("DIRECTORY_CHANGED", directory)
          continue
        }
        check()
        for (const warning of local.warnings)
          warn(warning.code, warning.source ?? directory)
        const technologies = evidence.technologies.filter(
          (t) => path.posix.dirname(t.source) === directory
        )
        const ids = technologies.map((t) => t.id)
        const isBackend = ids.some((id) => backend.has(id))
        const isFrontend = ids.some((id) => frontend.has(id))
        const name = title(path.basename(absolute))
        const suggestions: Application["suggestions"] = []
        if (!local.warnings.length) {
          for (const [role, command] of preferred) {
            if (!command.invocation) continue
            const base = role === "main" ? name : name + " " + title(role)
            let label = base
            for (let i = 2; names.has(label.toLowerCase()); i++)
              label = base + " " + i
            const configuration = serviceCreateSchema.safeParse({
              name: label,
              category:
                role !== "main"
                  ? "WORKER"
                  : isBackend
                    ? "BACKEND"
                    : isFrontend
                      ? "FRONTEND"
                      : "CUSTOM",
              workingDirectory: absolute,
              executable: command.invocation.executable,
              arguments: command.invocation.args,
            })
            if (!configuration.success) {
              warn("INVALID_SERVICE_CONFIGURATION", directory)
              continue
            }
            names.add(label.toLowerCase())
            suggestions.push({
              id: randomUUID(),
              commandId: command.id,
              configuration: configuration.data,
            })
          }
        }
        const kind = documentation
          ? "documentation"
          : local.warnings.length
            ? "uncertain"
            : suggestions.length
              ? "application"
              : ids.includes("docker-compose") || ids.includes("docker")
                ? "infrastructure"
                : evidence.packages.some((p) => p.scope === "service") &&
                    !commands.some(
                      (c) => c.mode === "service" || c.purpose === "development"
                    )
                  ? "library"
                  : markers.every((m) =>
                        /^(?:settings\.gradle(?:\.kts)?|pnpm-workspace\.yaml|go\.work)$/i.test(
                          m
                        )
                      )
                    ? "configuration"
                    : "uncertain"
        const app: Application = {
          id: randomUUID(),
          directory,
          name,
          kind,
          confidence: kind === "uncertain" ? "ambiguous" : "inferred",
          repositoryId:
            repositories.find((r) => r.rootPath === repository)?.id ?? null,
          technologies,
          packageManagers: evidence.packageManagers,
          commands,
          suggestions,
        }
        if (!documentation) {
          app.environment = await inspectEnvironment(local, app, lookup)
          for (const warning of local.warnings)
            warn(warning.code, warning.source ?? directory)
          if (before !== (await local.verifyServiceDirectory()))
            throw new Error("Directory changed")
          app.configurationRevision = digest(
            JSON.stringify([
              local.files.filter((f) => !f.path.endsWith("package.json")),
              technologies,
              app.environment,
            ])
          )
        }
        fingerprints.push(
          digest(
            JSON.stringify([
              directory,
              before,
              local.files,
              commands,
              app.configurationRevision,
            ])
          )
        )
        size += Buffer.byteLength(JSON.stringify(app)) + 1
        if (size > DISCOVERY_RESPONSE_BYTES - 1024) {
          warn("RESPONSE_LIMIT", directory)
          break
        }
        preview.applications.push(app)
      } catch (error) {
        signal?.throwIfAborted()
        if (deadline.aborted) {
          warn("SCAN_TIMEOUT", directory)
          break
        }
        if (
          error instanceof FilesystemError &&
          error.code === "PROJECT_ROOT_CHANGED"
        )
          throw error
        warn("CANDIDATE_NOT_INSPECTED", directory)
      }
    }
    signal?.throwIfAborted()
    if (identity !== (await reader.verifyServiceDirectory()))
      throw new FilesystemError(
        "PROJECT_ROOT_CHANGED",
        "Workspace root changed during planning."
      )
    preview.revision = digest(JSON.stringify(fingerprints))
    while (
      Buffer.byteLength(JSON.stringify(preview)) >
      DISCOVERY_RESPONSE_BYTES - 1024
    ) {
      warn("RESPONSE_LIMIT", null)
      if (preview.applications.length) preview.applications.pop()
      else if (preview.repositories.length) preview.repositories.pop()
      else if (warnings.length > 1) warnings.pop()
      else throw new Error("Workspace exceeds preview limit")
    }
    markConflicts(preview.applications)
    return workspacePreviewSchema.parse(preview)
  } finally {
    active--
  }
}
