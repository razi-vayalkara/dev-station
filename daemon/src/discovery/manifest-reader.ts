import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, opendir, realpath } from "node:fs/promises"
import path from "node:path"
import {
  discoveryLimits,
  type DiscoveryResult,
} from "../../../lib/contracts/discovery.ts"
import { FilesystemError } from "../services/filesystem.ts"

export const MAX_MANIFEST_BYTES = 64 * 1024
const MAX_TOTAL_BYTES = 384 * 1024
const MAX_PROBES = 192
const MAX_ENTRIES = 256
export const MAX_PARENTS = 6
const blocked =
  /^(?:node_modules|\.git|\.next|dist|build|vendor|\.dart_tool|target|bin|obj|\.?venv|virtualenv|env|__pycache__|\.cache|\.pnpm|\.pnpm-store|\.yarn|\.gradle|\.mvn|\.m2|\.nuget|\.tox|\.nox|\.turbo|\.npm|\.cargo|\.pub-cache|\.ruff_cache|\.pytest_cache|\.mypy_cache|\.venvs|virtualenvs)$/i
const supported =
  /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|[tj]sconfig\.json|\.nvmrc|\.node-version|next\.config\.(?:js|mjs|cjs|ts)|(?:vite|nuxt|astro|svelte)\.config\.(?:js|mjs|cjs|ts|mts)|angular\.json|nest-cli\.json|pubspec\.(?:yaml|lock)|analysis_options\.yaml|\.metadata|lib\/main\.dart|pyproject\.toml|requirements\.txt|Pipfile|poetry\.lock|uv\.lock|Pipfile\.lock|\.python-version|pom\.xml|(?:build|settings)\.gradle(?:\.kts)?|gradlew(?:\.bat)?|mvnw(?:\.cmd)?|go\.(?:mod|sum|work)|Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|src\/main\.rs|global\.json|Directory\.(?:Build|Packages)\.(?:props|targets)|[^/\\:]+\.(?:csproj|fsproj|slnx?)|composer\.(?:json|lock)|artisan|symfony\.lock|Dockerfile|(?:docker-)?compose\.ya?ml)$/i
const readable =
  /^(?:package\.json|pnpm-workspace\.yaml|\.nvmrc|\.node-version|pubspec\.yaml|pyproject\.toml|requirements\.txt|Pipfile|\.python-version|go\.(?:mod|work)|Cargo\.toml|rust-toolchain(?:\.toml)?|global\.json|composer\.json|(?:docker-)?compose\.ya?ml)$/i

type File = DiscoveryResult["files"][number]
type Warning = DiscoveryResult["warnings"][number]
export type Manifest = { file: File; content?: string }
const MAX_FILE_DEPTH = 128
const SINGLE_LINK = BigInt(1)

export function digest(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex")
}

export function inside(root: string, candidate: string) {
  const relative = path.relative(root, candidate)
  return (
    relative !== ".." &&
    !relative.startsWith(".." + path.sep) &&
    !path.isAbsolute(relative)
  )
}

function safeSegment(segment: string) {
  return (
    !/[:\\\p{Cc}\p{Cf}]/u.test(segment) &&
    !/[. ]$/.test(segment) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment)
  )
}

export function safeRelative(relative: string) {
  return (
    relative.length <= discoveryLimits.path &&
    !relative
      .split("/")
      .some((part) => blocked.test(part) || !safeSegment(part))
  )
}

export function safeWindowsRoot(root: string) {
  return root.slice(3).split("\\").every(safeSegment)
}

export class ManifestReader {
  readonly warnings: Warning[] = []
  readonly files: File[] = []
  private readonly cache = new Map<string, Manifest | null>()
  private probes = 0
  private bytes = 0
  private rootIdentity?: { dev: bigint; ino: bigint }

  constructor(
    readonly root: string,
    readonly service: string,
    readonly check: () => void = () => {},
    readonly signal?: AbortSignal,
    readonly workspaceRoot = root
  ) {
    if (
      !inside(root, service) ||
      !safeRelative(path.relative(root, service).split(path.sep).join("/"))
    ) {
      throw new FilesystemError(
        "INVALID_SERVICE_DIRECTORY",
        "The service directory is outside the supported discovery scope."
      )
    }
  }

