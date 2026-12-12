import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import pg from "pg"
import { WebSocket } from "ws"
import {
  buildSetupBridge,
  joinInstallerPreparation,
  compileLifecycleInstaller,
  installerRoot,
  prepareArchive,
  resolveBridgeCompiler,
  prepareCompiler,
  verifiedInstallerInput,
  withInstallerWorkspace,
} from "./package-windows-installer.mjs"
import { powershell, run, system32 } from "./windows-package-process.mjs"
import { manifestName, sha256 } from "./windows-package-runtime.mjs"
import { withSmokeCleanup } from "./windows-launcher-fixtures.mjs"

const closeBrowserScript = String.raw`
$ErrorActionPreference = 'Stop'
$stamp = ConvertFrom-Json $env:DEVSTATION_STAGE_E_BROWSER
$profile = $env:DEVSTATION_STAGE_E_PROFILE
$proc = Get-Process -Id ([int]$stamp.pid) -ErrorAction SilentlyContinue
if (-not $proc) { exit 0 }
$null = $proc.Handle
if ($proc.HasExited -or $proc.Path -ne $stamp.image -or $proc.StartTime.ToUniversalTime().ToFileTimeUtc() -ne [long]$stamp.created) { exit 0 }
$record = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $proc.Id)
$escaped = [regex]::Escape($profile)
if ($proc.ProcessName -ne 'chrome' -or $record.CommandLine -notmatch ('(?:^|\s)(?:"--user-data-dir=' + $escaped + '"|--user-data-dir="' + $escaped + '"|--user-data-dir=' + $escaped + ')(?=\s|$)')) {
  throw 'Cannot verify the disposable Chrome profile.'
}
try {
  if (-not $proc.CloseMainWindow() -or -not $proc.WaitForExit(5000)) { if (-not $proc.HasExited) { $proc.Kill() } }
  if (-not $proc.WaitForExit(15000)) {
    $remaining = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $proc.Id)
    if ($remaining -and $remaining.ExecutablePath -eq $stamp.image -and $remaining.CommandLine -match $escaped) {
      throw 'Disposable Chrome did not exit.'
    }
  }
} catch { if (-not $proc.HasExited) { throw } }
`

const windowsInspection = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$id = $env:DEVSTATION_STAGE_D_FIXTURE
if ($id -notmatch '^[a-f0-9]{32}$') { throw 'Invalid fixture identity' }
$scope = "DevStation.StageD.$id"
$root = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) $scope
$desktop = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) "$scope.lnk"
$menu = Join-Path ([Environment]::GetFolderPath('Programs')) "$scope.lnk"
$reg = "Software\Microsoft\Windows\CurrentVersion\Uninstall\$($scope)_is1"
$entry = Get-ItemProperty -LiteralPath "HKCU:\$reg" -ErrorAction SilentlyContinue
$control = "HKCU:\Software\$scope.Unrelated"
$journalFile = Join-Path $root 'Config\Setup\installation-transaction.json'
if ((Test-Path -LiteralPath $desktop) -or (Test-Path -LiteralPath $menu)) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

