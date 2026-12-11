import assert from "node:assert/strict"
import { lstat, mkdir, mkdtemp, realpath, rm, statfs } from "node:fs/promises"
import { join, resolve } from "node:path"
import { withSmokeCleanup } from "./windows-launcher-fixtures.mjs"
import { powershell, run, system32 } from "./windows-package-process.mjs"
import {
  readJson,
  sha256,
  verifyX64Executable,
} from "./windows-package-runtime.mjs"

// The fixture supplies all request settings and extensions explicitly.
export const installerOpenSslRequest = ["req", "-config", "NUL"]
export const installerOpenSslCa = [
  "-x509",
  "-addext",
  "basicConstraints=critical,CA:TRUE",
  "-addext",
  "subjectKeyIdentifier=hash",
  "-addext",
  "authorityKeyIdentifier=keyid:always",
]

export async function installerStage(stage, operation) {
  const started = performance.now()
  console.log(JSON.stringify({ stage, status: "started" }))
  let status = "failed"
  try {
    const result = await operation()
    status = "passed"
    return result
  } finally {
    console.log(
      JSON.stringify({
        stage,
        status,
        elapsedMilliseconds: Math.round(performance.now() - started),
      })
    )
  }
}

export function installerFixtureEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(SystemRoot|windir|SystemDrive|COMSPEC|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|PATH|PATHEXT|PSModulePath)$/i.test(
        name
      )
    )
  )
}

export async function postgresToolVersion(tool, major) {
  const version = await run(tool, ["--version"], {
    capture: true,
    timeout: 8_000,
  })
  const detected = version.match(/\(PostgreSQL\) (\d+)\.(\d+)/)
  assert.equal(
    detected?.[1],
    major,
    `Unexpected PostgreSQL version from ${tool}: ${version}`
  )
  return { version, release: `${detected[1]}.${detected[2]}` }
}

export async function installerOpenSsl(explicit, dumpbin) {
  const programFiles = process.env.ProgramFiles ?? "C:\\Program Files"
  const imageOpenSsl = join(programFiles, "OpenSSL", "bin", "openssl.exe")
  const gitOpenSsl = join(programFiles, "Git", "mingw64", "bin", "openssl.exe")
  // The hosted image provisions native OpenSSL separately from Git for Windows.
  // Never fall back to PATH, which can contain an MSYS or Cygwin executable.
  let source = "explicit override"
  let candidate = explicit
  if (candidate === undefined) {
    const installed = await lstat(imageOpenSsl).catch((error) => {
      if (error.code !== "ENOENT") throw error
    })
    source = installed ? "Program Files OpenSSL" : "Git for Windows"
    candidate = installed ? imageOpenSsl : gitOpenSsl
  }
  const path = await realpath(resolve(candidate))
  await verifyX64Executable(path)
  const dependencies = await run(dumpbin, ["/dependents", path], {
    capture: true,
    timeout: 8_000,
  })
  assert.doesNotMatch(
    dependencies,
    /\b(?:msys|cygwin)[^\s]*\.dll/i,
    "Installer TLS fixtures require a native OpenSSL executable"
  )
  const version = await run(path, ["version"], {
    capture: true,
    timeout: 8_000,
  })
  assert.match(
    version,
    /^OpenSSL 3\./,
    "Installer TLS fixtures require native OpenSSL 3 x64"
  )
  console.log(
    JSON.stringify({
      nativeOpenSsl: { path, version, sha256: await sha256(path), source },
    })
  )
  return path
}

