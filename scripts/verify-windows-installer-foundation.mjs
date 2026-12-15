import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { parseArgs } from "node:util"
import { run, powershell, system32 } from "./windows-package-process.mjs"
import { readJson, sha256 } from "./windows-package-runtime.mjs"
import {
  artifactDirectory,
  artifactName,
  compileInstaller,
  prepareCompiler,
  withInstallerWorkspace,
} from "./package-windows-installer.mjs"

const { values } = parseArgs({
  options: {
    offline: { type: "boolean" },
    "fixture-only": { type: "boolean" },
  },
})
const standardFlags = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/SP-"]
const foundationId = randomUUID().replaceAll("-", "")
const productId = `DevStation.StageA.${foundationId}`
const description = `DevStation Stage A ${foundationId}`
const registryScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
$id = $env:DEVSTATION_STAGE_A_ID
if ($id -notmatch '^[a-f0-9]{32}$') { throw 'Invalid disposable fixture identity.' }
$name = "DevStation Stage A $id"
$uninstall = "Software\Microsoft\Windows\CurrentVersion\Uninstall\DevStation.StageA.$($id)_is1"
$unrelated = "HKCU:\Software\DevStation.StageA.$($id).Unrelated"
$local = [Environment]::GetFolderPath('LocalApplicationData')
$desk = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) "$name.lnk"
$menu = Join-Path ([Environment]::GetFolderPath('Programs')) "$name.lnk"
if ((Test-Path -LiteralPath $desk) -or (Test-Path -LiteralPath $menu)) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

