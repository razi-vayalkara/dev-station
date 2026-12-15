import { execFile } from "node:child_process"
import { open, readdir, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { win32 as path } from "node:path"
import { promisify } from "node:util"

import type { EditorId, ProjectAction } from "../../../lib/contracts/project-actions.ts"
import { normalizeWindowsProjectPath } from "../../../lib/persistence/paths.ts"
import { powershell } from "../terminals/powershell.ts"
import { inspectRegisteredProjectRoot } from "./filesystem.ts"

const desktopEditors = [
  ["vscode", "Microsoft VS Code", "Code.exe"],
  ["vscode-insiders", "Microsoft VS Code Insiders", "Code - Insiders.exe"],
  ["cursor", "Cursor", "Cursor.exe"],
  ["windsurf", "Windsurf", "Windsurf.exe"],
  ["zed", "Zed", "zed.exe"],
] as const

const jetBrainsEditors = [
  ["idea", "IntelliJ IDEA", "idea64.exe"],
  ["pycharm", "PyCharm", "pycharm64.exe"],
  ["webstorm", "WebStorm", "webstorm64.exe"],
  ["rider", "Rider", "rider64.exe"],
  ["goland", "GoLand", "goland64.exe"],
  ["clion", "CLion", "clion64.exe"],
  ["phpstorm", "PhpStorm", "phpstorm64.exe"],
  ["rubymine", "RubyMine", "rubymine64.exe"],
  ["datagrip", "DataGrip", "datagrip64.exe"],
  ["rustrover", "RustRover", "rustrover64.exe"],
] as const

const invalidPathCharacters = /[<>:"|?*\x00-\x1f]/u

function localPath(input: string) {
  const { rootPath } = normalizeWindowsProjectPath(input)
  if (invalidPathCharacters.test(rootPath.slice(2))) throw new Error("Invalid Windows path")
  return rootPath
}

async function nativeExecutable(candidate: string) {
  try {
    const file = localPath(candidate)
    if (path.extname(file).toLowerCase() !== ".exe") return
    const resolved = localPath(await realpath(file))
    if (path.extname(resolved).toLowerCase() !== ".exe") return
    const handle = await open(resolved, "r")
    try {
      if (!(await handle.stat()).isFile()) return
      const header = Buffer.alloc(64)
      const { bytesRead } = await handle.read(header, 0, header.length, 0)
      if (bytesRead !== header.length || header.toString("ascii", 0, 2) !== "MZ") return
      const signature = Buffer.alloc(4)
      await handle.read(signature, 0, signature.length, header.readUInt32LE(60))
      if (signature.equals(Buffer.from([0x50, 0x45, 0, 0]))) return resolved
    } finally {
      await handle.close()
    }
  } catch {
    return
  }
}

function localPaths(values: Array<string | undefined>) {
  return [...new Set(values.flatMap((value) => {
    if (!value) return []
    try { return [localPath(value)] } catch { return [] }
  }))]
}

async function firstExecutable(candidates: string[]) {
  for (const candidate of candidates) {
    const executable = await nativeExecutable(candidate)
    if (executable) return executable
  }
}

async function customEditorPath(environment: NodeJS.ProcessEnv) {
  if (environment.DEVSTATION_CUSTOM_EDITOR_EXE) return environment.DEVSTATION_CUSTOM_EDITOR_EXE
  if (!environment.LOCALAPPDATA) return
  try {
    const config = path.join(localPath(environment.LOCALAPPDATA), "DevStation", "custom-editor.txt")
    const handle = await open(config, "r")
    try {
      const buffer = Buffer.alloc(4097)
      const { bytesRead } = await handle.read(buffer)
      return bytesRead > 4096 ? "" : new TextDecoder().decode(buffer.subarray(0, bytesRead)).trim()
    } finally {
      await handle.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return ""
  }
}

export async function findEditors(environment: NodeJS.ProcessEnv = process.env) {
  const localPrograms = environment.LOCALAPPDATA && path.join(environment.LOCALAPPDATA, "Programs")
  const programFiles = localPaths([environment.ProgramFiles, environment["ProgramFiles(x86)"], environment.ProgramW6432])
  const installRoots = localPaths([localPrograms, ...programFiles])
  const pathEntries = localPaths((environment.PATH ?? "").split(";").map((entry) => entry.replace(/^"(.*)"$/, "$1")))
  const jetBrainsRoots = localPaths([localPrograms, ...programFiles.map((root) => path.join(root, "JetBrains"))])
  const jetBrainsFolders = (await Promise.all(jetBrainsRoots.map(async (root) => {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    return entries
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => b.name.localeCompare(a.name, "en", { numeric: true }))
      .map((entry) => path.join(root, entry.name))
  }))).flat()
  const custom = await customEditorPath(environment)

  const editors: Array<readonly [EditorId, string | undefined]> = await Promise.all([
    ...desktopEditors.map(async ([id, folder, exe]) => [id, await firstExecutable([
      ...installRoots.flatMap((root) => [path.join(root, folder, exe), path.join(root, folder, "bin", exe)]),
      ...pathEntries.map((root) => path.join(root, exe)),
      ...pathEntries.filter((root) => path.basename(root).toLowerCase() === "bin").map((root) => path.join(root, "..", exe)),
    ])] as const),
    ...jetBrainsEditors.map(async ([id, name, exe]) => [id, await firstExecutable([
      ...jetBrainsFolders.filter((folder) => path.basename(folder).toLowerCase().startsWith(name.toLowerCase()))
        .map((folder) => path.join(folder, "bin", exe)),
      ...pathEntries.map((root) => path.join(root, exe)),
    ])] as const),
    ["custom", custom ? await nativeExecutable(custom) : undefined] as const,
  ])
  const installed = new Map(editors.filter((entry): entry is readonly [EditorId, string] => entry[1] !== undefined))
  return { installed, customEditorUnavailable: custom !== undefined && !installed.has("custom") }
}

// The script is fixed. Paths arrive as environment data, never PowerShell source.
const extractIcons = Buffer.from(`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class EditorIconResource
{
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    public static extern uint ExtractIconExW(string file, int index, out IntPtr large, IntPtr small, uint count);

    [DllImport("user32.dll")]
    public static extern bool DestroyIcon(IntPtr icon);
}
'@
foreach ($file in $env:DEVSTATION_ICON_PATHS.Split('|')) {
  $handle = [IntPtr]::Zero
  $icon = $bitmap = $stream = $null
  try {
    $count = [EditorIconResource]::ExtractIconExW($file, 0, [ref]$handle, [IntPtr]::Zero, 1)
    if ($count -ne 1 -or $handle -eq [IntPtr]::Zero) {
      [Console]::WriteLine('-')
      continue
    }
    $icon = [System.Drawing.Icon]::FromHandle($handle)
    $bitmap = $icon.ToBitmap()
    $stream = [System.IO.MemoryStream]::new()
    $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
    [Console]::WriteLine([Convert]::ToBase64String($stream.ToArray()))
  } catch {
    [Console]::WriteLine('-')
  } finally {
    if ($stream) { $stream.Dispose() }
    if ($bitmap) { $bitmap.Dispose() }
    if ($icon) { $icon.Dispose() }
    if ($handle -ne [IntPtr]::Zero) { [void][EditorIconResource]::DestroyIcon($handle) }
  }
}
`, "utf16le").toString("base64")

// Leave time for editor detection within the daemon's five-second request budget.
export async function readEditorIcons(executables: string[], timeoutMs = 3_000) {
  if (!executables.length) return []
  let output: string
  try {
    const { stdout } = await promisify(execFile)(powershell, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", extractIcons,
    ], {
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
        TEMP: tmpdir(),
        TMP: tmpdir(),
        NODE_ENV: "production",
        DEVSTATION_ICON_PATHS: executables.join("|"),
      },
    })
    output = stdout
  } catch (error) {
    // Slow Windows icon handlers may time out after earlier icons have arrived.
    const partial = (error as { stdout?: string }).stdout ?? ""
    output = partial.slice(0, partial.lastIndexOf("\n") + 1)
  }
  const lines = output.trimEnd()
  if (!lines) return []
  return lines.split(/\r?\n/).map((value) =>
    value.length <= 16_384 && /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(value) ? value : undefined)
}

