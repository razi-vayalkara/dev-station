import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  removeSmokeDirectories,
  withSmokeCleanup,
} from "../../scripts/windows-launcher-fixtures.mjs"
import { powershell } from "../../scripts/windows-package-process.mjs"

test("smoke cleanup preserves the original test failure and the cleanup failure", async () => {
  const primary = new Error("Warm launcher exited before readiness")
  const teardown = new Error("Fixture directory remained locked")
  const fail = (error) => () => {
    throw error
  }
  let cleaned = false

  await assert.rejects(
    withSmokeCleanup(fail(primary), () => {
      cleaned = true
    }),
    (error) => error === primary
  )
  assert.equal(cleaned, true)
  await assert.rejects(
    withSmokeCleanup(() => undefined, fail(teardown)),
    (error) => error === teardown
  )
  await assert.rejects(
    withSmokeCleanup(fail(primary), fail(teardown)),
    (error) => {
      assert(error instanceof AggregateError)
      assert.equal(error.errors.length, 2)
      assert.equal(error.errors[0], primary)
      assert.equal(error.errors[1], teardown)
      return true
    }
  )
})

test(
  "a locked nested file reports a bounded sharing failure and never counts as removed",
  { skip: process.platform !== "win32", timeout: 20_000 },
  async (t) => {
    const temp = await realpath(tmpdir())
    const workspace = await mkdtemp(join(temp, "devstation-launcher-smoke-"))
    const nested = join(workspace, "Browser", "Default", "Cache")
    const locked = join(nested, "held")
    await mkdir(nested, { recursive: true })
    const holder = spawn(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference='Stop'; " +
          "$file=[IO.File]::Open($env:DEVSTATION_TEST_LOCK,'CreateNew','ReadWrite','ReadWrite'); " +
          "try { Write-Output 'ready'; Start-Sleep -Seconds 30 } finally { $file.Dispose() }",
      ],
      {
        env: { ...process.env, DEVSTATION_TEST_LOCK: locked },
        windowsHide: true,
        stdio: ["ignore", "pipe", "inherit"],
      }
    )
    const exited = once(holder, "exit")
    exited.catch(() => undefined)
    async function release() {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill()
      await exited
    }
    t.after(async () => {
      await release()
      await rm(workspace, { force: true, recursive: true })
    })
    const [ready] = await once(holder.stdout, "data", {
      signal: AbortSignal.timeout(10_000),
    })
    assert.match(String(ready), /ready/)

    const scope = { local: temp, temp, workspace, fixtures: [] }
    const start = performance.now()
    await assert.rejects(removeSmokeDirectories(scope), (error) => {
      assert(error instanceof AggregateError)
      assert.equal(error.errors.length, 1)
      assert.match(
        error.errors[0].message,
        /^Directory cleanup workspace: remove failed with (?:EPERM|EBUSY|ENOTEMPTY) after \d+ ms$/
      )
      return true
    })
    assert(performance.now() - start < 6000)
    assert((await lstat(locked)).isFile())
    assert.equal(holder.exitCode, null)

    await release()
    await removeSmokeDirectories(scope)
    await assert.rejects(lstat(workspace), { code: "ENOENT" })
  }
)