public static class StageAShellLink {
    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellLinkW {
        [PreserveSig]
        int GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path,
                    int size, IntPtr findData, uint flags);
    }

    public static string Target(string filename) {
        var link = Activator.CreateInstance(
            Type.GetTypeFromCLSID(new Guid("00021401-0000-0000-C000-000000000046")));
        try {
            ((IPersistFile)link).Load(filename, 0);
            var path = new StringBuilder(260);
            Marshal.ThrowExceptionForHR(((IShellLinkW)link).GetPath(path, path.Capacity, IntPtr.Zero, 0));
            return path.ToString();
        } finally {
            Marshal.FinalReleaseComObject(link);
        }
    }
}
'@
}
function Read-Shortcut($path) {
    if (Test-Path -LiteralPath $path -PathType Leaf) {
        return [StageAShellLink]::Target($path)
    }
    return ''
}
switch ($env:DEVSTATION_STAGE_A_ACTION) {
  'create-control' {
    if (Test-Path -LiteralPath $unrelated) { throw 'Control key already exists.' }
    New-Item -Path $unrelated -ErrorAction Stop | Out-Null
    New-ItemProperty -LiteralPath $unrelated -Name 'Sentinel' -Value $id -ErrorAction Stop | Out-Null
  }
  'remove-control' {
    if ((Get-ItemProperty -LiteralPath $unrelated -Name Sentinel -ErrorAction SilentlyContinue).Sentinel -eq $id) {
        Remove-Item -LiteralPath $unrelated -ErrorAction Stop
    }
  }
}
$registration = Get-ItemProperty -LiteralPath "HKCU:\$uninstall" -ErrorAction SilentlyContinue
$state = [ordered]@{
  local = $local
  account = $identity.Name
  isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  build = [Environment]::OSVersion.Version.Build
  desktop = $desk
  startmenu = $menu
  desktopTarget = Read-Shortcut $desk
  startmenuTarget = Read-Shortcut $menu
  hkcu = [bool]$registration
  hklm = Test-Path -LiteralPath "HKLM:\$uninstall"
  installLocation = $registration.InstallLocation
  displayName = $registration.DisplayName
  uninstaller = $registration.UninstallString
  control = (Get-ItemProperty -LiteralPath $unrelated -Name Sentinel -ErrorAction SilentlyContinue).Sentinel
}
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($state | ConvertTo-Json -Compress)))
`

async function windowsState(action = "read") {
  const encoded = await run(
    powershell,
    ["-NoProfile", "-NonInteractive", "-Command", registryScript],
    {
      capture: true,
      env: {
        ...process.env,
        DEVSTATION_STAGE_A_ID: foundationId,
        DEVSTATION_STAGE_A_ACTION: action,
      },
    }
  )
  return JSON.parse(Buffer.from(encoded, "base64").toString("utf8"))
}

async function exists(path) {
  return lstat(path).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false
      throw error
    }
  )
}

function inside(parent, path) {
  const child = relative(parent, path)
  return (
    child &&
    !isAbsolute(child) &&
    child !== ".." &&
    !child.startsWith(`..${sep}`) &&
    resolve(parent, child).toLowerCase() === resolve(path).toLowerCase()
  )
}

async function tempBytes(root) {
  let entries
  for (let attempt = 0; ; attempt++) {
    try {
      entries = await readdir(root, { withFileTypes: true })
      break
    } catch (error) {
      if (error.code === "ENOENT") return 0
      if (error.code !== "EPERM" || attempt === 2) throw error
      await delay(75)
    }
  }
  let bytes = 0
  for (const item of entries) {
    const path = join(root, item.name)
    try {
      if (item.isDirectory()) bytes += await tempBytes(path)
      else if (item.isFile()) bytes += (await lstat(path)).size
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
  }
  return bytes
}

async function assertUnpublished() {
  const state = await windowsState()
  assert(!state.hkcu && !state.hklm, "Unexpected fixture registration")
  assert(
    !(await exists(state.desktop)) && !(await exists(state.startmenu)),
    "Unexpected fixture shortcut"
  )
  return state
}

await withInstallerWorkspace(async (workspace) => {
  const start = performance.now()
  const state = await assertUnpublished()
  assert(
    state.local && state.build >= 26100 && !state.isAdmin,
    "Use a non-elevated Windows 11 x64 build 26100+ account for installer smoke"
  )
  const local = await realpath(state.local)
  const fixtureRoot = join(local, productId)
  const defaultPath = join(fixtureRoot, "Programs", "DevStation")
  const alternate = join(fixtureRoot, "Unicode 日本語 space", "DevStation")
  const interrupted = join(fixtureRoot, "Interrupted", "DevStation")
  const outside = join(local, `${productId}-outside`)
  assert(!(await exists(fixtureRoot)) && !(await exists(outside)))
  const nativeTemp = join(workspace, "scratch")
  await mkdir(nativeTemp)
  const nativeEnvironment = {
    ...process.env,
    TEMP: nativeTemp,
    TMP: nativeTemp,
  }
  const payload = join(workspace, "fixture.cmd")
  await writeFile(
    payload,
    '@echo off\r\necho launched>"%~dp0stage-a-launched.txt"\r\n'
  )
  const digest = await sha256(payload)
  const { compiler } = await prepareCompiler(workspace, values.offline)
  const fixture = await compileInstaller(compiler, workspace, {
    FixtureId: foundationId,
    OutputName: "Stage-A-Fixture",
    PayloadPath: payload,
    PayloadSha256: digest,
    LongestPayloadPath: 35,
  })
  const metrics = {}
  let peakTemporaryBytes = 0
  let samplingError
  let activeSample = Promise.resolve()
  const sample = setInterval(() => {
    activeSample = activeSample
      .then(async () => {
        peakTemporaryBytes = Math.max(
          peakTemporaryBytes,
          await tempBytes(nativeTemp)
        )
      })
      .catch((error) => {
        samplingError = error
      })
  }, 150)
  const log = (label) => join(workspace, `${label}.log`)
  const readLog = async (label) =>
    (await readFile(log(label))).toString().replace(/^\uFEFF/, "")
  async function execute(
    label,
    executable,
    args,
    allowedExitCodes = [0],
    flags = standardFlags
  ) {
    const before = performance.now()
    try {
      await run(executable, [...flags, `/LOG=${log(label)}`, ...args], {
        cwd: workspace,
        env: nativeEnvironment,
        timeout: 90_000,
        allowedExitCodes,
      })
    } catch (error) {
      const diagnostic = await readLog(label).catch(
        () => "No Inno setup log was created."
      )
      throw new Error(
        `${label}: ${error.message}\n${diagnostic.slice(-5000)}`,
        { cause: error }
      )
    }
    metrics[label] = Math.round(performance.now() - before)
    return readLog(label)
  }
  const control = spawn(join(system32, "ping.exe"), ["-t", "127.0.0.1"], {
    windowsHide: true,
    stdio: "ignore",
  })
  let ownsControlKey = false
  let ownsFixtureRoot = false
  try {
    if (!values["fixture-only"]) {
      const build = await readJson(
        join(artifactDirectory, `${artifactName}.build.json`)
      )
      const preview = join(artifactDirectory, `${artifactName}.exe`)
      assert(build.developmentOnly && !build.installsRuntime)
      assert.equal(await sha256(preview), build.installer.sha256)
      assert.match(
        await execute("development-gate", preview, [`/DIR=${outside}`], [7]),
        /development preview blocked before installation/
      )
      assert(!(await exists(outside)))
      const audit = await execute(
        "embedded-runtime-audit",
        preview,
        ["/FOUNDATIONVERIFY=1"],
        [1]
      )
      assert(
        audit.includes(
          `embedded runtime archive verified: ${build.embeddedArchiveSha256}`
        )
      )
    }

    await mkdir(fixtureRoot)
    ownsFixtureRoot = true
    const untouched = join(fixtureRoot, "unrelated")
    await mkdir(untouched)
    const marker = join(untouched, "sentinel.txt")
    await writeFile(marker, foundationId)
    assert.equal((await windowsState("create-control")).control, foundationId)
    ownsControlKey = true
    const redirected = join(fixtureRoot, "redirected")
    await symlink(untouched, redirected, "junction")
    try {
      for (const [label, path] of [
        ["outside", outside],
        ["reparse", join(redirected, "DevStation")],
        ["occupied", untouched],
        ["too-deep", join(fixtureRoot, "x".repeat(227 - fixtureRoot.length))],
      ]) {
        const refusal = await execute(
          `reject-${label}`,
          fixture.executable,
          [`/DIR=${path}`],
          [label === "occupied" ? 7 : 1]
        )
        assert.match(refusal, /Choose a dedicated/)
        await assertUnpublished()
        assert(!(await exists(join(path, "fixture.cmd"))))
      }
    } finally {
      assert((await lstat(redirected)).isSymbolicLink())
      await rm(redirected)
    }

    assert.match(
      await execute(
        "cancel-before-install",
        fixture.executable,
        ["/FOUNDATIONCANCEL=1"],
        [2],
        ["/SP-", "/NORESTART"]
      ),
      /wizard cancelled before installation/
    )
    assert(!(await exists(defaultPath)))
    await assertUnpublished()

    for (const [label, target, flags, desktop, startmenu, finish] of [
      ["default", defaultPath, [], true, true, "skip"],
      [
        "custom-startmenu",
        alternate,
        [`/DIR=${alternate}`, "/TASKS=startmenu"],
        false,
        true,
        null,
      ],
      [
        "custom-desktop",
        alternate,
        [`/DIR=${alternate}`, "/TASKS=desktop"],
        true,
        false,
        "launch",
      ],
    ]) {
      const installLog = await execute(
        `install-${label}`,
        fixture.executable,
        finish ? [...flags, `/FOUNDATIONFINISH=${finish}`] : flags,
        [0],
        finish ? ["/SP-", "/NORESTART"] : standardFlags
      )
      const readiness = installLog.indexOf("fixture readiness verified")
      assert(readiness >= 0, installLog)
      for (const publication of [
        /fixture registration published/,
        ...(desktop ? [/fixture Desktop shortcut published/] : []),
        ...(startmenu ? [/fixture Start Menu shortcut published/] : []),
      ]) {
        assert(
          installLog.search(publication) > readiness,
          `Missing or premature publication: ${publication}`
        )
      }
      assert.equal(await sha256(join(target, "fixture.cmd")), digest)
      if (finish)
        assert(installLog.includes(`fixture completion choice: ${finish}`))
      assert.equal(
        await exists(join(target, "stage-a-launched.txt")),
        finish === "launch",
        "Unexpected fixture launch result"
      )
      const installed = await windowsState()
      const expectedTarget = join(target, "fixture.cmd")
      assert.equal(installed.desktopTarget, desktop ? expectedTarget : "")
      assert.equal(installed.startmenuTarget, startmenu ? expectedTarget : "")
      assert(installed.hkcu && !installed.hklm)
      assert.equal(installed.displayName, description)
      assert.equal(installed.installLocation, target)
      const uninstaller = join(target, "unins000.exe")
      assert.equal(installed.uninstaller, `"${uninstaller}"`)
      assert(inside(fixtureRoot, await realpath(uninstaller)))
      await execute(`uninstall-${label}`, uninstaller, [])
      assert(!(await exists(join(target, "fixture.cmd"))))
      await assertUnpublished()
    }

    async function interruptAt(
      label,
      target,
      flag,
      checkpoint,
      verifyCheckpoint
    ) {
      const interruptStarted = performance.now()
      const child = spawn(
        fixture.executable,
        [
          ...standardFlags,
          `/LOG=${log(label)}`,
          `/DIR=${target}`,
          `/FOUNDATIONINTERRUPT=${flag}`,
        ],
        {
          cwd: workspace,
          env: nativeEnvironment,
          windowsHide: true,
          stdio: "ignore",
        }
      )
      const exited = new Promise((resolve, reject) => {
        child.once("error", reject)
        child.once("close", (code) => resolve(code))
      })
      try {
        let reached = false
        for (
          let attempt = 0;
          attempt < 80 && child.exitCode === null;
          attempt++
        ) {
          if (
            (await exists(log(label))) &&
            (await readLog(label)).includes(checkpoint)
          ) {
            reached = true
            break
          }
          await delay(150)
        }
        assert(reached, `Fixture did not reach ${checkpoint}`)
        await verifyCheckpoint()
      } finally {
        if (child.pid && child.exitCode === null) {
          await run(
            join(system32, "taskkill.exe"),
            ["/pid", String(child.pid), "/t", "/f"],
            { timeout: 10_000 }
          )
        }
        assert.notEqual(await exited, 0, "Interrupted Setup reported success")
      }
      assert.equal(await sha256(join(target, "fixture.cmd")), digest)
      metrics[label] = Math.round(performance.now() - interruptStarted)
    }

    await interruptAt(
      "interrupt-before-publication",
      interrupted,
      "1",
      "payload copied, publication pending",
      assertUnpublished
    )
    await assertUnpublished()
    await execute(
      "reject-interrupted-destination",
      fixture.executable,
      [`/DIR=${interrupted}`],
      [7]
    )

    const partial = join(fixtureRoot, "Partial publication", "DevStation")
    const verifyPartialPublication = async () => {
      const partialState = await windowsState()
      assert.equal(partialState.desktopTarget, join(partial, "fixture.cmd"))
      assert(
        !partialState.hkcu &&
          !partialState.hklm &&
          !(await exists(partialState.startmenu))
      )
    }
    await interruptAt(
      "interrupt-after-first-shortcut",
      partial,
      "desktop",
      "first shortcut published, registration pending",
      verifyPartialPublication
    )
    await verifyPartialPublication()
    const expectedLink = await lstat(state.desktop)
    assert(expectedLink.isFile() && !expectedLink.isSymbolicLink())
    await rm(state.desktop)
    await assertUnpublished()
    assert.equal(await readFile(marker, "utf8"), foundationId)
    assert.equal((await windowsState()).control, foundationId)
    assert.equal(
      control.exitCode,
      null,
      "Setup terminated an unrelated control process"
    )
  } finally {
    clearInterval(sample)
    await activeSample
    const cleanupStarted = performance.now()
    control.kill()
    if (ownsControlKey) await windowsState("remove-control")
    if (ownsFixtureRoot) {
      assert.equal(await realpath(fixtureRoot), fixtureRoot)
      const installed = await windowsState()
      if (installed.hkcu) {
        const expectedUninstaller = join(
          installed.installLocation,
          "unins000.exe"
        )
        assert(inside(fixtureRoot, await realpath(expectedUninstaller)))
        assert.equal(installed.uninstaller, `"${expectedUninstaller}"`)
        await execute("cleanup-uninstall", expectedUninstaller, [])
      }
      const shortcuts = await windowsState()
      for (const [path, target] of [
        [shortcuts.desktop, shortcuts.desktopTarget],
        [shortcuts.startmenu, shortcuts.startmenuTarget],
      ]) {
        if (!(await exists(path))) continue
        assert(
          target && inside(fixtureRoot, target),
          "Refusing to remove an unrelated shortcut"
        )
        const file = await lstat(path)
        assert(file.isFile() && !file.isSymbolicLink())
        await rm(path)
      }
      await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 4 })
    }
    await assertUnpublished()
    assert(!(await exists(fixtureRoot)) && !(await exists(outside)))
    assert.notEqual((await windowsState()).control, foundationId)
    metrics.cleanupMilliseconds = Math.round(performance.now() - cleanupStarted)
  }
  if (samplingError) throw samplingError
  console.log(
    JSON.stringify(
      {
        windowsBuild: state.build,
        standardUserToken: !state.isAdmin,
        fixtureCompilationMilliseconds: fixture.compilationMilliseconds,
        smokeMilliseconds: Math.round(performance.now() - start),
        peakTemporaryBytes,
        casesMilliseconds: metrics,
      },
      null,
      2
    )
  )
})