public static class StageDLink {
    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ILink {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size, IntPtr findData, uint flags);
        void GetIDList(out IntPtr item);
        void SetIDList(IntPtr item);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder value, int size);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string value);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder value, int size);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string value);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder value, int size);
    }

    public static string[] Read(string file) {
        var instance = Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("00021401-0000-0000-C000-000000000046")));
        try {
            ((IPersistFile)instance).Load(file, 0);
            var link = (ILink)instance;
            var value = new StringBuilder(1024);
            link.GetPath(value, value.Capacity, IntPtr.Zero, 4);
            string target = value.ToString();
            link.GetArguments(value, value.Capacity);
            string arguments = value.ToString();
            link.GetDescription(value, value.Capacity);
            return new [] { target, arguments, value.ToString() };
        } finally {
            Marshal.FinalReleaseComObject(instance);
        }
    }
}
'@
}
function Link($path) {
  if (Test-Path -LiteralPath $path -PathType Leaf) {
    if ((Get-Item -LiteralPath $path).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) { throw 'Redirected fixture shortcut' }
    $link = [StageDLink]::Read($path)
    return @{ target = $link[0]; arguments = $link[1]; description = $link[2] }
  }
  return @{}
}
$d = Link $desktop
$m = Link $menu
if ($env:DEVSTATION_STAGE_D_ACTION -eq 'control') {
  if (Test-Path -LiteralPath $control) { throw 'Occupied control key' }
  New-Item -Path $control | Out-Null
  New-ItemProperty -LiteralPath $control -Name Identity -Value $id | Out-Null
}
if ($env:DEVSTATION_STAGE_D_ACTION -eq 'cleanup') {
  if ($entry -or $d.Count -or $m.Count) {
    $journal = Get-Content -LiteralPath $journalFile -Encoding UTF8 -Raw | ConvertFrom-Json
    $owner = ([Guid]$journal.id).ToString('N')
    $destination = [string]$journal.destination
    foreach ($link in @($d,$m)) {
      if ($link.Count -and ($link.target -ne (Join-Path $destination 'DevStation.exe') -or
          $link.arguments -ne '' -or $link.description -ne "DevStation installation $owner")) {
        throw 'Unverified shortcut ownership'
      }
    }
    if ($entry -and ($entry.DevStationInstallationId -ne $owner -or $entry.InstallLocation -ne $destination)) {
      throw 'Unverified registration ownership'
    }
    if ($entry) { Remove-Item -LiteralPath "HKCU:\$reg" }
    if ($d.Count) { Remove-Item -LiteralPath $desktop }
    if ($m.Count) { Remove-Item -LiteralPath $menu }
  }
  if ((Get-ItemProperty -LiteralPath $control -ErrorAction SilentlyContinue).Identity -eq $id) {
    Remove-Item -LiteralPath $control
  }
}
[ordered]@{
  root = $root; account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  administrator = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(544)
  occupied = Test-Path -LiteralPath $root
  control = (Get-ItemProperty -LiteralPath $control -ErrorAction SilentlyContinue).Identity
  displayName = $entry.DisplayName; location = $entry.InstallLocation
  uninstaller = $entry.UninstallString
  machine = Test-Path -LiteralPath "HKLM:\$reg"
  desktop = $d; menu = $m; desktopPath = $desktop; menuPath = $menu
} | ConvertTo-Json -Compress
`

async function exists(path) {
  return lstat(path).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false
      throw error
    }
  )
}

async function waitFor(test, timeoutMilliseconds) {
  const end = performance.now() + timeoutMilliseconds
  while (performance.now() < end) {
    if (await test()) return true
    await delay(180)
  }
  return false
}

export async function installerFixtureState(fixture, action = "read") {
  return JSON.parse(
    await run(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(windowsInspection, "utf16le").toString("base64"),
      ],
      {
        capture: true,
        env: {
          ...process.env,
          DEVSTATION_STAGE_D_FIXTURE: fixture,
          DEVSTATION_STAGE_D_ACTION: action,
        },
      }
    )
  )
}

export async function verifyInstallerLifecycle({
  admin,
  primary,
  caFile,
  wrongCa,
  runtimeRoot,
  major,
  freshOnly = false,
  sqliteCutover = false,
  interruptionOnly = false,
  maintenance = false,
  upgradeRuntime,
  schemaUpgrade,
  schemaOnly = false,
  retentionOnly = false,
  rollbackOnly = false,
  compatibleOnly = false,
  downloadCompiler = false,
  verifyExpiredConsent = false,
  consentOnly = false,
}) {
  const started = performance.now()
  const fixture = randomUUID().replaceAll("-", "")
  const scope = "DevStation.StageD." + fixture
  const state = (action = "read") => installerFixtureState(fixture, action)
  const original = await state()
  assert(
    !original.administrator &&
      !original.machine &&
      !original.occupied &&
      !original.displayName
  )
  const install = join(
    original.root,
    "Programs",
    major === "17" ? "Équipe 日本語" : "DevStation"
  )
  const launcher = join(install, "DevStation.exe")
  const marker = join(original.root, "Config", "Setup", "activation.json")
  const database =
    major === "18"
      ? freshOnly || interruptionOnly
        ? "devstation"
        : "stage_d_default_install"
      : "stage_d_unicode_install"
  const databaseExists = async () =>
    (
      await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [
        database,
      ])
    ).rowCount
  assert.equal(await databaseExists(), 0)
  await withInstallerWorkspace(async (workspace) => {
    const head = (
      await run("git", ["rev-parse", "HEAD"], {
        cwd: installerRoot,
        capture: true,
      })
    ).trim()
    const manifest = await verifiedInstallerInput(
      runtimeRoot,
      await sha256(join(runtimeRoot, manifestName)),
      head
    )
    const toolchain = await resolveBridgeCompiler(workspace)
    const { compiler, provenance } = await prepareCompiler(
      workspace,
      !downloadCompiler
    )
    console.log(
      JSON.stringify({
        compiler: provenance.version,
        acquisitionMilliseconds: provenance.acquisitionMilliseconds,
        verificationAndExtractionMilliseconds:
          provenance.verificationAndExtractionMilliseconds,
      })
    )
    const [payload, bridge] = await joinInstallerPreparation([
      prepareArchive(workspace, runtimeRoot, manifest),
      buildSetupBridge(workspace, toolchain),
    ])
    const build = await compileLifecycleInstaller(
      compiler,
      workspace,
      runtimeRoot,
      manifest,
      payload,
      bridge,
      fixture
    )
    let upgrade
    if (upgradeRuntime) {
      assert(maintenance)
      const folder = join(workspace, "upgrade")
      await mkdir(folder)
      const next = await verifiedInstallerInput(
        upgradeRuntime,
        await sha256(join(upgradeRuntime, manifestName)),
        head
      )
      assert.notEqual(next.build.version, manifest.build.version)
      const payload = await prepareArchive(folder, upgradeRuntime, next)
      const setup = await compileLifecycleInstaller(
        compiler,
        folder,
        upgradeRuntime,
        next,
        payload,
        bridge,
        fixture
      )
      upgrade = { setup, payload, manifest: next }
    }
    await state("control")
    const controlFile = join(workspace, "unrelated-control.txt")
    await writeFile(controlFile, fixture, { flag: "wx" })
    let active
    let pipe
    let finishServer
    let finishConnection
    let liveLauncher
    let browserStamp
    let terminalSocket
    const profile = join(original.root, "Browser")
    async function closeOwnedBrowser() {
      if (!browserStamp) return
      await run(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(closeBrowserScript, "utf16le").toString("base64"),
        ],
        {
          env: {
            ...process.env,
            DEVSTATION_STAGE_E_BROWSER: JSON.stringify(browserStamp),
            DEVSTATION_STAGE_E_PROFILE: profile,
          },
        }
      )
      browserStamp = undefined
    }
    const unrelated = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore", windowsHide: true }
    )
    async function stopOwnedSetup() {
      if (!active || active.process.exitCode !== null || !active.process.pid)
        return
      await run(
        join(system32, "taskkill.exe"),
        ["/PID", String(active.process.pid), "/T", "/F"],
        {
          cwd: workspace,
          allowedExitCodes: [0, 128],
        }
      )
      await active.exited
      const logs = await active.logs()
      const temp = await realpath(tmpdir())
      const directories = new Set(
        Array.from(
          logs.matchAll(
            /Extracting temporary file: (.+\\is-[A-Z0-9]+\.tmp)\\DevStation\.Setup\.exe/g
          ),
          (match) => match[1]
        )
      )
      for (const loggedDirectory of directories) {
        // Inno may log an 8.3 spelling of the runner's temporary directory.
        const parent = await realpath(dirname(loggedDirectory))
        assert.equal(parent.toLowerCase(), temp.toLowerCase())
        const directory = join(temp, basename(loggedDirectory))
        if (await exists(directory)) {
          assert.equal(
            (await realpath(directory)).toLowerCase(),
            directory.toLowerCase()
          )
          assert(
            (await exists(join(directory, "DevStation.Setup.exe"))) ||
              (await exists(join(directory, "DevStation.SetupBridge.dll")))
          )
          await rm(directory, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 150,
          })
        }
      }
    }
    async function begin(
      label,
      {
        password = primary.password,
        mode = "install",
        pause = "none",
        maintain = false,
        selected = build,
        checkFinish = false,
        schema,
        certificate = caFile,
      } = {}
    ) {
      const contents =
        [
          major === "17" ? "localhost" : primary.host,
          primary.port,
          primary.user,
          password,
          database,
          major === "17" ? certificate : "",
          "",
          mode,
          pause,
          schema?.receipt ?? "",
          schema?.archive ?? "",
          schema?.passphrase ?? "",
          "end",
        ].join("\r\n") + "\r\n"
      const server = createServer((socket) => {
        socket.on("error", () => socket.destroy())
        socket.end(Buffer.from(contents, "utf16le"))
        server.close()
      })
      pipe = server
      server.listen("\\\\.\\pipe\\" + scope)
      await once(server, "listening")
      const log = join(workspace, label + ".log")
      const clock = performance.now()
      const child = spawn(
        selected.executable,
        [
          "/SP-",
          "/FIXTUREAUTO=1",
          ...(maintain ? ["/FIXTUREMAINT=1"] : []),
          ...(checkFinish ? ["/FIXTURECHECKFINISH=1"] : []),
          "/LOG=" + log,
          ...(major === "17" ? ["/DIR=" + install] : []),
        ],
        { cwd: workspace, stdio: "ignore", windowsHide: false }
      )
      const exited = once(child, "exit").then(([code]) => code)
      const logs = () => readFile(log, "utf8").catch(() => "")
      active = { process: child, exited, logs }
      const observe = async (phrase, budget = 600_000) => {
        await waitFor(async () => {
          const text = await logs()
          return (
            text.includes(phrase) ||
            child.exitCode !== null ||
            /CurStepChanged raised|PrepareToInstall failed|Log closed\./.test(
              text
            )
          )
        }, budget)
        const completed = await logs()
        if (!completed.includes(phrase)) {
          const diagnostics = completed
            .split(/\r?\n/)
            .filter((line) =>
              /Stage D|Exception|Error|Status|abort/i.test(line)
            )
          if (completed.includes("PROBE_CLEANUP")) {
            const launcherLog = join(original.root, "Logs", "launcher.log")
            const probe = await readFile(launcherLog, "utf8").catch(() => "")
            diagnostics.push(
              ...probe
                .split(/\r?\n/)
                .filter((line) =>
                  /CLEANUP_(?:VERIFIED|UNCERTAIN)|LISTENER_(?:REPLACEMENT|CHECK_FAILED)|STARTING/.test(
                    line
                  )
                )
                .slice(-8)
            )
          }
          throw new Error(
            label +
              " did not reach checkpoint\n" +
              diagnostics.slice(-16).join("\n")
          )
        }
      }
      return { observe, exited, logs, clock }
    }
    await withSmokeCleanup(
      async () => {
        let initial
        if (interruptionOnly && major === "17") {
          assert(
            wrongCa,
            "Publication verification requires a wrong-CA fixture"
          )
          const rejected = await begin("wrong-tls-ca", {
            certificate: wrongCa,
            mode: "reject",
          })
          await rejected.observe(
            "disposable preview declined DB_TLS_VERIFICATION_FAILED"
          )
          await rejected.exited
          assert(!(await exists(marker)) && !(await exists(launcher)))
          assert.equal(await databaseExists(), 0)
        }
        if (!freshOnly && !interruptionOnly) {
          const wrong = await begin("wrong-password", {
            password: randomUUID(),
            mode: "reject",
          })
          await wrong.observe(
            "disposable preview declined DB_AUTHENTICATION_FAILED"
          )
          await wrong.exited
          assert(!(await exists(marker)))
          const cancel = await begin("cancel", { mode: "cancel" })
          await cancel.observe("disposable authorization cancelled")
          await cancel.exited
          assert.equal(await databaseExists(), 0)
        }
        if (!freshOnly) {
          initial = await begin("interrupt", { pause: "desktop" })
          await initial.observe("verified runtime readiness")
          assert(
            await waitFor(() => exists(original.desktopPath), 180_000),
            "Desktop interruption checkpoint"
          )
          assert(!(await exists(marker)) && !(await exists(original.menuPath)))
          await stopOwnedSetup()
          assert(await exists(original.desktopPath))
        }
        const resume = await begin(freshOnly ? "fresh" : "resume")
        await resume.observe("verified runtime readiness")
        await resume.observe("activation committed", 240_000)
        assert.equal(await resume.exited, 0)
        const acceptance = await state()
        const binding = JSON.parse(await readFile(marker, "utf8"))
        assert.equal(binding.runtimeRoot, install)
        assert.equal(binding.database.selection.database, database)
        assert.equal(binding.manifestSha256, payload.stagedManifestSha256)
        assert.equal(acceptance.displayName, scope)
        assert.equal(acceptance.location, install)
        assert.equal(acceptance.desktop.target, launcher)
        assert.equal(acceptance.menu.target, launcher)
        assert.equal(acceptance.desktop.arguments, "")
        assert.equal(acceptance.menu.arguments, "")
        assert.equal(acceptance.control, fixture)
        assert.equal(await readFile(controlFile, "utf8"), fixture)
        assert(!acceptance.machine && unrelated.exitCode === null)
        const installed = Math.round(performance.now() - resume.clock)
        if (maintenance) {
          const configPath = join(original.root, "Config", "current.json")
          const initialConfiguration = await sha256(configPath)
          const privateSecrets = join(
            original.root,
            "Config",
            "gen-" + binding.generation.replaceAll("-", ""),
            "secrets.bin"
          )
          const initialSecrets = await sha256(privateSecrets)
          const profileFile = join(
            original.root,
            "Browser",
            "fixture-preserved.txt"
          )
          await writeFile(profileFile, fixture, { flag: "wx" })
          const passphrase = randomBytes(32).toString("base64url")
          let selectedFixtureManifest = manifest
          async function fixtureHelper(operation, fields) {
            const helper = join(install, "Maintenance", "DevStation.Setup.exe")
            assert.equal(
              await sha256(helper),
              selectedFixtureManifest.files.find(
                ({ path }) => path === "installer/DevStation.Setup.exe"
              ).sha256
            )
            const result = spawn(helper, [], {
              cwd: install,
              windowsHide: true,
              stdio: ["pipe", "pipe", "ignore"],
            })
            const completed = once(result, "close")
            let output = ""
            result.stdout.setEncoding("utf8").on("data", (chunk) => {
              if (output.length < 8192) output += chunk
            })
            result.stdin.end(
              JSON.stringify({
                operation,
                fixture,
                ...fields,
              }) + "\n"
            )
            const stop = setTimeout(() => result.kill(), 10_000)
            try {
              await completed
              return JSON.parse(output)
            } finally {
              clearTimeout(stop)
            }
          }
          const keyBackup = (operation, secret, backupId) =>
            fixtureHelper(operation, {
              passphrase: secret,
              ...(backupId ? { backupId } : {}),
            })
          const keyStarted = performance.now()
          const key = await keyBackup("maint-backup-key", passphrase)
          assert.equal(key.state, "backup-key-verified")
          assert.equal(
            key.backupFile,
            join(
              original.root,
              "Backups",
              "environment-key-" + key.backupId.replaceAll("-", "") + ".json"
            )
          )
          assert.equal(
            (await keyBackup("maint-check-key", passphrase, key.backupId))
              .state,
            "backup-key-verified"
          )
          assert.equal(
            (
              await keyBackup(
                "maint-check-key",
                randomBytes(32).toString("base64url"),
                key.backupId
              )
            ).code,
            "BACKUP_DECRYPTION_FAILED"
          )
          const keyBackupMilliseconds = Math.round(
            performance.now() - keyStarted
          )
          const keyBackupDigest = await sha256(key.backupFile)
          let repairMilliseconds
          if (!retentionOnly && !rollbackOnly && !consentOnly && !schemaOnly) {
            const damagedFile = join(install, "build-info.json")
            const hashBeforeDamage = await sha256(damagedFile)
            await writeFile(damagedFile, "corrupt", { flag: "w" })
            const repair = await begin("repair", { maintain: true })
            await repair.observe("Stage E: verified replacement readiness")
            await repair.observe("activation committed", 240_000)
            assert.equal(await repair.exited, 0)
            assert.equal(await sha256(damagedFile), hashBeforeDamage)
            assert.equal(await sha256(configPath), initialConfiguration)
            assert.equal(await sha256(privateSecrets), initialSecrets)
            assert.equal(await readFile(profileFile, "utf8"), fixture)
            repairMilliseconds = Math.round(performance.now() - repair.clock)
          }
          let upgradeMilliseconds
          let recoveryMilliseconds
          let rollbackMilliseconds
          let selectedBinding = binding
          if (upgrade && !schemaUpgrade && !compatibleOnly) {
            const failed = await begin("readiness-failed", {
              maintain: true,
              selected: upgrade.setup,
              pause: "readiness-failure",
            })
            await failed.observe(
              "Stage E: disposable replacement readiness failure"
            )
            assert(
              await waitFor(() => active.process.exitCode !== null, 30_000)
            )
            assert(!(await exists(marker)))
            assert(await exists(launcher))
            const drift = new pg.Client({ ...primary, database, ssl: false })
            await drift.connect()
            try {
              const { rows } = await drift.query(
                "SELECT oid::text AS oid FROM pg_database WHERE datname=current_database()"
              )
              assert.equal(rows[0].oid, binding.database.oid)
              await drift.query(
                "CREATE TABLE public.stage_e_rollback_blocker (id integer)"
              )
              try {
                const blocked = await begin("rollback-incompatible", {
                  maintain: true,
                  selected: upgrade.setup,
                  mode: "rollback",
                })
                await blocked.observe(
                  "Stage E: disposable rollback rejected DB_MAINTENANCE_SCHEMA_INCOMPATIBLE"
                )
                assert(
                  await waitFor(() => active.process.exitCode !== null, 30_000)
                )
                assert(!(await exists(marker)))
                assert.equal(await sha256(configPath), initialConfiguration)
              } finally {
                await drift.query("DROP TABLE public.stage_e_rollback_blocker")
              }
            } finally {
              await drift.end()
            }
            const rollback = await begin("rollback", {
              maintain: true,
              selected: upgrade.setup,
              mode: "rollback",
            })
            await rollback.observe("Stage E: disposable rollback verified")
            assert(
              await waitFor(() => active.process.exitCode !== null, 30_000)
            )
            rollbackMilliseconds = Math.round(
              performance.now() - rollback.clock
            )
            assert.deepEqual(
              JSON.parse(await readFile(marker, "utf8")),
              binding
            )
            assert.equal(await sha256(configPath), initialConfiguration)
            assert.equal(await sha256(privateSecrets), initialSecrets)
            assert.equal(await readFile(profileFile, "utf8"), fixture)
            if (rollbackOnly) {
              const restored = await state()
              assert.equal(restored.uninstaller, acceptance.uninstaller)
              assert.deepEqual(restored.desktop, acceptance.desktop)
              assert.deepEqual(restored.menu, acceptance.menu)
              assert.equal(restored.control, fixture)
              assert.equal(await readFile(controlFile, "utf8"), fixture)
              assert.equal(await databaseExists(), 1)
              assert(unrelated.exitCode === null && !restored.machine)
              console.log(
                JSON.stringify({
                  major,
                  rollbackMilliseconds,
                  rollbackFixtureMilliseconds: Math.round(
                    performance.now() - started
                  ),
                })
              )
              return
            }
          }
          if (upgrade) {
            const evidence = schemaUpgrade
              ? await schemaUpgrade.backup({
                  binding,
                  nextManifest: upgrade.payload.stagedManifestSha256,
                  keyBackupId: key.backupId,
                })
              : undefined
            const interrupted = await begin("interrupted-upgrade", {
              maintain: true,
              selected: upgrade.setup,
              pause: "evacuated",
              schema: evidence && { ...evidence, passphrase },
            })
            const journal = join(
              original.root,
              "Config",
              "Setup",
              "maintenance.json"
            )
            assert(
              await waitFor(async () => {
                if (!(await exists(journal))) return false
                const check = JSON.parse(await readFile(journal, "utf8"))
                return (
                  check.phase === "placing" &&
                  !(await exists(marker)) &&
                  !(await exists(launcher))
                )
              }, 600_000),
              "Disposable upgrade did not reach the durable evacuation checkpoint"
            )
            const interruptedMilliseconds = Math.round(
              performance.now() - interrupted.clock
            )
            await stopOwnedSetup()
            const upgrading = await begin("upgrade", {
              maintain: true,
              selected: upgrade.setup,
            })
            await upgrading.observe("Stage E: verified replacement readiness")
            await upgrading.observe("activation committed", 240_000)
            assert.equal(await upgrading.exited, 0)
            recoveryMilliseconds = Math.round(
              performance.now() - upgrading.clock
            )
            upgradeMilliseconds = interruptedMilliseconds + recoveryMilliseconds
            selectedBinding = {
              ...binding,
              manifestSha256: upgrade.payload.stagedManifestSha256,
            }
            selectedFixtureManifest = upgrade.manifest
            assert.deepEqual(
              JSON.parse(await readFile(marker, "utf8")),
              selectedBinding
            )
            await schemaUpgrade?.verify(selectedBinding)
            const oldInstaller = await begin("downgrade", { maintain: true })
            await oldInstaller.observe(
              "Stage E: disposable downgrade rejected",
              60_000
            )
            await oldInstaller.exited
            if (schemaOnly || compatibleOnly) {
              assert.equal(await sha256(configPath), initialConfiguration)
              assert.equal(await sha256(privateSecrets), initialSecrets)
              assert.equal(await sha256(key.backupFile), keyBackupDigest)
              assert.equal(await readFile(profileFile, "utf8"), fixture)
              assert.equal((await state()).control, fixture)
              assert.equal(await readFile(controlFile, "utf8"), fixture)
              assert(unrelated.exitCode === null)
              console.log(
                JSON.stringify({
                  major,
                  repairMilliseconds,
                  upgradeMilliseconds,
                  recoveryMilliseconds,
                  upgradeFixtureMilliseconds: Math.round(
                    performance.now() - started
                  ),
                })
              )
              return
            }
          }
          const instance = join(original.root, "State", "instance.json")
          async function startInstalledRuntime() {
            const child = spawn(launcher, [], {
              cwd: install,
              stdio: "ignore",
              windowsHide: false,
            })
            liveLauncher = { child, exit: once(child, "close") }
            let identity
            assert(
              await waitFor(async () => {
                if (!(await exists(instance))) return false
                const state = JSON.parse(await readFile(instance, "utf8"))
                if (
                  state.owner.pid !== child.pid ||
                  state.phase !== "running" ||
                  !state.browser
                )
                  return false
                identity = state
                browserStamp = state.browser
                return true
              }, 90_000),
              "Installed DevStation.exe did not open its isolated browser"
            )
            return identity
          }
          let activeIdentity = await startInstalledRuntime()
          if (verifyExpiredConsent) {
            const originalGeneration = activeIdentity.generation
            const approval = await fixtureHelper("maint-preview", {
              destination: install,
            })
            assert.equal(approval.state, "active")
            assert.equal(
              approval.services + approval.preparing + approval.terminals,
              0
            )
            liveLauncher.child.kill()
            await liveLauncher.exit
            await closeOwnedBrowser()
            activeIdentity = await startInstalledRuntime()
            assert.notEqual(activeIdentity.generation, originalGeneration)
            const changedGeneration = await fixtureHelper("maint-uninstall", {
              destination: install,
              confirmation: approval.confirmation,
            })
            assert.equal(changedGeneration.code, "WORKLOAD_CHANGED")
            assert(await exists(marker))

            const lock = join(
              original.root,
              "Config",
              "Setup",
              "installation.lock"
            )
            const hold = spawn(
              powershell,
              [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$ErrorActionPreference='Stop'; $stream=[IO.File]::Open($env:DEVSTATION_DISPOSABLE_LOCK,'Open','ReadWrite','None'); try { [Console]::WriteLine('locked'); [void][Console]::ReadLine() } finally { $stream.Dispose() }",
              ],
              {
                stdio: ["pipe", "pipe", "ignore"],
                windowsHide: true,
                env: { ...process.env, DEVSTATION_DISPOSABLE_LOCK: lock },
              }
            )
            const unlocked = once(hold, "close")
            hold.stdin.on("error", () => {})
            let rejectedLaunch
            try {
              let output = ""
              hold.stdout.setEncoding("utf8").on("data", (chunk) => {
                output += chunk
              })
              assert(
                await waitFor(() => /^locked\s*$/m.test(output), 8000),
                "Could not hold the disposable maintenance lease"
              )
              const log = join(original.root, "Logs", "launcher.log")
              const previousLog = await readFile(log, "utf8")
              rejectedLaunch = spawn(launcher, [], {
                cwd: install,
                stdio: "ignore",
                windowsHide: false,
              })
              assert(
                await waitFor(
                  async () =>
                    (await readFile(log, "utf8"))
                      .slice(previousLog.length)
                      .includes("MAINTENANCE_PENDING"),
                  45_000
                ),
                "Concurrent activation did not report the active maintenance lease"
              )
              assert.equal(
                JSON.parse(await readFile(instance, "utf8")).generation,
                activeIdentity.generation
              )
              console.log(
                "Changed runtime generation and concurrent activation were rejected"
              )
            } finally {
              if (rejectedLaunch?.exitCode === null) {
                const closed = once(rejectedLaunch, "close")
                rejectedLaunch.kill()
                await closed
              }
              hold.stdin.end("release\n")
              await unlocked
            }
          }
          const { child: launch } = liveLauncher
          const origin = `http://127.0.0.1:${activeIdentity.webPort}`
          async function runtimeRequest(path, body) {
            const response = await fetch(origin + path, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Origin: origin,
                "X-DevStation-CSRF": "1",
              },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(8000),
            })
            assert(
              response.ok,
              path + " rejected the disposable workload request"
            )
            return (await response.json()).data
          }
          const directory = join(workspace, "Owned workload")
          await mkdir(directory)
          const worker = join(directory, "service.cjs")
          const pidFile = join(directory, "service.pid")
          await writeFile(
            worker,
            "require('node:fs').writeFileSync(process.argv[2], String(process.pid), { flag: 'wx' }); setInterval(() => {}, 1000)\n"
          )
          const job = await runtimeRequest("/api/projects", {
            name: "Stage E fixture",
            rootPath: directory,
          })
          const services = `/api/projects/${job.id}/services`
          const service = await runtimeRequest(services, {
            name: "Disposable running service",
            category: "CUSTOM",
            workingDirectory: directory,
            executable: join(install, "node", "node.exe"),
            arguments: [worker, pidFile],
            configuredPort: null,
            portStrategy: "MONITOR_ONLY",
            portEnvironmentVariable: null,
            portArguments: [],
            preCommands: [],
          })
          await runtimeRequest(`${services}/${service.id}/start`, {
            environment: "DEVELOPMENT",
          })
          assert(
            await waitFor(() => exists(pidFile), 15_000),
            "Installed service did not start"
          )
          const servicePid = Number(await readFile(pidFile, "utf8"))
          assert(Number.isSafeInteger(servicePid) && servicePid > 0)
          const beforeTerminal = await fixtureHelper("maint-preview", {
            destination: install,
          })
          assert.equal(beforeTerminal.state, "active")
          assert.equal(beforeTerminal.services, 1)
          const terminal = await runtimeRequest("/api/terminals", {
            name: "Stage E PowerShell fixture",
          })
          const { ticket } = await runtimeRequest(
            `/api/terminals/${terminal.id}/attach`,
            {}
          )
          const socket = new WebSocket(
            origin.replace("http:", "ws:") + "/api/terminals/connect",
            ["devstation-terminal-v1", ticket],
            { origin }
          )
          terminalSocket = socket
          socket.on("error", () => undefined)
          let attachment,
            terminalOutput = ""
          socket.on("message", (bytes) => {
            const item = JSON.parse(bytes)
            if (item.type === "attached") attachment = item.attachmentId
            if (item.type === "output") {
              terminalOutput = (
                terminalOutput +
                Buffer.from(item.data, "base64").toString("utf8")
              ).slice(-32_768)
              socket.send(
                JSON.stringify({
                  v: 1,
                  type: "ack",
                  attachmentId: attachment,
                  sequence: item.sequence,
                })
              )
            }
          })
          assert(
            await waitFor(
              () => attachment && terminalOutput.includes(">"),
              20_000
            ),
            "Installed PowerShell prompt missing"
          )
          socket.send(
            JSON.stringify({
              v: 1,
              type: "input",
              attachmentId: attachment,
              data: Buffer.from(
                "Write-Output ('STAGE_E_' + 'POWERSHELL_' + 'READY')\r"
              ).toString("base64"),
            })
          )
          assert(
            await waitFor(
              () => terminalOutput.includes("STAGE_E_POWERSHELL_READY"),
              15_000
            ),
            "Installed PowerShell did not execute the command"
          )
          const changed = await fixtureHelper("maint-uninstall", {
            destination: install,
            confirmation: beforeTerminal.confirmation,
          })
          assert.equal(changed.code, "WORKLOAD_CHANGED")
          assert.equal(launch.exitCode, null)
          assert(await exists(launcher))
          assert(await exists(marker))
          if (verifyExpiredConsent) {
            const consent = await fixtureHelper("maint-preview", {
              destination: install,
            })
            assert.equal(consent.state, "active")
            // Exercise the production consent lifetime with an unchanged workload and controller.
            await delay(121_000)
            const rejected = await fixtureHelper("maint-uninstall", {
              destination: install,
              confirmation: consent.confirmation,
            })
            assert.equal(rejected.code, "WORKLOAD_CHANGED")
            assert.equal(launch.exitCode, null)
            assert.equal(
              JSON.parse(await readFile(instance, "utf8")).generation,
              activeIdentity.generation
            )
            process.kill(servicePid, 0)
            assert(await exists(marker))
            console.log(
              "Expired maintenance consent preserved the active generation and workload"
            )
          }
          const cancellation = await begin("maintenance-cancel", {
            maintain: true,
            mode: "cancel",
            selected: upgrade?.setup ?? build,
          })
          await cancellation.observe(
            "Stage E: disposable maintenance cancelled",
            180_000
          )
          await cancellation.exited
          assert.equal(launch.exitCode, null)
          process.kill(servicePid, 0)
          assert.equal(
            JSON.parse(await readFile(instance, "utf8")).generation,
            activeIdentity.generation
          )
          const afterRepair = await state()
          const uninstaller =
            afterRepair.uninstaller?.match(/^"([^"\r\n]+)"$/)?.[1]
          assert(uninstaller?.startsWith(join(install, "Maintenance") + "\\"))
          const clock = performance.now()
          await run(
            uninstaller,
            [
              "/VERYSILENT",
              "/SUPPRESSMSGBOXES",
              "/FIXTUREMAINT=1",
              "/LOG=" + join(workspace, "uninstall.log"),
            ],
            {
              cwd: install,
              timeout: 300_000,
            }
          )
          const uninstallMilliseconds = Math.round(performance.now() - clock)
          assert.equal((await liveLauncher.exit)[0], 0)
          assert(
            await waitFor(() => {
              try {
                process.kill(servicePid, 0)
                return false
              } catch (error) {
                if (error.code !== "ESRCH") throw error
                return true
              }
            }, 8_000),
            "Owned service survived confirmed maintenance shutdown"
          )
          assert(!(await exists(instance)))
          assert.match(
            await readFile(join(original.root, "Logs", "launcher.log"), "utf8"),
            /GRACEFUL_CLEANUP_VERIFIED/
          )
          await closeOwnedBrowser()
          assert(!(await exists(marker)) && !(await exists(launcher)))
          assert(
            !(await exists(original.desktopPath)) &&
              !(await exists(original.menuPath))
          )
          assert(!(await state()).displayName)
          assert.equal(await databaseExists(), 1)
          assert.equal(await sha256(configPath), initialConfiguration)
          assert.equal(await sha256(privateSecrets), initialSecrets)
          assert.equal(await readFile(profileFile, "utf8"), fixture)
          if (consentOnly) {
            assert(unrelated.exitCode === null)
            assert.equal(await readFile(controlFile, "utf8"), fixture)
            console.log(
              JSON.stringify({
                major,
                uninstallMilliseconds,
                consentFixtureMilliseconds: Math.round(
                  performance.now() - started
                ),
              })
            )
            return
          }
          finishServer = createServer((socket) => {
            socket.on("error", () => socket.destroy())
            finishConnection = socket
            finishServer.close()
          })
          finishServer.listen("\\\\.\\pipe\\" + scope + ".finish")
          await once(finishServer, "listening")
          const reinstall = await begin("retained-reinstall", {
            maintain: true,
            selected: upgrade?.setup ?? build,
            checkFinish: true,
          })
          assert.equal(await sha256(key.backupFile), keyBackupDigest)
          await reinstall.observe("Stage E: verified replacement readiness")
          await reinstall.observe("activation committed", 240_000)
          const retainedReinstallMilliseconds = Math.round(
            performance.now() - reinstall.clock
          )
          async function verifyRetainedReinstall() {
            assert.equal(await sha256(configPath), initialConfiguration)
            assert.equal(await sha256(privateSecrets), initialSecrets)
            assert.equal(await sha256(key.backupFile), keyBackupDigest)
            assert.equal(await readFile(profileFile, "utf8"), fixture)
            assert.deepEqual(
              JSON.parse(await readFile(marker, "utf8")),
              selectedBinding
            )
            const published = await state()
            assert.equal(published.location, install)
            const registered =
              published.uninstaller?.match(/^"([^"\r\n]+)"$/)?.[1]
            assert(
              registered && dirname(registered) === join(install, "Maintenance")
            )
            assert.match(basename(registered), /^unins\d{3}\.exe$/)
            assert(await exists(registered))
            assert.deepEqual(published.desktop, acceptance.desktop)
            assert.deepEqual(published.menu, acceptance.menu)
            assert.equal(published.control, fixture)
            assert(!published.machine && unrelated.exitCode === null)
            assert.equal(await readFile(controlFile, "utf8"), fixture)
            assert.equal(await databaseExists(), 1)
            const stored = new pg.Client({ ...primary, database, ssl: false })
            await stored.connect()
            try {
              const { rows } = await stored.query(
                `SELECT p.name AS project, s.name AS service FROM public."Project" p
              JOIN public."Service" s ON s."projectId"=p.id WHERE p.id=$1 AND s.id=$2`,
                [job.id, service.id]
              )
              assert.deepEqual(rows, [
                { project: job.name, service: service.name },
              ])
            } finally {
              await stored.end()
            }
            assert(
              !(await exists(
                join(original.root, "Config", "Setup", "maintenance.json")
              ))
            )
          }
          assert(await waitFor(() => finishConnection !== undefined, 10_000))
          assert.equal(active.process.exitCode, null)
          await verifyRetainedReinstall()
          const occupiedPort = createServer((socket) => socket.destroy())
          try {
            occupiedPort.listen(activeIdentity.webPort, "127.0.0.1")
            await once(occupiedPort, "listening")
            const uncertain = await fixtureHelper("maint-uninstall", {
              destination: install,
              confirmation: "idle",
            })
            assert.equal(uncertain.code, "OWNERSHIP_UNCERTAIN")
            assert(occupiedPort.listening)
            assert(await exists(launcher))
            await verifyRetainedReinstall()
          } finally {
            if (occupiedPort.listening)
              await new Promise((resolve) => occupiedPort.close(resolve))
          }
          finishConnection.end(Buffer.from("1", "utf16le"))
          assert(
            await waitFor(() => active.process.exitCode !== null, 30_000),
            "Retained reinstall committed, but the disposable Finish page did not close"
          )
          assert.equal(await reinstall.exited, 0)
          await reinstall.observe(
            "Disposable setup completed the wizard transaction"
          )
          await verifyRetainedReinstall()
          console.log(
            JSON.stringify({
              keyBackupMilliseconds,
              repairMilliseconds,
              upgradeMilliseconds,
              recoveryMilliseconds,
              rollbackMilliseconds,
              uninstallMilliseconds,
              retainedReinstallMilliseconds,
            })
          )
        }
        const conflict = await begin("existing")
        await conflict.observe("prerequisites declined EXISTING_INSTALLATION")
        await conflict.exited
        if (sqliteCutover) {
          const helper = join(install, "Maintenance", "DevStation.Setup.exe")
          assert.equal(
            await sha256(helper),
            manifest.files.find(
              ({ path }) => path === "installer/DevStation.Setup.exe"
            ).sha256
          )
          const instance = join(original.root, "State", "instance.json")
          const startRuntime = async () => {
            const child = spawn(launcher, [], { cwd: install, stdio: "ignore" })
            liveLauncher = { child, exit: once(child, "close") }
            let record
            assert(
              await waitFor(async () => {
                if (!(await exists(instance))) return false
                const candidate = JSON.parse(await readFile(instance, "utf8"))
                if (
                  candidate.owner.pid !== child.pid ||
                  candidate.phase !== "running" ||
                  !candidate.browser
                )
                  return false
                record = candidate
                browserStamp = candidate.browser
                return true
              }, 90_000),
              "Relocated launcher did not reach running"
            )
            return `http://127.0.0.1:${record.webPort}`
          }
          const setup = (operation, fields) =>
            new Promise((resolve, reject) => {
              const child = spawn(helper, [], {
                cwd: install,
                windowsHide: true,
                stdio: ["pipe", "pipe", "ignore"],
              })
              let output = ""
              child.stdout.setEncoding("utf8").on("data", (chunk) => {
                output += chunk
              })
              child.once("error", reject)
              child.stdin.on("error", reject)
              const deadline = setTimeout(() => child.kill(), 120_000)
              child.once("close", () => {
                clearTimeout(deadline)
                try {
                  resolve(JSON.parse(output))
                } catch (error) {
                  reject(error)
                }
              })
              child.stdin.end(
                JSON.stringify({
                  operation,
                  fixture,
                  destination: install,
                  ...fields,
                }) + "\n"
              )
            })
          let origin = await startRuntime()
          const call = async (method, path, data, expected = 200) => {
            const response = await fetch(origin + path, {
              method,
              headers: {
                "Content-Type": "application/json",
                Origin: origin,
                "X-DevStation-CSRF": "1",
              },
              body: data === undefined ? undefined : JSON.stringify(data),
              signal: AbortSignal.timeout(8000),
            })
            const payload = await response.json()
            assert.equal(
              response.status,
              expected,
              method + " " + path + " " + JSON.stringify(payload)
            )
            return payload.data
          }
          const pause = async (operation, data = {}) => {
            const preview = await setup("maint-preview", {})
            assert.equal(preview.ok, true)
            const result = await setup(operation, {
              manifestSha256: binding.manifestSha256,
              confirmation: preview.confirmation,
              ...data,
            })
            if (preview.state === "active" && liveLauncher) {
              assert.equal(await liveLauncher.exit.then(([code]) => code), 0)
              await closeOwnedBrowser()
            }
            return result
          }
          const project = await call(
            "POST",
            "/api/projects",
            { name: "Migrated project", rootPath: workspace },
            201
          )
          const path = "/api/projects/" + project.id
          const collection = path + "/services"
          const service = await call(
            "POST",
            collection,
            {
              name: "Migrated service",
              category: "CUSTOM",
              workingDirectory: workspace,
              executable: join(install, "node", "node.exe"),
              arguments: ["main.js", "two words"],
              portStrategy: "MONITOR_ONLY",
              configuredPort: null,
              portEnvironmentVariable: null,
              portArguments: [],
              preCommands: [
                { executable: "node.exe", arguments: ["first"] },
                { executable: "node.exe", arguments: ["second"] },
              ],
            },
            201
          )
          const item = collection + "/" + service.id
          const profile = item + "/environments/DEVELOPMENT"
          await call("PUT", profile, {
            revision: 0,
            rows: [
              {
                key: "EXAMPLE",
                value: "fixture secret",
                sensitive: true,
                locked: false,
              },
            ],
          })
          const external = new pg.Client({ ...primary, database })
          await external.connect()
          try {
            const busy = await pause("maint-sqlite-migrate", {
              username: primary.user,
              password: primary.password,
            })
            assert.equal(busy.code, "SQLITE_EXTERNAL_WRITERS")
            await external.query("SELECT 1")
          } finally {
            await external.end()
          }
          const cutover = await pause("maint-sqlite-migrate", {
            username: primary.user,
            password: primary.password,
          })
          assert.equal(cutover.state, "active", JSON.stringify(cutover))
          const {
            rows: [legacy],
          } = await admin.query(
            "SELECT datallowconn FROM pg_database WHERE datname=$1",
            [database]
          )
          assert.equal(legacy.datallowconn, false)
          origin = await startRuntime()
          assert.equal((await call("GET", path)).name, project.name)
          const migrated = await call("GET", item)
          assert.deepEqual(migrated.arguments, service.arguments)
          const environment = await call("GET", profile)
          assert.equal(environment.revision, 1)
          assert.equal(environment.rows[0].value, undefined)
          const reveal = profile + "/" + environment.rows[0].id + "/reveal"
          assert.equal((await call("POST", reveal)).value, "fixture secret")
          await call("PUT", profile, { revision: 0, rows: [] }, 409)
          const reversed = [...migrated.preCommands].reverse()
          assert.deepEqual(
            (await call("PATCH", item, { preCommands: reversed })).preCommands,
            reversed
          )
          const backup = await pause("maint-sqlite-backup")
          assert.equal(backup.state, "backed-up", JSON.stringify(backup))
          origin = await startRuntime()
          await call("DELETE", item)
          await call("DELETE", path)
          const restored = await pause("maint-sqlite-restore", {
            backupId: backup.backupId,
          })
          assert.equal(restored.state, "restored", JSON.stringify(restored))
          assert.equal(restored.generation, cutover.generation)
          origin = await startRuntime()
          assert.deepEqual((await call("GET", item)).preCommands, reversed)
          assert.equal((await call("POST", reveal)).value, "fixture secret")
          console.log(
            "Verified installed SQLite cutover, external writer refusal, API CRUD, restart, and restore"
          )
        }
        const readiness = Number(
          (await resume.logs()).match(/readiness, milliseconds (\d+)/)?.[1]
        )
        assert(readiness > 0)
        console.log(
          JSON.stringify({
            major,
            account: acceptance.account,
            fixtureCompilationMilliseconds: build.compilationMilliseconds,
            readinessMilliseconds: readiness,
            initialInstallMilliseconds: initial
              ? Math.round(resume.clock - initial.clock)
              : installed,
            resumeAndPublishMilliseconds: initial ? installed : undefined,
            smokeMilliseconds: Math.round(performance.now() - started),
          })
        )
      },
      async () => {
        terminalSocket?.terminate()
        if (pipe?.listening) pipe.close()
        if (finishServer?.listening) finishServer.close()
        finishConnection?.destroy()
        await stopOwnedSetup()
        if (liveLauncher?.child.exitCode === null) {
          liveLauncher.child.kill()
          await liveLauncher.exit
        }
        await closeOwnedBrowser()
        if (unrelated.exitCode === null) {
          const exit = once(unrelated, "exit")
          unrelated.kill()
          await exit
        }
        const cleanup = performance.now()
        await state("cleanup")
        if (await exists(original.root)) {
          assert.equal(await realpath(original.root), original.root)
          assert.equal(basename(original.root), scope)
          await rm(original.root, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 180,
          })
        }
        const cleared = await state()
        assert(
          !cleared.occupied &&
            !cleared.displayName &&
            !Object.keys(cleared.desktop).length &&
            !Object.keys(cleared.menu).length &&
            !cleared.control
        )
        console.log(
          "Fixture cleanup milliseconds " +
            Math.round(performance.now() - cleanup)
        )
      },
      "Installer lifecycle smoke"
    )
  })
}
