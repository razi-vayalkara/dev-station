import { join } from "node:path"

export const powershell = join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe"
)

// PSHOME is the installation directory of the Windows PowerShell executable.
// Load its inbox Utility commands without depending on module discovery.
export const powershellInitialization = String.raw`Microsoft.PowerShell.Core\Import-Module -Name ($PSHOME + '\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1') -Global -ErrorAction Stop`

export const powershellArguments = [
  "-NoLogo",
  "-NoProfile",
  "-NoExit",
  "-EncodedCommand",
  Buffer.from(powershellInitialization, "utf16le").toString("base64"),
]
