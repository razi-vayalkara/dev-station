import { lstat, opendir } from "node:fs/promises"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { workspaceScanSchema } from "../../../lib/contracts/workspace-import.ts"
import { inspectDirectory, FilesystemError } from "../services/filesystem.ts"
import {
  ManifestReader,
  safeRelative,
  safeWindowsRoot,
} from "./manifest-reader.ts"

const limits = {
  entries: 50000,
  directories: 4096,
  candidates: 256,
  repositories: 128,
  ancestors: 32,
  milliseconds: 10000,
  markers: 64,
  warnings: 32,
}
const manifest =
  /^(?:package\.json|pnpm-workspace\.yaml|pubspec\.yaml|pyproject\.toml|requirements\.txt|Pipfile|manage\.py|pom\.xml|(?:build|settings)\.gradle(?:\.kts)?|go\.(?:mod|work)|Cargo\.toml|[^/\\:]+\.(?:csproj|fsproj|slnx?)|composer\.json|Gemfile|Dockerfile|(?:docker-)?compose\.ya?ml|Makefile)$/i

type Boundary = { rootPath: string; marker: "directory" | "file" }
type Directory = { absolute: string; depth: number; repository: string | null }
type Candidate = {
  directory: string
  repository: string | null
  markers: string[]
  documentation: boolean
}
type Warning = { code: string; source: string | null }
export type WorkspaceInventory = {
  rootPath: string
  status: "complete" | "partial"
  warnings: Warning[]
  repositories: Boundary[]
  candidates: Candidate[]
  structure:
    "single" | "multi-repository" | "monorepo" | "workspace" | "unknown"
  entries: number
  directories: number
}

