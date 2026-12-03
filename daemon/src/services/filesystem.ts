import { constants } from "node:fs"
import { access, lstat, readdir, realpath } from "node:fs/promises"
import path from "node:path"

import { normalizeWindowsProjectPath } from "../../../lib/persistence/paths.ts"

export type FilesystemErrorCode =
  | "DIRECTORY_NOT_FOUND"
  | "DIRECTORY_NOT_ACCESSIBLE"
  | "INVALID_PROJECT_DIRECTORY"
  | "UNSUPPORTED_PATH"
  | "PROJECT_ROOT_CHANGED"
  | "INVALID_SERVICE_DIRECTORY"

export class FilesystemError extends Error {
  constructor(
    readonly code: FilesystemErrorCode,
    message: string
  ) {
    super(message)
    this.name = "FilesystemError"
  }
}

function mapFilesystemError(error: unknown): FilesystemError {
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new FilesystemError(
      "DIRECTORY_NOT_FOUND",
      "The directory does not exist."
    )
  }
  if (code === "EACCES" || code === "EPERM") {
    return new FilesystemError(
      "DIRECTORY_NOT_ACCESSIBLE",
      "The directory is not accessible."
    )
  }
  return new FilesystemError(
    "DIRECTORY_NOT_ACCESSIBLE",
    "The directory could not be inspected."
  )
}

function lexicalPath(input: string): string {
  try {
    return normalizeWindowsProjectPath(input).rootPath
  } catch {
    throw new FilesystemError(
      "UNSUPPORTED_PATH",
      "The path format is not supported."
    )
  }
}

export async function inspectDirectory(input: string) {
  const displayPath = lexicalPath(input)
  try {
    const info = await lstat(displayPath)
    if (!info.isDirectory()) {
      throw new FilesystemError(
        "INVALID_PROJECT_DIRECTORY",
        "The selected path is not a directory."
      )
    }
    await access(displayPath, constants.R_OK)
    const resolvedPath = normalizeWindowsProjectPath(
      await realpath(displayPath)
    ).rootPath
    return {
      displayPath: resolvedPath,
      exists: true,
      accessible: true,
      supported: true,
      isDirectory: true,
      suggestedName:
        path.win32.basename(resolvedPath) || resolvedPath.slice(0, 2),
    }
  } catch (error) {
    if (error instanceof FilesystemError) throw error
    throw mapFilesystemError(error)
  }
}

export async function getDirectoryAvailability(input: string) {
  try {
    await inspectDirectory(input)
    return "available" as const
  } catch (error) {
    if (error instanceof FilesystemError) {
      if (error.code === "DIRECTORY_NOT_FOUND") return "missing" as const
      if (error.code === "UNSUPPORTED_PATH") return "unsupported" as const
    }
    return "inaccessible" as const
  }
}

export async function inspectRegisteredProjectRoot(input: string) {
  const savedRoot = lexicalPath(input)
  const current = await inspectDirectory(savedRoot)
  if (path.win32.relative(savedRoot, current.displayPath) !== "") {
    throw new FilesystemError(
      "PROJECT_ROOT_CHANGED",
      "The saved project directory resolves to a different location."
    )
  }
  return savedRoot
}

export async function inspectServiceDirectory(
  projectRoot: string,
  candidate: string
) {
  const root = await inspectRegisteredProjectRoot(projectRoot)
  const directory = await inspectDirectory(candidate)
  const relative = path.win32.relative(root, directory.displayPath)
  if (
    relative === ".." ||
    relative.startsWith(`..${path.win32.sep}`) ||
    path.win32.isAbsolute(relative)
  ) {
    throw new FilesystemError(
      "INVALID_SERVICE_DIRECTORY",
      "The service working directory must be inside the registered project directory."
    )
  }
  return directory
}

export async function listFilesystemRoots() {
  if (process.platform !== "win32") return []
  const candidates = Array.from(
    { length: 26 },
    (_, index) => `${String.fromCharCode(65 + index)}:\\`
  )
  const inspected = await Promise.all(
    candidates.map(async (root) => {
      try {
        await access(root, constants.R_OK)
        return { path: root, label: `Local disk (${root.slice(0, 2)})` }
      } catch {
        return null
      }
    })
  )
  return inspected.filter(
    (root): root is NonNullable<typeof root> => root !== null
  )
}

export async function listDirectories(input: string, limit: number) {
  const { displayPath: currentPath } = await inspectDirectory(input)
  try {
    const entries = await readdir(currentPath, { withFileTypes: true })
    const directories = entries
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => ({
        name: entry.name,
        path: path.win32.join(currentPath, entry.name),
      }))
      .sort((left, right) =>
        left.name.localeCompare(right.name, undefined, { sensitivity: "base" })
      )
    const root = path.win32.parse(currentPath).root
    return {
      currentPath,
      parentPath: currentPath === root ? null : path.win32.dirname(currentPath),
      directories: directories.slice(0, limit),
      truncated: directories.length > limit,
      limit,
    }
  } catch (error) {
    throw mapFilesystemError(error)
  }
}