export class ProjectActionError extends Error {
  constructor(
    readonly code: "WINDOWS_REQUIRED" | "EDITOR_NOT_FOUND" | "DESKTOP_LAUNCH_FAILED",
    message: string
  ) {
    super(message)
  }
}

function requireWindows() {
  if (process.platform !== "win32") {
    throw new ProjectActionError("WINDOWS_REQUIRED", "Project quick actions require Windows.")
  }
}

export async function listEditors(environment = process.env) {
  requireWindows()
  const { installed, customEditorUnavailable } = await findEditors(environment)
  const icons = await readEditorIcons([...installed.values()])
  return {
    editors: [...installed.keys()].map((id, index) => ({ id, icon: icons[index] })),
    customEditorUnavailable,
  }
}

// Ask the interactive desktop to launch the editor so it belongs to the user
// session and survives shutdown of the launcher's daemon job.
const openOnDesktop = Buffer.from(`
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject Shell.Application
$hwnd = 0
$desktop = $shell.Windows().FindWindowSW(0, 0, 8, [ref]$hwnd, 1)
if ($null -eq $desktop.Document.Application) { throw 'No interactive Windows desktop is available.' }
$desktop.Document.Application.ShellExecute($env:DEVSTATION_DESKTOP_TARGET, $env:DEVSTATION_DESKTOP_ARGUMENT, $env:SystemRoot, 'open', 1)
`, "utf16le").toString("base64")

export async function openProjectRoot(savedRoot: string, input: ProjectAction) {
  requireWindows()
  const executable = input.action === "editor"
    ? (await findEditors()).installed.get(input.editor)
    : undefined
  if (!executable && input.action === "editor") {
    throw new ProjectActionError("EDITOR_NOT_FOUND", "The selected editor is no longer available.")
  }
  const registeredRoot = await inspectRegisteredProjectRoot(savedRoot)
  try {
    const root = localPath(registeredRoot)
    const argument = root.endsWith("\\") ? `"${root}\\"` : `"${root}"`
    await promisify(execFile)(powershell, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", openOnDesktop,
    ], {
      timeout: 3_000,
      maxBuffer: 32 * 1024,
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
        NODE_ENV: "production",
        DEVSTATION_DESKTOP_TARGET: executable ?? root,
        DEVSTATION_DESKTOP_ARGUMENT: executable ? argument : "",
      },
    })
  } catch {
    throw new ProjectActionError("DESKTOP_LAUNCH_FAILED", "Windows could not open the project.")
  }
}
