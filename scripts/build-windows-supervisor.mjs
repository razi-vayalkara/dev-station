import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

if (process.platform === "win32") {
  const compiler = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe")
  if (!existsSync(compiler)) throw new Error("Building the Windows job supervisor requires the Windows .NET Framework 4.x x64 C# compiler.")
  const directory = fileURLToPath(new URL("../dist/daemon/windows", import.meta.url))
  mkdirSync(directory, { recursive: true })
  for (const [sourceName, outputName, ...options] of [
    ["JobSupervisor.cs", "DevStation.JobSupervisor.exe"],
    ["PortManager.cs", "DevStation.PortManager.exe"],
    ["TerminalSupervisor.cs", "DevStation.TerminalSupervisor.exe"],
    ["FolderPicker.cs", "DevStation.FolderPicker.exe", "/reference:System.Windows.Forms.dll"],
  ]) {
    const source = fileURLToPath(new URL(`../daemon/windows/${sourceName}`, import.meta.url))
    const result = spawnSync(compiler, ["/nologo", "/warnaserror+", "/optimize+", "/platform:x64", ...options, `/out:${join(directory, outputName)}`, source], { stdio: "inherit", windowsHide: true })
    if (result.error) throw result.error
    if (result.status !== 0) process.exitCode = result.status ?? 1
  }
}
