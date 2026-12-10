import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createPrivateKey, randomBytes, X509Certificate } from "node:crypto"
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import {
  buildSetupBridge,
  discoverBridgeCompiler,
  prepareCompiler,
  resolveBridgeCompiler,
  withInstallerWorkspace,
} from "./package-windows-installer.mjs"
import {
  checkInstallerToken,
  installerFixtureEnvironment,
  installerOpenSsl,
  installerOpenSslCa,
  installerOpenSslRequest,
  installerStage,
  postgresToolVersion,
  withPostgresTools,
} from "./windows-installer-fixtures.mjs"
import { powershell, run } from "./windows-package-process.mjs"
import {
  nodeRelease,
  sha256,
  verifyNodeExecutable,
  verifyX64Executable,
} from "./windows-package-runtime.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const { values } = parseArgs({
  options: {
    bin17: { type: "string" },
    bin18: { type: "string" },
    "native-probe": { type: "string" },
    "probe-directory": { type: "string" },
    major: { type: "string" },
    runtime: { type: "string" },
    group: { type: "string", default: "all" },
    openssl: { type: "string" },
    offline: { type: "boolean" },
  },
})

assert.equal(process.arch, "x64")
assert.equal(process.versions.node, nodeRelease.version)
assert(["all", "token", "compiler", "native"].includes(values.group))
assert(!values.runtime || values.group === "all")

if (values["native-probe"]) {
  // Match the extra Node process boundary used by the lifecycle driver.
  const bin = await realpath(values["native-probe"])
  const postgres = join(bin, "postgres.exe")
  const asyncVersion = await postgresToolVersion(postgres, values.major)
  const syncOptions = { encoding: "utf8", timeout: 8_000, windowsHide: true }
  const syncNode = spawnSync(
    process.execPath,
    ["-p", "process.arch"],
    syncOptions
  )
  assert.ifError(syncNode.error)
  assert.equal(syncNode.status, 0)
  assert.equal(syncNode.stdout.trim(), "x64")

  const env = installerFixtureEnvironment()
  for (const name of [
    "postgres",
    "initdb",
    "pg_ctl",
    "pg_dump",
    "pg_restore",
    "psql",
  ]) {
    await run(join(bin, `${name}.exe`), ["--version"], {
      env,
      exitCodeOnly: true,
      timeout: 8_000,
    })
  }
  const fixture = resolve(values["probe-directory"])
  await installerStage(
    `PostgreSQL ${values.major} cluster initialization`,
    async () => {
      await mkdir(fixture)
      const data = join(fixture, "data")
      const password = join(fixture, "password.txt")
      await writeFile(password, randomBytes(36).toString("base64url") + "\n", {
        flag: "wx",
      })
      try {
        await run(
          join(bin, "initdb.exe"),
          [
            "-D",
            data,
            "--username",
            "preflight",
            "--pwfile",
            password,
            "--auth=scram-sha-256",
            "--encoding=UTF8",
            "--no-locale",
          ],
          {
            env,
            exitCodeOnly: true,
            timeout: 30_000,
          }
        )
      } finally {
        await rm(password)
      }
      assert.equal(
        (await readFile(join(data, "PG_VERSION"), "utf8")).trim(),
        values.major
      )
      await run(join(bin, "pg_ctl.exe"), ["status", "-D", data], {
        env,
        exitCodeOnly: true,
        allowedExitCodes: [3],
        timeout: 8_000,
      })
    }
  )
  const syncNative = spawnSync(postgres, ["--version"], syncOptions)
  console.log(
    JSON.stringify({
      postgres: asyncVersion.version,
      asyncQuiet: "passed",
      disposableClusterInitialization: "passed",
      syncNode: "passed",
      legacySyncPostgres:
        syncNative.status === null
          ? null
          : `0x${(syncNative.status >>> 0).toString(16).padStart(8, "0")}`,
      legacySyncError: syncNative.error?.code,
      stdio: [process.stdin, process.stdout, process.stderr].map((stream) =>
        stream.isTTY ? "console" : "redirected"
      ),
    })
  )
} else {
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
    let toolchain
    if (values.group === "all" || values.group === "compiler") {
      const compiler = async () => {
        toolchain = await resolveBridgeCompiler(workspace)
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
        console.log(JSON.stringify({ innoSetup: provenance.version }))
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
    if (values.group === "token") return

    const checkOpenSsl = () =>
      installerStage(
        "Native OpenSSL and TLS certificate verification",
        async () => {
          const { path: openssl, version } = await installerOpenSsl(
            values.openssl
          )
          const { compilerDir } =
            toolchain ?? (await discoverBridgeCompiler(workspace))
          const dump = await run(
            join(compilerDir, "dumpbin.exe"),
            ["/dependents", openssl],
            { capture: true, timeout: 8_000 }
          )
          assert.doesNotMatch(
            dump,
            /\b(?:msys|cygwin)[^\s]*\.dll/i,
            "Installer TLS fixtures require a native OpenSSL executable"
          )
          const key = join(fixture, "server.key")
          const certificate = join(fixture, "server.crt")
          await run(
            openssl,
            [
              ...installerOpenSslRequest,
              ...installerOpenSslCa,
              "-newkey",
              "rsa:2048",
              "-nodes",
              "-days",
              "2",
              "-subj",
              "/CN=localhost",
              "-addext",
              "subjectAltName=DNS:localhost,IP:127.0.0.1",
              "-keyout",
              key,
              "-out",
              certificate,
            ],
            {
              exitCodeOnly: true,
              timeout: 15_000,
            }
          )
          const cert = new X509Certificate(await readFile(certificate))
          assert.equal(cert.checkHost("localhost"), "localhost")
          assert.equal(cert.checkIP("127.0.0.1"), "127.0.0.1")
          assert(cert.ca)
          assert(cert.verify(cert.publicKey))
          assert(cert.checkPrivateKey(createPrivateKey(await readFile(key))))
          console.log(
            JSON.stringify({
              nativeOpenSsl: version,
              sha256: await sha256(openssl),
              tlsCertificate: "verified",
            })
          )
        }
      )

    const checkPostgres = (major) =>
      installerStage(`PostgreSQL ${major} acquisition and native probe`, () =>
        withPostgresTools(root, major, values[`bin${major}`], (bin) =>
          run(
            process.execPath,
            [
              fileURLToPath(import.meta.url),
              "--native-probe",
              bin,
              "--major",
              major,
              "--probe-directory",
              join(fixture, `postgres-${major}`),
            ],
            { cwd: root, timeout: 75_000 }
          )
        )
      )
    if (values.group === "native") {
      await independentChecks([
        checkOpenSsl(),
        checkPostgres("17"),
        checkPostgres("18"),
      ])
    } else {
      await checkOpenSsl()
      for (const major of ["17", "18"]) await checkPostgres(major)
    }
  })
}

async function independentChecks(checks) {
  const failures = (await Promise.allSettled(checks))
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason)
  if (failures.length)
    throw new AggregateError(failures, "Installer diagnostic checks failed")
}