  relative(candidate: string) {
    return path.relative(this.root, candidate).split(path.sep).join("/") || "."
  }

  async verifyServiceDirectory() {
    try {
      const info = await this.verifyPath(this.service, true)
      return `${info.dev}:${info.ino}`
    } catch (error) {
      this.check()
      if (error instanceof FilesystemError) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT" || code === "ENOTDIR")
        throw new FilesystemError(
          "DIRECTORY_NOT_FOUND",
          "The service directory does not exist."
        )
      if (code === "EACCES" || code === "EPERM")
        throw new FilesystemError(
          "DIRECTORY_NOT_ACCESSIBLE",
          "The service directory is not accessible."
        )
      throw new FilesystemError(
        "INVALID_SERVICE_DIRECTORY",
        "The service directory is outside the supported discovery scope."
      )
    }
  }

  warn(code: string, source: string | null = null) {
    if (
      this.warnings.some(
        (warning) => warning.code === code && warning.source === source
      )
    )
      return
    if (this.warnings.length < discoveryLimits.warnings)
      this.warnings.push({ code, source })
  }

  async listProjects(directory: string) {
    const result: string[] = []
    try {
      await this.verifyPath(directory, true)
      const entries = await opendir(directory)
      try {
        for (let index = 0; index <= MAX_ENTRIES; index++) {
          this.check()
          const entry = await entries.read()
          if (!entry) break
          if (index === MAX_ENTRIES) {
            this.warn("DIRECTORY_ENTRY_LIMIT", this.relative(directory))
            return []
          }
          if (/\.(?:csproj|fsproj|slnx?)$/i.test(entry.name))
            result.push(entry.name)
        }
      } finally {
        await entries.close()
      }
      await this.verifyPath(directory, true)
      return result.sort()
    } catch (error) {
      this.check()
      if (error instanceof FilesystemError) throw error
      this.warn("DIRECTORY_NOT_INSPECTED", this.relative(directory))
      return []
    }
  }

  private async verifyPath(candidate: string, directory = false) {
    this.check()
    if (!inside(this.root, candidate)) throw new Error("Path escaped.")
    const relative = path.relative(this.root, candidate)
    const parts = relative ? relative.split(path.sep) : []
    if (parts.length > MAX_FILE_DEPTH) throw new Error("Path is too deep.")
    if (parts.length && !safeRelative(parts.join("/")))
      throw new Error("Unsupported path.")
    let current = this.root
    const rootInfo = await lstat(current, { bigint: true })
    const resolvedRoot = await realpath(current)
    if (
      !rootInfo.isDirectory() ||
      path.relative(this.root, resolvedRoot) ||
      (this.rootIdentity &&
        (this.rootIdentity.dev !== rootInfo.dev ||
          this.rootIdentity.ino !== rootInfo.ino))
    )
      throw new FilesystemError(
        "PROJECT_ROOT_CHANGED",
        "The saved project directory resolves to a different location."
      )
    this.rootIdentity ??= { dev: rootInfo.dev, ino: rootInfo.ino }
    let info = rootInfo
    for (const [index, part] of parts.entries()) {
      this.check()
      current = path.join(current, part)
      info = await lstat(current, { bigint: true })
      if (info.isSymbolicLink()) throw new Error("Linked path.")
      if (index < parts.length - 1 && !info.isDirectory())
        throw new Error("Invalid parent.")
    }
    if (
      directory
        ? !info.isDirectory()
        : !info.isFile() || info.nlink !== SINGLE_LINK
    )
      throw new Error("Unsupported file type.")
    const resolved = await realpath(candidate)
    if (!inside(this.root, resolved) || path.relative(candidate, resolved))
      throw new Error("Path changed.")
    return info
  }

