import { access, realpath, stat } from "node:fs/promises"
import { delimiter, dirname, extname, isAbsolute, join, win32 } from "node:path"

import { ProcessControlError } from "./errors.ts"

const NATIVE_EXTENSIONS = new Set([".exe", ".com"])
const SAFE_WRAPPERS = new Map<string, string[]>([
  [
    "npm.cmd",
    ["node_modules/npm/bin/npm-cli.js", "node_modules/corepack/dist/npm.js"],
  ],
  [
    "npx.cmd",
    ["node_modules/npm/bin/npx-cli.js", "node_modules/corepack/dist/npx.js"],
  ],
  [
    "pnpm.cmd",
    [
      "node_modules/corepack/dist/pnpm.js",
      "node_modules/pnpm/bin/pnpm.cjs",
      "node_modules/pnpm/bin/pnpm.mjs",
    ],
  ],
  [
    "pnpx.cmd",
    [
      "node_modules/corepack/dist/pnpx.js",
      "node_modules/pnpm/bin/pnpx.cjs",
      "node_modules/pnpm/bin/pnpx.mjs",
    ],
  ],
  ["yarn.cmd", ["node_modules/corepack/dist/yarn.js"]],
  ["yarnpkg.cmd", ["node_modules/corepack/dist/yarnpkg.js"]],
])
const DEFAULT_PATHEXT = [".COM", ".EXE", ".CMD", ".BAT"]

export interface ResolvedExecutable {
  requested: string
  resolvedPath: string
  spawnPath: string
  argumentPrefix: string[]
  kind: "native" | "node-wrapper"
}

function candidates(input: string, pathExt: string[]): string[] {
  if (extname(input)) return [input]
  return pathExt.map((extension) => `${input}${extension.toLowerCase()}`)
}

async function existingFile(path: string): Promise<string | undefined> {
  try {
    await access(path)
    if (!(await stat(path)).isFile()) return undefined
    return await realpath(path)
  } catch {
    return undefined
  }
}

function pathExtensions(environment: NodeJS.ProcessEnv): string[] {
  const configured = Object.entries(environment).find(
    ([name]) => name.toUpperCase() === "PATHEXT"
  )?.[1]
  const values = (configured?.split(";") ?? DEFAULT_PATHEXT)
    .map((value) => value.trim().toUpperCase())
    .filter((value) => DEFAULT_PATHEXT.includes(value))
  return values.length ? [...new Set(values)] : DEFAULT_PATHEXT
}

async function findPath(
  input: string,
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<string | undefined> {
  const extensions = pathExtensions(environment)
  if (win32.isAbsolute(input) || isAbsolute(input)) {
    for (const candidate of candidates(input, extensions)) {
      signal?.throwIfAborted()
      const found = await existingFile(candidate)
      if (found) return found
    }
    return undefined
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input)) {
    throw new ProcessControlError(
      "UNSUPPORTED_EXECUTABLE",
      "The executable name is not supported."
    )
  }
  const pathValue =
    Object.entries(environment).find(
      ([name]) => name.toUpperCase() === "PATH"
    )?.[1] ?? ""
  for (const directory of pathValue.split(delimiter)) {
    const clean = directory.trim().replace(/^"|"$/g, "")
    if (!clean) continue
    for (const candidate of candidates(join(clean, input), extensions)) {
      signal?.throwIfAborted()
      const found = await existingFile(candidate)
      if (found) return found
    }
  }
  return undefined
}

async function resolveNodeForWrapper(
  wrapperPath: string,
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted()
  const adjacent = await existingFile(join(dirname(wrapperPath), "node.exe"))
  if (adjacent) return adjacent
  const fromPath = await findPath("node", environment, signal)
  if (fromPath && NATIVE_EXTENSIONS.has(extname(fromPath).toLowerCase()))
    return fromPath
  throw new ProcessControlError(
    "EXECUTABLE_NOT_FOUND",
    "Node.js is required to execute this package-manager wrapper."
  )
}

export async function resolveExecutable(
  input: string,
  environment: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal
): Promise<ResolvedExecutable> {
  if (!input || /[\u0000-\u001f\u007f]/.test(input)) {
    throw new ProcessControlError(
      "UNSUPPORTED_EXECUTABLE",
      "The executable contains invalid characters."
    )
  }
  const resolvedPath = await findPath(input, environment, signal)
  if (!resolvedPath)
    throw new ProcessControlError(
      "EXECUTABLE_NOT_FOUND",
      "The configured executable could not be found."
    )
  const extension = extname(resolvedPath).toLowerCase()
  if (NATIVE_EXTENSIONS.has(extension)) {
    return {
      requested: input,
      resolvedPath,
      spawnPath: resolvedPath,
      argumentPrefix: [],
      kind: "native",
    }
  }
  const wrapperName = `${win32.basename(resolvedPath, extension).toLowerCase()}${extension}`
  if (wrapperName === "flutter.bat") {
    throw new ProcessControlError(
      "UNSUPPORTED_EXECUTABLE",
      "Flutter's Windows batch launcher requires a shell. Configure a supported native executable instead."
    )
  }
  const cliCandidates = SAFE_WRAPPERS.get(wrapperName)
  if (!cliCandidates)
    throw new ProcessControlError(
      "UNSUPPORTED_EXECUTABLE",
      "This command wrapper is not supported without a shell."
    )
  let cliPath: string | undefined
  for (const relative of cliCandidates) {
    signal?.throwIfAborted()
    cliPath = await existingFile(
      join(dirname(resolvedPath), ...relative.split("/"))
    )
    if (cliPath) break
  }
  if (!cliPath)
    throw new ProcessControlError(
      "UNSUPPORTED_EXECUTABLE",
      "The package-manager wrapper layout is not supported."
    )
  const nodePath = await resolveNodeForWrapper(
    resolvedPath,
    environment,
    signal
  )
  return {
    requested: input,
    resolvedPath,
    spawnPath: nodePath,
    argumentPrefix: [cliPath],
    kind: "node-wrapper",
  }
}
