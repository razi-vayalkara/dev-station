import { execFile } from "node:child_process"
import { promisify } from "node:util"

import { powershell } from "../terminals/powershell.ts"

// Launch from the interactive desktop so the target can outlive the daemon job.
const openOnDesktop = Buffer.from(
  `
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject Shell.Application
$hwnd = 0
$desktop = $shell.Windows().FindWindowSW(0, 0, 8, [ref]$hwnd, 1)
if ($null -eq $desktop.Document.Application) { throw 'No interactive Windows desktop is available.' }
$desktop.Document.Application.ShellExecute($env:DEVSTATION_DESKTOP_TARGET, $env:DEVSTATION_DESKTOP_ARGUMENT, $env:SystemRoot, 'open', 1)
[Environment]::Exit(0)
`,
  "utf16le"
).toString("base64")

export async function launchOnDesktop(target: string, argument = "") {
  if (process.platform !== "win32")
    throw new Error("Desktop launch requires Windows.")
  await promisify(execFile)(
    powershell,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-STA",
      "-EncodedCommand",
      openOnDesktop,
    ],
    {
      timeout: 10_000,
      maxBuffer: 32 * 1024,
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
        NODE_ENV: "production",
        DEVSTATION_DESKTOP_TARGET: target,
        DEVSTATION_DESKTOP_ARGUMENT: argument,
      },
    }
  )
}
