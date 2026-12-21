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

type StartupCommand = { executable: string; args: string[] }

export function buildPowershellArguments(startup?: StartupCommand) {
  const commands: string[] = powershellInboxImports.map(
    ([, command]) => command
  )
  if (startup) {
    const data = Buffer.from(JSON.stringify(startup), "utf8").toString("base64")
    commands.push(
      `& { $launch = Microsoft.PowerShell.Utility\\ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}'))); ` +
        "$launchArgs = [string[]]$launch.args; & ([string]$launch.executable) @launchArgs; " +
        "if ($LASTEXITCODE -ne 0) { [Console]::WriteLine(('npm exited with code {0}.' -f $LASTEXITCODE)) } }"
    )
  }
  return [
    "-NoLogo",
    "-NoProfile",
    "-NoExit",
    "-EncodedCommand",
    Buffer.from(commands.join("; "), "utf16le").toString("base64"),
  ]
}

export const powershellArguments = buildPowershellArguments()
