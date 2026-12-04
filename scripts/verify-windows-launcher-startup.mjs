import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import {
  cp,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import {
  expectMissingRuntime,
  expectStartupStatus,
  launchFixture,
  localAppData,
  provisionFixture,
} from "./windows-launcher-fixtures.mjs"
import { powershell, run } from "./windows-package-process.mjs"

assert.equal(
  process.argv.length,
  3,
  "Supply the framework-dependent WinExe output directory"
)
const source = resolve(process.argv[2])
const local = await realpath(await localAppData())
const temp = await realpath(tmpdir())
const runtime = await mkdtemp(join(temp, "devstation-launcher-startup-"))
const executable = join(runtime, "DevStation.exe")
const paths = []
const environment = {
  ...process.env,
  DEVSTATION_ENV_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
}
const fixtureDb = "postgresql://startup-fixture:unused@127.0.0.1:1/devstation"
const launch = ({ id }, mode = "--test-config") =>
  launchFixture(executable, [mode, id], { env: environment })
function fixture(label) {
  console.log("Provision and verify the " + label + " fixture")
  return provisionFixture(
    local,
    paths,
    runtime,
    47700,
    47701,
    fixtureDb,
    environment
  )
}

try {
  await cp(source, runtime, { recursive: true })
  await expectStartupStatus(launch({ id: "invalid" }), "INVALID_ARGUMENTS")
  await expectStartupStatus(
    launch({ id: randomUUID().replaceAll("-", "") }),
    "INVALID_CONFIGURATION"
  )

  const valid = await fixture("missing runtime")
  await expectMissingRuntime(executable, valid, launch)
  console.log(
    "PASS fixture registration, CurrentUser DPAPI, private ownership and missing runtime"
  )

  const ordinary = join(valid.path, "State", "default-owner.txt")
  await writeFile(ordinary, "", { flag: "wx" })
  console.log("Measure the actual Windows token and default file owner")
  const ownership = await run(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference = 'Stop'; " +
        "$identity = [Security.Principal.WindowsIdentity]::GetCurrent(); " +
        "$principal = [Security.Principal.WindowsPrincipal]::new($identity); " +
        "$administrator = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); " +
        "$file = [IO.FileInfo]::new($env:DEVSTATION_OWNER_PROBE); " +
        "$owner = $file.GetAccessControl().GetOwner([Security.Principal.SecurityIdentifier]); " +
        "'Token administrator enabled: ' + $administrator + '; ordinary file owner: ' + " +
        "$(if ($owner -eq $identity.User) { 'current user' } elseif ($owner.Value -eq 'S-1-5-32-544') { 'Administrators' } else { 'other' })",
    ],
    {
      capture: true,
      env: { ...environment, DEVSTATION_OWNER_PROBE: ordinary },
    }
  )
  assert.match(
    ownership,
    /^Token administrator enabled: (True|False); ordinary file owner: (current user|Administrators|other)$/
  )
  console.log(ownership)

  const invalidRegistration = await fixture("malformed registration")
  const registration = join(
    invalidRegistration.path,
    "Config",
    "installation.json"
  )
  // The missing fields reach Launcher's explicit InvalidDataException path.
  await writeFile(registration, "{}")
  await expectStartupStatus(
    launch(invalidRegistration),
    "INVALID_CONFIGURATION"
  )
  await assert.rejects(
    stat(join(invalidRegistration.path, "Logs", "launcher.log")),
    { code: "ENOENT" }
  )

  const invalidSecrets = await fixture("corrupt DPAPI")
  await writeFile(
    join(invalidSecrets.path, "Config", "secrets.bin"),
    "invalid DPAPI data"
  )
  await expectStartupStatus(launch(invalidSecrets), "INVALID_CONFIGURATION")

  // A forbidden environment file reaches RuntimePackage's explicit InvalidDataException path.
  await writeFile(join(runtime, ".env"), "", { flag: "wx" })
  const unavailableLog = await fixture("unavailable log")
  await mkdir(join(unavailableLog.path, "Logs", "launcher.log"))
  await expectStartupStatus(
    launch(unavailableLog, "--validate-test-config"),
    "CONFIGURATION_VALID",
    0
  )
  await expectStartupStatus(launch(unavailableLog), "INVALID_RUNTIME")
  assert(
    (
      await stat(join(unavailableLog.path, "Logs", "launcher.log"))
    ).isDirectory()
  )
  await rm(join(runtime, ".env"))
  await writeFile(
    join(runtime, "runtime-manifest.json"),
    '{"formatVersion":1,"entryPoints":{},"build":{},"launcher":{}}'
  )
  await expectStartupStatus(launch(valid), "INVALID_RUNTIME")
  console.log(
    "PASS invalid arguments, registration, DPAPI, runtime metadata, and unavailable lifecycle log"
  )
} finally {
  const cleanup = await Promise.allSettled(
    [...paths, runtime].map(async (path) => {
      const actual = await realpath(path).catch((error) => {
        if (error.code !== "ENOENT") throw error
      })
      if (!actual) return
      assert.equal(
        actual.toLowerCase(),
        path.toLowerCase(),
        "Unexpected startup fixture path"
      )
      const name = basename(actual)
      assert(
        (dirname(actual) === local &&
          /^DevStation\.Test\.[a-f0-9]{32}$/.test(name)) ||
          (dirname(actual) === temp &&
            /^devstation-launcher-startup-[a-zA-Z0-9]{6}$/.test(name))
      )
      await rm(actual, { recursive: true, maxRetries: 5, retryDelay: 100 })
    })
  )
  const failures = cleanup.filter((result) => result.status === "rejected")
  if (failures.length)
    throw new AggregateError(
      failures.map((result) => result.reason),
      "Startup fixture cleanup failed"
    )
}