export async function withPostgresTools(root, major, explicit, callback) {
  assert(["17", "18"].includes(major))
  const directory = join(root, "dist")
  await mkdir(directory, { recursive: true })
  const scratch = await mkdtemp(
    join(await realpath(directory), "installer-pg-")
  )
  return withSmokeCleanup(
    async () => {
      const pin = (
        await readJson(
          join(root, "windows/installer/postgresql-toolchain.json")
        )
      )[major]
      let bin = explicit && (await realpath(resolve(explicit)))
      if (!bin) {
        const archive = join(scratch, pin.archive)
        const began = performance.now()
        await run(
          join(system32, "curl.exe"),
          [
            "--fail",
            "--show-error",
            "--silent",
            "--proto",
            "=https",
            "--max-time",
            "180",
            "--output",
            archive,
            "https://get.enterprisedb.com/postgresql/" + pin.archive,
          ],
          { timeout: 190_000 }
        )
        assert.equal(
          await sha256(archive),
          pin.sha256,
          "EDB archive digest mismatch"
        )
        await run(join(system32, "tar.exe"), ["-xf", archive, "-C", scratch], {
          timeout: 120_000,
        })
        bin = join(scratch, "pgsql", "bin")
        console.log(
          JSON.stringify({
            postgresMajor: major,
            acquisitionMilliseconds: Math.round(performance.now() - began),
            sha256: pin.sha256,
          })
        )
      }
      for (const name of [
        "postgres",
        "initdb",
        "pg_ctl",
        "pg_dump",
        "pg_restore",
        "psql",
      ]) {
        const tool = join(bin, `${name}.exe`)
        assert.equal(await realpath(tool), tool)
        await verifyX64Executable(tool)
        const { release } = await postgresToolVersion(tool, major)
        if (!explicit) assert.equal(release, pin.version)
      }
      await callback(bin)
    },
    () =>
      installerStage(`PostgreSQL ${major} tool workspace cleanup`, async () => {
        assert.equal(await realpath(scratch), scratch)
        await rm(scratch, { recursive: true, force: true })
      }),
    "PostgreSQL tool workspace"
  )
}

export async function measureInstallerJob(callback, paths) {
  const started = performance.now()
  const readings = await Promise.all(
    paths.map(async (path) => {
      const { bsize, bavail } = await statfs(path)
      return {
        path,
        initialBytes: bsize * bavail,
        minimumBytes: bsize * bavail,
      }
    })
  )
  let pending = Promise.resolve()
  let error
  async function sample() {
    await Promise.all(
      readings.map(async (entry) => {
        const { bsize, bavail } = await statfs(entry.path)
        entry.minimumBytes = Math.min(entry.minimumBytes, bsize * bavail)
      })
    )
  }
  const timer = setInterval(() => {
    pending = pending.then(sample).catch((failure) => {
      error ??= failure
    })
  }, 2_000)
  try {
    return await callback()
  } finally {
    clearInterval(timer)
    await pending
    if (error) console.warn("Installer disk sampling was incomplete")
    console.log(
      JSON.stringify({
        totalMilliseconds: Math.round(performance.now() - started),
        disk: readings.map(({ path, initialBytes, minimumBytes }) => ({
          path,
          initialBytes,
          minimumBytes,
          peakFreeSpaceDecrease: initialBytes - minimumBytes,
        })),
      })
    )
  }
}

export async function checkInstallerToken() {
  const check = `[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(544)`
  assert.equal(
    await run(
      powershell,
      ["-NoProfile", "-NonInteractive", "-Command", check],
      { capture: true, timeout: 8_000 }
    ),
    "False",
    "Installer scenarios require a non-admin Windows token"
  )
  const groups = await run(
    join(system32, "whoami.exe"),
    ["/groups", "/fo", "csv", "/nh"],
    { capture: true, timeout: 8_000 }
  )
  assert.match(
    groups,
    /"S-1-16-8192"/,
    "Installer scenarios require medium integrity"
  )
  const admin = groups
    .split(/\r?\n/)
    .find((line) => line.includes('"S-1-5-32-544"'))
  if (
    admin ||
    (process.env.GITHUB_ACTIONS === "true" &&
      process.env.RUNNER_ENVIRONMENT === "github-hosted")
  )
    assert.match(
      admin ?? "",
      /\bdeny only\b/i,
      "The hosted Administrators SID must be deny-only"
    )
  return { integrity: "medium", administrators: admin ? "deny-only" : "absent" }
}