// A file may represent a linked worktree or a submodule. Never follow its target here.
async function boundary(directory: string): Promise<Boundary["marker"] | null> {
  try {
    const info = await lstat(path.join(directory, ".git"))
    if (info.isDirectory()) return "directory"
    if (info.isFile() && info.nlink === 1) return "file"
    throw new Error("Unsupported Git marker")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

let active = 0
export async function scanWorkspace(
  input: unknown,
  signal?: AbortSignal
): Promise<WorkspaceInventory> {
  const request = workspaceScanSchema.parse(input)
  signal?.throwIfAborted()
  if (active >= 2) throw new Error("Workspace scan capacity reached")
  active++
  try {
    return await walk(request, signal)
  } finally {
    active--
  }
}

async function walk(
  request: ReturnType<typeof workspaceScanSchema.parse>,
  signal?: AbortSignal
): Promise<WorkspaceInventory> {
  const deadline = performance.now() + limits.milliseconds
  const { displayPath: rootPath } = await inspectDirectory(request.rootPath)
  if (!safeWindowsRoot(rootPath))
    throw new FilesystemError("UNSUPPORTED_PATH", "Unsupported workspace root.")
  const rootReader = new ManifestReader(rootPath, rootPath)
  const initial = await rootReader.verifyServiceDirectory()
  const result: WorkspaceInventory = {
    rootPath,
    status: "complete",
    warnings: [],
    repositories: [],
    candidates: [],
    structure: "unknown",
    entries: 0,
    directories: 0,
  }
  const warned = new Set<string>()
  function warn(code: string, source: string | null = null) {
    result.status = "partial"
    if (warned.has(code) || result.warnings.length >= limits.warnings) return
    warned.add(code)
    result.warnings.push({ code, source })
  }
  function expired() {
    signal?.throwIfAborted()
    if (performance.now() < deadline) return false
    warn("SCAN_TIMEOUT")
    return true
  }
  async function locate(
    absolute: string,
    inherited: string | null,
    source: string | null
  ) {
    try {
      const marker = await boundary(absolute)
      if (!marker) return inherited
      if (result.repositories.length >= limits.repositories) {
        warn("REPOSITORY_LIMIT", source)
        return null
      }
      result.repositories.push({ rootPath: absolute, marker })
      return absolute
    } catch {
      warn("GIT_MARKER_UNAVAILABLE", source)
      return null
    }
  }

  const queue: Directory[] = [
    { absolute: rootPath, depth: 0, repository: null },
  ]
  const visited = new Set<string>()
  for (let cursor = 0; cursor < queue.length && !expired(); cursor++) {
    const { absolute, depth, repository: parent } = queue[cursor]
    const reader = new ManifestReader(rootPath, absolute)
    const relative = reader.relative(absolute)
    try {
      const identity = await reader.verifyServiceDirectory()
      if (visited.has(identity)) continue
      visited.add(identity)
      result.directories++
      let repository = await locate(absolute, parent, relative)
      if (depth === 0 && !repository && result.status === "complete") {
        let ancestor = path.dirname(rootPath)
        for (let i = 0; ancestor !== rootPath && !expired(); i++) {
          if (i === limits.ancestors) {
            warn("ANCESTOR_LIMIT")
            break
          }
          repository = await locate(ancestor, null, null)
          const next = path.dirname(ancestor)
          if (
            repository ||
            warned.has("GIT_MARKER_UNAVAILABLE") ||
            next === ancestor
          )
            break
          ancestor = next
        }
      }
      const markers: string[] = []
      const children: string[] = []
      const dir = await opendir(absolute)
      try {
        while (!expired()) {
          if (result.entries >= limits.entries) {
            warn("ENTRY_LIMIT", relative)
            break
          }
          const entry = await dir.read()
          if (!entry) break
          result.entries++
          if (entry.isSymbolicLink() || !safeRelative(entry.name)) continue
          if (entry.isDirectory()) {
            if (/^coverage$/i.test(entry.name)) continue
            if (depth === request.depth) {
              warn("DEPTH_LIMIT", relative)
              continue
            }
            if (queue.length + children.length >= limits.directories) {
              warn("DIRECTORY_LIMIT", relative)
              continue
            }
            const child = path.join(absolute, entry.name)
            if (!safeRelative(reader.relative(child))) {
              warn("PATH_LIMIT", relative)
              continue
            }
            children.push(child)
          } else if (
            entry.isFile() &&
            (manifest.test(entry.name) ||
              /^(?:app|main|streamlit_app)\.py$/i.test(entry.name))
          ) {
            if (markers.length < limits.markers) markers.push(entry.name)
            else warn("MARKER_LIMIT", relative)
          }
        }
      } finally {
        await dir.close()
      }
      if ((await reader.verifyServiceDirectory()) !== identity) {
        warn("DIRECTORY_CHANGED", relative)
        continue
      }
      const documentation =
        !markers.length &&
        /^(?:docs?|documentation)$/i.test(path.basename(absolute))
      if (markers.length || documentation) {
        if (result.candidates.length >= limits.candidates) {
          warn("CANDIDATE_LIMIT", relative)
          break
        }
        result.candidates.push({
          directory: relative,
          repository,
          markers: markers.sort(),
          documentation,
        })
      }
      if (result.entries >= limits.entries) break
      for (const child of children.sort())
        queue.push({ absolute: child, depth: depth + 1, repository })
    } catch (error) {
      signal?.throwIfAborted()
      if (
        error instanceof FilesystemError &&
        error.code === "PROJECT_ROOT_CHANGED"
      )
        throw error
      warn("DIRECTORY_NOT_INSPECTED", relative)
    }
  }
  if ((await rootReader.verifyServiceDirectory()) !== initial)
    throw new FilesystemError(
      "PROJECT_ROOT_CHANGED",
      "Workspace root changed during scan."
    )
  expired()
  const packages = result.candidates.filter((c) => c.markers.length)
  if (result.repositories.length > 1) result.structure = "multi-repository"
  else if (packages.length > 1)
    result.structure = packages.every((c) => c.repository !== null)
      ? "monorepo"
      : "workspace"
  else if (packages.length === 1) result.structure = "single"
  return result
}
