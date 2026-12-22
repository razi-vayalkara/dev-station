import path from "node:path"
import { parseEnv } from "node:util"
import { parse, record } from "./parsers.ts"
import { lstat } from "node:fs/promises"
import type { WorkspaceEnvironment } from "../../../lib/contracts/workspace-environment.ts"
import type { WorkspacePreview } from "../../../lib/contracts/workspace-import.ts"
import { resolveExecutable } from "../process/executable.ts"
import { ProcessControlError } from "../process/errors.ts"
import type { ManifestReader } from "./manifest-reader.ts"

type App = WorkspacePreview["applications"][number]
type Tool = WorkspaceEnvironment["tools"][number]
const names = new Map(
  Object.entries({
    node: "node",
    python: "python",
    rust: "rustc",
    "dotnet-sdk": "dotnet",
    dotnet: "dotnet",
    go: "go",
    java: "java",
    flutter: "flutter",
    dart: "dart",
    docker: "docker",
    "docker-compose": "docker",
    php: "php",
    ruby: "ruby",
    maven: "mvn",
    gradle: "gradle",
    cargo: "cargo",
    bun: "bun",
  })
)
const defaults = new Map(
  Object.entries({
    nextjs: 3000,
    vite: 5173,
    nuxt: 3000,
    angular: 4200,
    astro: 4321,
    django: 8000,
    flask: 5000,
    fastapi: 8000,
    rails: 3000,
    "spring-boot": 8080,
  })
)

async function inspectTool(
  name: string,
  signal?: AbortSignal
): Promise<Pick<Tool, "installed" | "state">> {
  try {
    const tool = await resolveExecutable(name, process.env, signal)
    const installed =
      name === "node" && !path.relative(tool.resolvedPath, process.execPath)
        ? process.versions.node
        : null
    return { installed, state: "available" }
  } catch (error) {
    signal?.throwIfAborted()
    return {
      installed: null,
      state:
        error instanceof ProcessControlError &&
        error.code === "EXECUTABLE_NOT_FOUND"
          ? "missing"
          : "unsupported",
    }
  }
}

export function toolCache(signal?: AbortSignal) {
  const cache = new Map<string, ReturnType<typeof inspectTool>>()
  return (name: string) => {
    if (!cache.has(name)) cache.set(name, inspectTool(name, signal))
    return cache.get(name)!
  }
}

// Leave compound ranges, aliases and prereleases unverified.
export function incompatible(installed: string, requirement: string) {
  const match = /^(>=|<=|>|<|=|\^|~)?v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(
    requirement
  )
  if (!match) return false
  const actual = installed.split(".").map(Number)
  const wanted = match.slice(2).map((n) => Number(n ?? 0))
  const delta = actual.map((v, i) => v - wanted[i]).find(Boolean) ?? 0
  switch (match[1]) {
    case ">=":
      return delta < 0
    case "<=":
      return delta > 0 && match[4] !== undefined
    case ">":
      return delta <= 0
    case "<":
      return delta >= 0
    case "^":
      return delta < 0 || actual[0] !== wanted[0]
    case "~":
      return (
        delta < 0 ||
        actual[0] !== wanted[0] ||
        (match[3] !== undefined && actual[1] !== wanted[1])
      )
    default:
      return match
        .slice(2)
        .some((n, i) => n !== undefined && actual[i] !== Number(n))
  }
}

