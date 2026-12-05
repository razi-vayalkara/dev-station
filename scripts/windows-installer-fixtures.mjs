import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, statfs } from "node:fs/promises"
import { join, resolve } from "node:path"
import { withSmokeCleanup } from "./windows-launcher-fixtures.mjs"
import { powershell, run, system32 } from "./windows-package-process.mjs"
import {
  readJson,
  sha256,
  verifyX64Executable,
} from "./windows-package-runtime.mjs"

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
        const version = await run(tool, ["--version"], {
          capture: true,
          timeout: 8_000,
        })
        if (explicit) assert(version.includes(`(PostgreSQL) ${major}.`))
        else
          assert.equal(
            version.match(/\(PostgreSQL\) (\d+\.\d+)/)?.[1],
            pin.version
          )
      }
      await callback(bin)
    },
    async () => {
      assert.equal(await realpath(scratch), scratch)
      await rm(scratch, { recursive: true, force: true })
    },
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
}
