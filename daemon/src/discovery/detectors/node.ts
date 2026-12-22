import path from "node:path"
import {
  useable,
  type Detector,
  type Evidence,
  type Manager,
  type Mapping,
} from "../evidence.ts"
import { MAX_PARENTS, type Manifest } from "../manifest-reader.ts"
import { parse, plain, record, string, version } from "../parsers.ts"
import type { DiscoveryResult } from "../../../../lib/contracts/discovery.ts"

const node: Mapping = ["Node.js", "runtime", "node"]
const js: Mapping = ["JavaScript", "language"]
const ts: Mapping = ["TypeScript", "language"]
const bun: Mapping = ["Bun", "runtime"]
const dependencies: Record<string, Mapping> = {
  typescript: ts,
  react: ["React", "library"],
  "react-native": ["React Native", "framework"],
  expo: ["Expo", "framework"],
  next: ["Next.js", "framework", "nextjs"],
  vue: ["Vue", "framework"],
  nuxt: ["Nuxt", "framework"],
  "@angular/core": ["Angular", "framework"],
  svelte: ["Svelte", "framework"],
  "@sveltejs/kit": ["SvelteKit", "framework"],
  vite: ["Vite", "tooling"],
  astro: ["Astro", "framework"],
  "@remix-run/react": ["Remix", "framework"],
  "@remix-run/node": ["Remix", "framework"],
  express: ["Express", "framework"],
  "@nestjs/core": ["NestJS", "framework"],
  hono: ["Hono", "framework"],
  fastify: ["Fastify", "framework"],
  koa: ["Koa", "framework"],
  prisma: ["Prisma", "data"],
  "@prisma/client": ["Prisma", "data"],
  "drizzle-orm": ["Drizzle", "data"],
  typeorm: ["TypeORM", "data"],
  sequelize: ["Sequelize", "data"],
  mongoose: ["Mongoose", "data"],
  tailwindcss: ["Tailwind CSS", "tooling"],
  sass: ["Sass", "tooling"],
  vitest: ["Vitest", "tooling"],
  jest: ["Jest", "tooling"],
  playwright: ["Playwright", "tooling"],
  "@playwright/test": ["Playwright", "tooling"],
  eslint: ["ESLint", "tooling"],
  prettier: ["Prettier", "tooling"],
}

const configurations: Record<string, Mapping[]> = {
  "tsconfig.json": [ts],
  "jsconfig.json": [js],
  "angular.json": [["Angular", "framework"]],
  "nest-cli.json": [["NestJS", "framework"]],
}
for (const [name, mapping] of Object.entries({
  next: dependencies.next,
  vite: dependencies.vite,
  nuxt: dependencies.nuxt,
  astro: dependencies.astro,
  svelte: dependencies.svelte,
})) {
  for (const extension of ["js", "mjs", "cjs", "ts", "mts"]) {
    if (name === "next" && extension === "mts") continue
    configurations[name + ".config." + extension] = [
      mapping,
      ...(extension.endsWith("ts") ? [ts] : []),
    ]
  }
}

const locks = [
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
] as const

type ManagerEvidence =
  DiscoveryResult["packageManagers"][number]["evidence"][number]
type Package = {
  directory: string
  manifest: Manifest | null
  data: Record<string, unknown> | null
  workspace: Manifest | null
  patterns: unknown[]
  evidence: ManagerEvidence[]
  managerVersion: string | null
  invalidDeclaration: boolean
}