export async function inspectEnvironment(
  reader: ManifestReader,
  app: App,
  lookup: ReturnType<typeof toolCache>
) {
  const result: WorkspaceEnvironment = {
    files: [],
    keys: [],
    ports: [],
    dependencies: [],
    tools: [],
    infrastructure: [],
  }
  const requirements = new Map<string, Set<string>>()
  function requireTool(name?: string, version?: string | null) {
    if (!name || !/^[a-z][\w-]{0,31}$/.test(name)) return
    if (!requirements.has(name)) requirements.set(name, new Set())
    if (version) requirements.get(name)!.add(version)
  }
  if (app.repositoryId) requireTool("git")
  for (const t of app.technologies) requireTool(names.get(t.id), t.version)
  for (const c of app.commands) requireTool(c.invocation?.executable)
  for (const f of [".tool-versions", ".sdkmanrc"]) {
    const content = (await reader.readWorkspaceFile(f))?.content
    for (const m of content?.matchAll(
      /^(nodejs|python|java|gradle|golang|rust|ruby|dart|flutter)[ =\t]+([\w.+-]{1,80})[ \t]*\r?$/gm
    ) ?? [])
      requireTool(
        m[1] === "nodejs" ? "node" : m[1] === "golang" ? "go" : names.get(m[1]),
        m[2]
      )
  }
  for (const [name, versions] of requirements) {
    const tool = await lookup(name)
    const ranges = [...versions].slice(0, 16)
    result.tools.push({
      name,
      ...tool,
      requirements: ranges,
      state:
        tool.installed && ranges.some((r) => incompatible(tool.installed!, r))
          ? "incompatible"
          : tool.state,
    })
  }
  function port(
    value: string | number,
    source: string,
    kind: WorkspaceEnvironment["ports"][number]["kind"] = "configured"
  ) {
    const n = Number(value)
    if (
      n > 0 &&
      n <= 65535 &&
      result.ports.length < 32 &&
      !result.ports.some((p) => p.port === n && p.source === source)
    )
      result.ports.push({ port: n, source, kind, conflict: false })
  }
  const keys = new Set<string>()
  for (const f of [
    ".env",
    ".env.local",
    ".env.development",
    ".env.development.local",
    ".env.production",
    ".env.example",
    ".env.sample",
  ]) {
    const file = await reader.readWorkspaceFile(f)
    if (!file) continue
    result.files.push(f)
    file.file.fingerprint = null
    for (const [key, value] of Object.entries(parseEnv(file.content ?? ""))) {
      if (value === undefined || !/^[A-Za-z_]\w{0,127}$/.test(key)) continue
      if (keys.size < 128) keys.add(key)
      if (
        /^\d{1,5}$/.test(value) &&
        /^(?:PORT|SERVER_PORT|HTTP_PORT|APP_PORT)$/.test(key)
      )
        port(value, f, /example|sample/.test(f) ? "example" : "configured")
    }
  }
  result.keys = [...keys].sort()
  const pkg = (
    await reader.read(reader.service, "package.json", "Node package", true)
  )?.content
  async function dependency(directory: string, roots = [reader.service]) {
    let state: WorkspaceEnvironment["dependencies"][number]["state"] = "missing"
    for (const root of roots) {
      try {
        const info = await lstat(path.join(root, directory))
        state =
          info.isDirectory() && !info.isSymbolicLink() ? "present" : "unknown"
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          state = "unknown"
      }
    }
    result.dependencies.push({ directory, state })
  }
  if (pkg) {
    let data
    try {
      data = JSON.parse(pkg)
    } catch {
      data = null
    }
    if (data?.dependencies || data?.devDependencies)
      await dependency("node_modules", [
        reader.service,
        ...reader.files
          .filter(
            (f) => f.scope === "workspace" && f.path.endsWith("package.json")
          )
          .map((f) => path.dirname(path.join(reader.root, f.path))),
      ])
    for (const script of Object.values(data?.scripts ?? {}))
      if (typeof script === "string")
        for (const m of script.matchAll(
          /(?:^|\s)(?:--port[ =]|-p |PORT=)(\d{1,5})\b/g
        ))
          port(m[1], "package.json")
  }
  if (requirements.has("composer")) await dependency("vendor")
  if (requirements.has("python")) await dependency(".venv")
  if (requirements.has("flutter") || requirements.has("dart"))
    await dependency(".dart_tool")
  const infra = new Set<string>()
  for (const f of reader.files.filter((f) => f.scope === "service")) {
    const name = path.basename(f.path)
    if (/^(?:docker-)?compose\.ya?ml$/i.test(name)) {
      const manifest = await reader.read(reader.service, name, f.type, true)
      if (f.status !== "parsed") continue
      const data = parse(reader, manifest, "yaml")
      for (const definition of Object.values(record(data?.services))) {
        const service = record(definition)
        if (typeof service.image === "string") {
          const image =
            /(?:^|\/)(postgres|redis|mysql|mariadb|mongo|rabbitmq|kafka)(?:[:@]|$)/.exec(
              service.image
            )
          if (image) infra.add(image[1])
        }
        if (!Array.isArray(service.ports)) continue
        for (const binding of service.ports) {
          const published =
            typeof binding === "string"
              ? /(?:^|:)(\d{1,5}):\d{1,5}(?:\/(?:tcp|udp))?$/.exec(binding)?.[1]
              : record(binding).published
          if (
            (typeof published === "number" || typeof published === "string") &&
            /^\d{1,5}$/.test(String(published))
          )
            port(published, name)
        }
      }
    }
  }
  result.infrastructure = [...infra]
  for (const f of [
    "Properties/launchSettings.json",
    "application.properties",
    ...reader.files
      .filter(
        (f) =>
          f.scope === "service" &&
          /^(vite|nuxt|astro|next)\.config\./.test(path.basename(f.path))
      )
      .map((f) => path.basename(f.path)),
  ]) {
    const body = (await reader.readWorkspaceFile(f))?.content ?? ""
    for (const m of body.matchAll(
      /(?:\bport\s*:|server\.port\s*=|https?:\/\/localhost:)[ \t]*(\d{1,5})\b/g
    ))
      port(m[1], f)
  }
  if (!result.ports.some((p) => p.kind === "configured")) {
    for (const t of app.technologies) {
      const n = defaults.get(t.id)
      if (n) {
        port(n, t.name, "default")
        break
      }
    }
  }
  return result
}

export function markConflicts(apps: App[]) {
  const seen = new Map<number, Set<App>>()
  for (const app of apps)
    for (const p of app.environment?.ports ?? []) {
      if (p.kind === "example") continue
      if (!seen.has(p.port)) seen.set(p.port, new Set())
      seen.get(p.port)!.add(app)
    }
  for (const app of apps)
    for (const p of app.environment?.ports ?? [])
      p.conflict = p.kind !== "example" && (seen.get(p.port)?.size ?? 0) > 1
}
