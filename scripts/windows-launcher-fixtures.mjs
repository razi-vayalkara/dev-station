import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { readFile, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { powershell, run } from "./windows-package-process.mjs"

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
  environment = process.env
) {
  const id = randomUUID().replaceAll("-", "")
  const path = join(local, "DevStation.Test." + id)
  paths.push(path)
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
      timeout: 10_000,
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

export function launchFixture(executable, args, { cwd, env } = {}) {
  const child = spawn(executable, args, {
    cwd,
    env,
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
  })
  let status = ""
  child.stderr.setEncoding("ascii").on("data", (chunk) => {
    if (status.length < 128) status += chunk.slice(0, 128 - status.length)
  })
  const exit = once(child, "exit")
  const outcome = once(child, "close").then(([code, signal]) => {
    const match = /^DEVSTATION_LAUNCHER ([A-Z_]{1,48})\n$/.exec(status)
    return { code, signal, status: match?.[1] ?? null }
  })
  exit.catch(() => undefined)
  outcome.catch(() => undefined)
  return { child, exit, outcome, started: performance.now() }
}

export async function expectStartupStatus(
  process,
  status,
  code = 1,
  timeout = 12_000
) {
  const timer = setTimeout(() => process.child.kill(), timeout)
  try {
    assert.deepEqual(await process.outcome, { code, signal: null, status })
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