function workspacePattern(pattern: unknown) {
  if (typeof pattern !== "string" || pattern.length > 256) return null
  const parts = pattern.replace(/^\.\//, "").replace(/\/$/, "").split("/")
  if (
    parts.length > MAX_PARENTS ||
    parts.some(
      (part) =>
        !/^[\w.*@ -]+$/.test(part) ||
        part === "." ||
        part === ".." ||
        (part !== "**" && part.indexOf("*") !== part.lastIndexOf("*"))
    )
  )
    return null
  return parts
}

function matchesWorkspace(parts: string[], components: string[]) {
  function match(patternIndex: number, componentIndex: number): boolean {
    const part = parts[patternIndex]
    if (part === undefined) return componentIndex === components.length
    if (part === "**")
      return (
        match(patternIndex + 1, componentIndex) ||
        (componentIndex < components.length &&
          match(patternIndex, componentIndex + 1))
      )
    if (componentIndex === components.length) return false
    const expression = part
      .split("*")
      .map((chunk) => chunk.replace(/\./g, "\\."))
      .join("[^/]*")
    return (
      new RegExp(
        "^" + expression + "$",
        process.platform === "win32" ? "i" : ""
      ).test(components[componentIndex]) &&
      match(patternIndex + 1, componentIndex + 1)
    )
  }
  return match(0, 0)
}

function owns(patterns: unknown[], relative: string) {
  if (!patterns.length || patterns.length > 128) return false
  const components = relative.split(path.sep)
  let included = false
  for (const pattern of patterns) {
    const excluded = typeof pattern === "string" && pattern.startsWith("!")
    const parts = workspacePattern(excluded ? pattern.slice(1) : pattern)
    if (!parts) return false
    if (!matchesWorkspace(parts, components)) continue
    if (excluded) return false
    included = true
  }
  return included
}

async function inspectPackage(
  evidence: Evidence,
  directory: string
): Promise<Package> {
  const { reader } = evidence
  const manifest = await reader.read(
    directory,
    "package.json",
    "Node package",
    true
  )
  const data = parse(reader, manifest, "json")
  const workspace = await reader.read(
    directory,
    "pnpm-workspace.yaml",
    "pnpm workspace",
    true
  )
  const pnpm = parse(reader, workspace, "yaml")
  const declared = data?.workspaces
  const workspacePatterns = Array.isArray(declared)
    ? declared
    : record(declared).packages
  const patterns = pnpm?.packages ?? workspacePatterns
  const declaration = string(data?.packageManager, 160)
  const match = declaration?.match(
    /^(npm|pnpm|yarn|bun)@(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\+[\w.-]+)?$/
  )
  const managerVersion = version(match?.[2])
  const managerEvidence: ManagerEvidence[] = []
  if (match && managerVersion && manifest)
    managerEvidence.push({
      manager: match[1] as Manager,
      source: manifest.file.path,
      kind: "declaration",
    })
  if (useable(workspace))
    managerEvidence.push({
      manager: "pnpm",
      source: workspace.file.path,
      kind: "workspace",
    })
  return {
    directory,
    manifest,
    data,
    workspace,
    patterns: Array.isArray(patterns) ? patterns : [],
    evidence: managerEvidence,
    managerVersion,
    invalidDeclaration:
      !!data &&
      Object.hasOwn(data, "packageManager") &&
      managerVersion === null,
  }
}

async function readLocks(evidence: Evidence, item: Package) {
  for (const [filename, manager] of locks) {
    const lock = await evidence.reader.read(
      item.directory,
      filename,
      "Node lockfile"
    )
    if (useable(lock))
      item.evidence.push({ manager, source: lock.file.path, kind: "lockfile" })
  }
}

function resolve(evidence: Evidence, item: Package, owner: Package | null) {
  const sources = [...item.evidence, ...(owner?.evidence ?? [])]
  const managers = new Set(sources.map((entry) => entry.manager))
  const explicit = [item.managerVersion, owner?.managerVersion].filter(Boolean)
  const ambiguous =
    managers.size > 1 ||
    new Set(explicit).size > 1 ||
    item.invalidDeclaration ||
    !!owner?.invalidDeclaration
  const manager = ambiguous ? null : (managers.values().next().value ?? "npm")
  const source =
    sources.find((entry) => entry.kind === "declaration") ?? sources[0]
  const status = ambiguous
    ? "ambiguous"
    : sources.length
      ? "detected"
      : "assumed"
  const cwd = evidence.reader.relative(item.directory)
  const managerVersion = ambiguous ? null : (explicit[0] ?? null)
  evidence.packageManagers.push({
    cwd,
    status,
    manager,
    version: managerVersion,
    evidence: sources,
  })
  if (ambiguous)
    evidence.reader.warn(
      "PACKAGE_MANAGER_CONFLICT",
      item.manifest?.file.path ?? cwd
    )
  if (manager && source) {
    const file = evidence.reader.files.find(
      (file) => file.path === source.source
    )
    if (file) {
      const labels = { npm: "npm", pnpm: "pnpm", yarn: "Yarn", bun: "Bun" }
      evidence.technology(
        [labels[manager], "package-manager", manager + "-package-manager"],
        { file },
        managerVersion,
        source.kind === "declaration" ? "packageManager" : undefined
      )
      if (manager === "bun") evidence.technology(bun, { file })
    }
  }
  return manager
}

function reportPackage(
  evidence: Evidence,
  item: Package,
  manager: Manager | null
) {
  const { manifest, data } = item
  if (!manifest || !data) return
  evidence.package(manifest, data.name, data.version)
  evidence.technology(js, manifest)
  const engines = record(data.engines)
  if (typeof engines.node === "string")
    evidence.technology(node, manifest, engines.node, "engines.node")
  if (typeof engines.bun === "string")
    evidence.technology(bun, manifest, engines.bun, "engines.bun")
  if (!engines.node && !engines.bun && manager !== "bun")
    evidence.technology(node, manifest)
  for (const section of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    for (const [name, mapping] of Object.entries(dependencies)) {
      const declared = record(data[section])[name]
      if (typeof declared === "string")
        evidence.technology(mapping, manifest, declared, section)
    }
  }
  const scripts = record(data.scripts)
  if (data.scripts !== undefined && data.scripts !== scripts)
    evidence.reader.warn("INVALID_COMMAND_DECLARATION", manifest.file.path)
  for (const [name, body] of Object.entries(scripts)) {
    if (typeof body !== "string" || !body.trim()) {
      evidence.reader.warn("INVALID_COMMAND_DECLARATION", manifest.file.path)
      continue
    }
    evidence.declared(
      manifest,
      evidence.reader.relative(item.directory),
      name,
      manager,
      true
    )
  }
}

export const detectNode: Detector = async (evidence) => {
  const { reader } = evidence
  const local = await inspectPackage(evidence, reader.service)
  await readLocks(evidence, local)
  let owner: Package | null = null
  let directory = reader.service
  for (
    let depth = 0;
    depth < MAX_PARENTS &&
    directory !== reader.root &&
    directory !== reader.workspaceRoot;
    depth++
  ) {
    directory = path.dirname(directory)
    const warningStart = reader.warnings.length
    const parent = await inspectPackage(evidence, directory)
    if (
      (parent.manifest || parent.workspace) &&
      owns(parent.patterns, path.relative(directory, reader.service))
    ) {
      owner = parent
      await readLocks(evidence, parent)
      break
    }
    reader.discardWorkspace(directory, warningStart)
  }
  if (!owner && directory !== reader.root && directory !== reader.workspaceRoot)
    reader.warn("ANCESTOR_LIMIT")
  if (local.manifest || local.evidence.length)
    reportPackage(evidence, local, resolve(evidence, local, owner))
  if (owner) reportPackage(evidence, owner, resolve(evidence, owner, null))
  for (const [filename, mappings] of Object.entries(configurations)) {
    const config = await reader.read(
      reader.service,
      filename,
      "JS framework or language configuration"
    )
    if (useable(config))
      for (const mapping of mappings) evidence.technology(mapping, config)
  }
  for (const filename of [".nvmrc", ".node-version"]) {
    const config = await reader.read(
      reader.service,
      filename,
      "Node version",
      true
    )
    const value = plain(config)?.trim()
    if (config && value) evidence.technology(node, config, value, filename)
  }
}
