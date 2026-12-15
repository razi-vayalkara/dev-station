import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { lstat, readFile, realpath, rm, stat } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import { controlledEnvironment, powershell, run } from "./windows-package-process.mjs"

const provision = fileURLToPath(
  new URL("./provision-windows-launcher-test.ps1", import.meta.url)
)

export function localAppData() {
  return run(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)",
    ],
    { capture: true }
  )
}

export async function provisionFixture(
  local,
  paths,
  runtime,
  webPort,
  daemonPort,
  database,
  environment = process.env,
  packaged = false
) {
  const id = randomUUID().replaceAll("-", "")
  const path = join(local, "DevStation.Test." + id)
  paths.push(path)
  if (packaged) {
    const helper = spawn(join(runtime, "installer", "DevStation.Setup.exe"), ["--test-launcher-config", id], {
      cwd: runtime,
      windowsHide: true,
      env: {
        ...controlledEnvironment(process.env.TEMP),
        LOCALAPPDATA: local,
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
      },
      stdio: ["pipe", "pipe", "ignore"],
    })
    const closed = once(helper, "close")
    let output = ""
    helper.stdout.setEncoding("utf8").on("data", (data) => { output += data })
    helper.stdin.end(JSON.stringify({ runtimeRoot: runtime, webPort, daemonPort }) + "\n")
    const timeout = setTimeout(() => helper.kill(), 90_000)
    try {
      const [code] = await closed
      assert.equal(code, 0, "Disposable launcher provisioning failed: " + output)
      assert.equal(JSON.parse(output).ok, true)
      assert.equal(await realpath(path), path)
    } finally { clearTimeout(timeout) }
    return { id, path, webPort, daemonPort, origin: "http://127.0.0.1:" + webPort }
  }
  const actual = await run(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      provision,
      "-RuntimeRoot",
      runtime,
      "-FixtureId",
      id,
      "-WebPort",
      String(webPort),
      "-DaemonPort",
      String(daemonPort),
      "-DisposableDatabase",
    ],
    {
      env: { ...environment, DEVSTATION_PACKAGE_DATABASE_URL: database },
      capture: true,
    }
  )
  assert.equal(
    actual.toLowerCase(),
    path.toLowerCase(),
    "Unexpected provisioned configuration path"
  )
  return {
    id,
    path,
    webPort,
    daemonPort,
    origin: "http://127.0.0.1:" + webPort,
  }
}

export function launchFixture(
  executable,
  args,
  { cwd, env, captureStatus = true } = {}
) {
  const child = spawn(executable, args, {
    cwd,
    env,
    windowsHide: true,
    stdio: ["ignore", "ignore", captureStatus ? "pipe" : "ignore"],
  })
  let status = ""
  child.stderr?.setEncoding("ascii").on("data", (chunk) => {
    if (status.length < 128) status += chunk.slice(0, 128 - status.length)
  })
  const exit = once(child, "exit")
  const outcome =
    captureStatus &&
    once(child, "close").then(([code, signal]) => {
      const match = /^DEVSTATION_LAUNCHER ([A-Z_]{1,48})\n$/.exec(status)
      return { code, signal, status: match?.[1] ?? null }
    })
  exit.catch(() => undefined)
  if (outcome) outcome.catch(() => undefined)
  return { child, exit, outcome, started: performance.now() }
}

export async function expectStartupStatus(
  process,
  status,
  code = 1,
  timeout = 12_000
) {
  assert(process.outcome, "Startup status capture is required")
  let expired = false
  const timer = setTimeout(() => {
    expired = true
    process.child.stderr.destroy()
    process.child.kill()
  }, timeout)
  try {
    const result = await process.outcome
    assert(
      !expired,
      "Launcher did not finish startup status reporting before the deadline"
    )
    assert.deepEqual(result, { code, signal: null, status })
  } finally {
    clearTimeout(timer)
  }
}

export async function expectMissingRuntime(executable, config, launch) {
  await assert.rejects(
    stat(join(dirname(executable), "runtime-manifest.json")),
    {
      code: "ENOENT",
    }
  )
  await expectStartupStatus(
    launch(config, "--validate-test-config"),
    "CONFIGURATION_VALID",
    0
  )
  await expectStartupStatus(launch(config), "INVALID_RUNTIME")
  const contents = await readFile(
    join(config.path, "Logs", "launcher.log"),
    "utf8"
  )
  assert.match(contents, /\bINVALID_RUNTIME\b/)
}

export async function withSmokeCleanup(
  body,
  cleanup,
  label = "Launcher smoke"
) {
  const failures = []
  let result
  try {
    result = await body()
  } catch (error) {
    failures.push(error)
  }
  try {
    await cleanup()
  } catch (error) {
    failures.push(error)
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length === 2)
    throw new AggregateError(failures, `${label} and cleanup both failed`)
  return result
}

function filesystemCategory(error) {
  return /^[A-Z0-9_]{1,32}$/.test(error.code ?? "") ? error.code : "UNEXPECTED"
}

const transientRemovalErrors = new Set([
  "EBUSY",
  "EMFILE",
  "ENFILE",
  "ENOTEMPTY",
  "EPERM",
])

export async function removeSmokeDirectories({
  local,
  temp,
  workspace,
  fixtures,
}) {
  const localRoot = (await realpath(local)).toLowerCase()
  const tempRoot = (await realpath(temp)).toLowerCase()
  const results = await Promise.allSettled(
    [...fixtures, workspace].map(async (path, i) => {
      const label = path === workspace ? "workspace" : `fixture ${i + 1}`
      const start = performance.now()
      let phase = "resolve"
      console.log(`Directory cleanup ${label}: resolving`)
      try {
        const parent = dirname(path).toLowerCase()
        const name = basename(path)
        assert(
          path === workspace
            ? parent === tempRoot &&
                /^devstation-launcher-smoke-[a-zA-Z0-9]{6}$/.test(name)
            : parent === localRoot &&
                /^DevStation\.Test\.[a-f0-9]{32}$/.test(name)
        )
        const entry = await lstat(path).catch((error) => {
          if (error.code !== "ENOENT") throw error
        })
        if (!entry) {
          console.log(`Directory cleanup ${label}: already absent`)
          return
        }
        phase = "validate"
        assert(entry.isDirectory() && !entry.isSymbolicLink())
        const actual = await realpath(path)
        assert.equal(actual.toLowerCase(), path.toLowerCase())

        phase = "remove"
        console.log(`Directory cleanup ${label}: removing`)
        for (let attempt = 1; ; attempt++) {
          try {
            // Retry the directory as a unit. Recursive rm retries otherwise
            // compound at each ancestor of a locked file.
            await rm(actual, { recursive: true, maxRetries: 0 })
            break
          } catch (error) {
            if (attempt === 3 || !transientRemovalErrors.has(error.code))
              throw error
            console.log(
              `Directory cleanup ${label}: ${filesystemCategory(error)} on attempt ${attempt} after ${Math.round(performance.now() - start)} ms`
            )
            await delay(attempt * 200)
          }
        }
        phase = "verify"
        await assert.rejects(lstat(path), { code: "ENOENT" })
        console.log(
          `Directory cleanup ${label}: removed in ${Math.round(performance.now() - start)} ms`
        )
      } catch (error) {
        throw new Error(
          `Directory cleanup ${label}: ${phase} failed with ${filesystemCategory(error)} after ${Math.round(performance.now() - start)} ms`
        )
      }
    })
  )
  const failures = results.filter((result) => result.status === "rejected")
  if (failures.length)
    throw new AggregateError(
      failures.map((result) => result.reason),
      "Smoke directory removal failed"
    )
}
