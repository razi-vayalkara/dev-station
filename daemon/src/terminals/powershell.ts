import { join } from "node:path"

export const powershell = join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe"
)

// PSHOME is the installation directory of the Windows PowerShell executable.
// Load these inbox commands without depending on cold module discovery.
export const powershellInboxImports = ["Utility", "Management"].map((name) => {
  const moduleName = `Microsoft.PowerShell.${name}`
  return [
    name,
    `Microsoft.PowerShell.Core\\Import-Module -Name ($PSHOME + '\\Modules\\${moduleName}\\${moduleName}.psd1') -Global -ErrorAction Stop`,
  ] as const
})

export const powershellArguments = [
  "-NoLogo",
  "-NoProfile",
  "-NoExit",
  "-EncodedCommand",
  Buffer.from(
    powershellInboxImports.map(([, command]) => command).join("; "),
    "utf16le"
  ).toString("base64"),
]
