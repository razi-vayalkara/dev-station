import path from "node:path"

export interface NormalizedWindowsPath {
  rootPath: string
  normalizedRootPath: string
}

const driveAbsolutePath = /^[a-zA-Z]:\\/
const unsupportedNamespace = /^(?:\\\\[.?]\\|\\[.?]\\)/

export function normalizeWindowsProjectPath(
  input: string
): NormalizedWindowsPath {
  const candidate = input.trim().replaceAll("/", "\\")

  if (!candidate || candidate.includes("\0")) {
    throw new Error("Project root must be a non-empty Windows path.")
  }

  if (unsupportedNamespace.test(candidate) || candidate.startsWith("\\\\")) {
    throw new Error("Network and device namespace paths are not supported.")
  }

  if (!driveAbsolutePath.test(candidate)) {
    throw new Error("Project root must be a drive-qualified absolute Windows path.")
  }

  let rootPath = path.win32.normalize(candidate)
  const root = path.win32.parse(rootPath).root

  while (rootPath.length > root.length && rootPath.endsWith("\\")) {
    rootPath = rootPath.slice(0, -1)
  }

  rootPath = rootPath.replace(
    /^([a-z]):/,
    (_, drive: string) => `${drive.toUpperCase()}:`
  )

  return {
    rootPath,
    normalizedRootPath: rootPath.toLowerCase(),
  }
}