  async readWorkspaceFile(name: string) {
    this.check()
    if (
      !/^(?:\.env(?:\.(?:local|development(?:\.local)?|production|example|sample))?|\.tool-versions|\.sdkmanrc|Properties\/launchSettings\.json|application\.properties|(?:vite|nuxt|astro|next)\.config\.(?:js|mjs|cjs|ts|mts)|main\.go|manage\.py|main\.py|app\.py|streamlit_app\.py|Gemfile|config\/application\.rb|Makefile|pom\.xml|build\.gradle(?:\.kts)?|[\w.-]+\.[cf]sproj)$/i.test(
        name
      )
    )
      throw new Error("Unsupported workspace file.")
    const cached = this.cache.get(
      process.platform === "win32"
        ? this.relative(path.join(this.service, name)).toLowerCase()
        : this.relative(path.join(this.service, name))
    )
    if (cached?.file.status === "presence" && cached.content === undefined) {
      this.cache.delete(
        process.platform === "win32"
          ? cached.file.path.toLowerCase()
          : cached.file.path
      )
      this.files.splice(this.files.indexOf(cached.file), 1)
    }
    return this.inspect(this.service, name, "Workspace evidence", true)
  }

  async read(
    directory: string,
    filename: string,
    type: string,
    parse = false
  ): Promise<Manifest | null> {
    this.check()
    if (!supported.test(filename) || (parse && !readable.test(filename)))
      throw new Error("Unsupported manifest request.")
    return this.inspect(directory, filename, type, parse)
  }

  private async inspect(
    directory: string,
    filename: string,
    type: string,
    parse: boolean
  ): Promise<Manifest | null> {
    const candidate = path.join(directory, filename)
    const source = this.relative(candidate)
    if (!inside(this.root, candidate) || !safeRelative(source)) return null
    const key = process.platform === "win32" ? source.toLowerCase() : source
    if (this.cache.has(key)) return this.cache.get(key) ?? null
    if (
      ++this.probes > MAX_PROBES ||
      this.files.length >= discoveryLimits.files
    ) {
      this.warn("FILE_LIMIT")
      return null
    }
    const file: File = {
      path: source,
      type,
      scope: directory === this.service ? "service" : "workspace",
      status: "presence",
      fingerprint: null,
    }
    let content: string | undefined
    try {
      const info = await this.verifyPath(candidate)
      if (parse) {
        const size = Number(info.size)
        if (size > MAX_MANIFEST_BYTES || this.bytes + size > MAX_TOTAL_BYTES) {
          this.warn("MANIFEST_SIZE_LIMIT", source)
          file.status = "unreadable"
        } else {
          const handle = await open(
            candidate,
            constants.O_RDONLY |
              (constants.O_NOFOLLOW ?? 0) |
              (constants.O_NONBLOCK ?? 0)
          )
          try {
            const opened = await handle.stat({ bigint: true })
            const current = await this.verifyPath(candidate)
            this.check()
            if (
              !opened.isFile() ||
              opened.nlink !== SINGLE_LINK ||
              opened.ino !== info.ino ||
              opened.dev !== info.dev ||
              opened.ino !== current.ino ||
              opened.dev !== current.dev ||
              opened.size !== info.size
            ) {
              throw new Error("File changed.")
            }
            const buffer = Buffer.alloc(size)
            this.bytes += buffer.length
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
            this.check()
            const after = await handle.stat({ bigint: true })
            if (
              bytesRead !== size ||
              after.size !== info.size ||
              after.mtimeNs !== info.mtimeNs ||
              after.ctimeNs !== info.ctimeNs
            ) {
              throw new Error("File changed.")
            }
            content = new TextDecoder("utf-8", { fatal: true }).decode(buffer)
            file.fingerprint = digest(buffer)
          } finally {
            await handle.close()
          }
        }
      }
    } catch (error) {
      this.check()
      if (error instanceof FilesystemError) throw error
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.cache.set(key, null)
        return null
      }
      this.warn("MANIFEST_NOT_INSPECTED", source)
      file.status = "unreadable"
    }
    this.files.push(file)
    const manifest = { file, content }
    this.cache.set(key, manifest)
    return manifest
  }

  discardWorkspace(directory: string, warningStart: number) {
    const cwd = this.relative(directory)
    for (let index = this.files.length - 1; index >= 0; index--) {
      const file = this.files[index]
      if (file.scope === "workspace" && path.posix.dirname(file.path) === cwd)
        this.files.splice(index, 1)
    }
    this.warnings.splice(warningStart)
  }
}
