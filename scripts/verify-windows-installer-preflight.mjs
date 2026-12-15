import assert from "node:assert/strict"
import { readFile, realpath } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import {
  buildSetupBridge,
  prepareCompiler,
  resolveBridgeCompiler,
  withInstallerWorkspace,
} from "./package-windows-installer.mjs"
import {
  checkInstallerToken,
  installerStage,
} from "./windows-installer-fixtures.mjs"
import { powershell, run } from "./windows-package-process.mjs"
import {
  nodeRelease,
  verifyNodeExecutable,
  verifyX64Executable,
} from "./windows-package-runtime.mjs"

const { values } = parseArgs({
  options: {
    runtime: { type: "string" },
    group: { type: "string", default: "all" },
    offline: { type: "boolean" },
  },
})

assert.equal(process.arch, "x64")
assert.equal(process.versions.node, nodeRelease.version)
assert(["all", "token", "compiler"].includes(values.group))
assert(!values.runtime || values.group === "all")

console.log(
  JSON.stringify(
    await installerStage("Restricted token verification", checkInstallerToken)
  )
)
await withInstallerWorkspace(async (workspace) => {
  if (values.runtime) {
    await installerStage(
      "Imported runtime executable verification",
      async () => {
        const runtime = await realpath(resolve(values.runtime))
        await verifyNodeExecutable(join(runtime, "node", "node.exe"))
        await verifyX64Executable(join(runtime, "DevStation.exe"))
        await verifyX64Executable(
          join(runtime, "installer", "DevStation.Setup.exe")
        )
      }
    )
  }
  if (values.group === "all" || values.group === "compiler") {
    const compiler = async () => {
      const toolchain = await resolveBridgeCompiler(workspace)
      console.log(JSON.stringify({ bridgeCompiler: toolchain.provenance }))
      await installerStage("Native x64 bridge compilation", () =>
        buildSetupBridge(workspace, toolchain)
      )
    }
    const inno = async () => {
      const { provenance } = await installerStage(
        "Inno Setup verification",
        () => prepareCompiler(workspace, values.offline)
      )
      console.log(JSON.stringify({ innoSetup: provenance }))
    }
    if (values.group === "compiler") {
      await independentChecks([compiler(), inno()])
      return
    }
    await compiler()
    await inno()
  }

  const fixture = join(workspace, "private-fixture")
  const aclProbe = `
    $ErrorActionPreference = 'Stop'
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetOwner($user)
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in @($user, $system)) {
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    $path = $env:DEVSTATION_PREFLIGHT_FIXTURE
    $null = [IO.Directory]::CreateDirectory($path, $acl)
    $actual = [IO.Directory]::GetAccessControl($path)
    $rules = @($actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
    if ($actual.GetOwner([Security.Principal.SecurityIdentifier]) -ne $user -or
        -not $actual.AreAccessRulesProtected -or $rules.Count -ne 2 -or
        @($rules | Where-Object { $_.IsInherited -or $_.AccessControlType -ne 'Allow' -or
          $_.FileSystemRights -ne 'FullControl' -or $_.IdentityReference -notin @($user,$system) }).Count) {
      throw 'Unexpected private installer fixture owner or ACL'
    }
    [IO.File]::WriteAllText([IO.Path]::Combine($path, 'owner-probe.txt'), 'verified')
  `
  await installerStage("Private fixture ACL verification", async () => {
    await run(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(aclProbe, "utf16le").toString("base64"),
      ],
      {
        env: { ...process.env, DEVSTATION_PREFLIGHT_FIXTURE: fixture },
        timeout: 15_000,
      }
    )
    assert.equal(
      await readFile(join(fixture, "owner-probe.txt"), "utf8"),
      "verified"
    )
  })
})

async function independentChecks(checks) {
  const failures = (await Promise.allSettled(checks))
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason)
  if (failures.length)
    throw new AggregateError(failures, "Installer diagnostic checks failed")
}
