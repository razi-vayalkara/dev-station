import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import {
  copyFile,
  readdir,
  readFile,
  mkdtemp,
  mkdir,
  open,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { parseArgs } from "node:util"
import { WebSocket } from "ws"
import {
  controlledEnvironment,
  powershell,
  run,
  system32,
} from "./windows-package-process.mjs"
import {
  expectMissingRuntime,
  expectStartupStatus,
  launchFixture,
  localAppData,
  provisionFixture,
  withSmokeCleanup,
} from "./windows-launcher-fixtures.mjs"

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    relocate: { type: "boolean" },
    "lifecycle-only": { type: "boolean" },
    "warm-cycles": { type: "string", default: "1" },
  },
})
assert(positionals.length <= 1, "Supply at most one package path.")
assert.match(values["warm-cycles"], /^(?:[1-9]|10)$/)
const warmCycles = Number(values["warm-cycles"])
const source = resolve(positionals[0] ?? "dist/package/windows-x64")
const legacyFixtureUrl = "postgresql://fixture:unused@127.0.0.1:1/devstation"
const chrome = join(
  process.env.ProgramFiles,
  "Google/Chrome/Application/chrome.exe"
)
const local = await realpath(await localAppData())
const temp = await realpath(tmpdir())
const workspace = await mkdtemp(join(temp, "devstation-launcher-smoke-"))
const root = values.relocate
  ? join(workspace, "DevStation installé 日本語")
  : source
const executable = join(root, "DevStation.exe")
const browserProfile = join(workspace, "Independent Chrome profile")
const extract = join(workspace, "extract")
const fixtureExtract = join(workspace, "failure-extract")
const roaming = join(workspace, "PowerShell roaming profile")
const fixtures = []
let inspector
let protocol
let terminalSocket
const controllers = new Set()
const browserStamps = new Map()

async function reserve(port = 0) {
  const server = createServer((socket) => socket.end())
  server.listen(port, "127.0.0.1")
  await once(server, "listening")
  return server
}

async function ports() {
  const first = await reserve()
  const second = await reserve()
  const result = [first.address().port, second.address().port]
  await Promise.all(
    [first, second].map((server) => new Promise((done) => server.close(done)))
  )
  return result
}

async function fixture(
  webPort,
  daemonPort,
  databaseUrl = legacyFixtureUrl,
  runtime = root
) {
  return provisionFixture(
    local,
    fixtures,
    runtime,
    webPort,
    daemonPort,
    databaseUrl,
    { ...process.env, DEVSTATION_ENV_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64") },
    runtime === root
  )
}

function launch(config, mode = "--test-config") {
  const startedAt = Date.now()
  const processFixture = launchFixture(
    config.executable ?? executable,
    [mode, config.id],
    {
      cwd: workspace,
      env: {
        ...process.env,
        APPDATA: roaming,
        DOTNET_BUNDLE_EXTRACT_BASE_DIR: config.measure
          ? extract
          : fixtureExtract,
        NODE_OPTIONS: "--not-a-node-option",
      },
    }
  )
  controllers.add(processFixture.child)
  return { ...processFixture, startedAt }
}

async function eventually(check, label, timeout = 15_000) {
  const until = performance.now() + timeout
  do {
    const result = await check()
    if (result) return result
    await delay(125)
  } while (performance.now() < until)
  throw new Error("Timed out waiting for " + label)
}

async function readState(config) {
  const bytes = await readFile(
    join(config.path, "State", "instance.json"),
    "utf8"
  ).catch((error) => {
    if (!["ENOENT", "EBUSY", "EPERM"].includes(error.code)) throw error
  })
  return bytes && JSON.parse(bytes)
}

async function log(config) {
  return readFile(join(config.path, "Logs", "launcher.log"), "utf8").catch(
    (error) => {
      if (error.code !== "ENOENT") throw error
      return ""
    }
  )
}

async function running(config, process, holdStartingState = false) {
  let lastState
  let startingState
  let startupFailed = false
  try {
    return await eventually(
      async () => {
        if (
          process.child.exitCode !== null ||
          process.child.signalCode !== null
        )
          throw new Error("Launcher exited before readiness.")
        const state = await readState(config)
        if (state?.owner.pid !== process.child.pid) return
        lastState = state
        if (state.browser) browserStamps.set(state.browser.pid, state.browser)
        if (state.phase === "starting" && holdStartingState && !startingState)
          startingState = await open(
            join(config.path, "State", "instance.json"),
            "r"
          )
        if (state.phase === "running") {
          if (holdStartingState) {
            assert(
              startingState,
              "Warm startup did not exercise a concurrent ownership reader"
            )
            const snapshot = JSON.parse(await startingState.readFile("utf8"))
            assert.equal(snapshot.generation, state.generation)
            assert.equal(snapshot.phase, "starting")
          }
          return state
        }
      },
      "launcher readiness",
      75_000
    )
  } catch (error) {
    startupFailed = true
    try {
      const entries = (await log(config))
        .trim()
        .split(/\r?\n/)
        .filter((line) => {
          // Read the structured launcher log and omit free-form process output.
          const match =
            /^(\d{4}-\d\d-\d\dT[\d:.]+\+00:00) [A-Za-z0-9_]+ daemon=\d+ web=\d+(?: [A-Za-z]+=[A-Za-z0-9_:,]+)*$/.exec(
              line
            )
          if (!match || Date.parse(match[1]) < process.startedAt) return false
          const owner = /\blauncher=(\d+)\b/.exec(line)
          return !owner || Number(owner[1]) === process.child.pid
        })
      const { exitCode, signalCode, pid } = process.child
      const outcome =
        exitCode !== null || signalCode !== null
          ? await Promise.race([process.outcome, delay(500)])
          : undefined
      console.error(
        "Launcher startup diagnostics",
        JSON.stringify(
          {
            pid,
            exitCode,
            signalCode,
            stderrStatus: outcome?.status,
            elapsedMs: Math.round(performance.now() - process.started),
            ownership: lastState && {
              phase: lastState.phase,
              generation: lastState.generation,
              ownerPid: lastState.owner.pid,
              daemonPid: lastState.daemon?.pid,
              webPid: lastState.web?.pid,
              browserPid: lastState.browser?.pid,
            },
            entries,
          },
          null,
          2
        )
      )
    } catch {
      console.error("Launcher startup diagnostics could not be collected.")
    }
    throw error
  } finally {
    try {
      await startingState?.close()
    } catch (error) {
      if (!startupFailed) throw error
      console.error("The startup ownership reader could not be closed.")
    }
  }
}

async function browserCommand(method, params, timeout = 8000) {
  const id = ++protocol.sequence
  return new Promise((resolve, reject) => {
    const { socket } = protocol
    function finish() {
      clearTimeout(timer)
      socket.removeEventListener("message", listener)
      socket.removeEventListener("close", disconnected)
      socket.removeEventListener("error", disconnected)
    }
    function disconnected() {
      finish()
      reject(new Error("Chrome disconnected during " + method))
    }
    const listener = ({ data }) => {
      const message = JSON.parse(data)
      if (message.id !== id) return
      finish()
      if (message.error) reject(new Error("Chrome command failed: " + method))
      else resolve(message.result)
    }
    const timer = setTimeout(() => {
      finish()
      reject(new Error("Chrome command timed out: " + method))
    }, timeout)
    socket.addEventListener("message", listener)
    socket.addEventListener("close", disconnected)
    socket.addEventListener("error", disconnected)
    socket.send(JSON.stringify({ id, method, params }), (error) => {
      if (error) disconnected()
    })
  })
}

async function connectChrome(origin) {
  inspector = spawn(
    chrome,
    [
      "--headless",
      "--disable-gpu",
      "--disable-default-apps",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      "--user-data-dir=" + browserProfile,
      "about:blank",
    ],
    {
      windowsHide: true,
      stdio: "ignore",
      env: {
        ...controlledEnvironment(workspace),
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: local,
      },
    }
  )
  inspector.on("error", () => undefined)
  const port = await eventually(async () => {
    if (inspector.exitCode !== null || inspector.signalCode !== null)
      throw new Error(
        "Independent Chrome exited before its test connection was ready."
      )
    try {
      const first = (
        await readFile(join(browserProfile, "DevToolsActivePort"), "utf8")
      ).split(/\r?\n/)[0]
      if (/^[1-9]\d{0,4}$/.test(first)) return first
    } catch (error) {
      if (!["ENOENT", "EBUSY"].includes(error.code)) throw error
    }
  }, "independent Chrome inspector")
  const page = await eventually(async () => {
    const response = await fetch("http://127.0.0.1:" + port + "/json/list", {
      signal: AbortSignal.timeout(1000),
    }).catch(() => undefined)
    if (!response?.ok) return
    return (await response.json()).find((target) => target.type === "page")
  }, "independent Chrome page")
  const socket = new WebSocket(page.webSocketDebuggerUrl, {
    handshakeTimeout: 8000,
  })
  socket.on("error", () => undefined)
  protocol = { sequence: 0, socket }
  await once(socket, "open")
  await browserCommand("Page.navigate", { url: origin + "/settings" })
  await eventually(
    () =>
      evaluate(
        "location.pathname === '/settings' && document.body?.innerText.includes('Shut down Local Station')"
      ),
    "packaged Settings control"
  )
}

async function evaluate(expression) {
  const result = await browserCommand("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  assert(!result.exceptionDetails, "Chrome evaluation failed")
  return result.result.value
}

function browserPost(operation, data) {
  return evaluate(`(async () => {
    const response = await fetch('/api/runtime-control/${operation}', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(data))}
    });
    return { status: response.status, data: await response.json() };
  })()`)
}

async function internal(config, path, body) {
  const response = await fetch(config.origin + path, {
    ...(body !== undefined && {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: config.origin,
        "X-DevStation-CSRF": "1",
      },
      body: JSON.stringify(body),
    }),
    signal: AbortSignal.timeout(8000),
  })
  assert(response.ok, path + " returned " + response.status)
  return (await response.json()).data
}

async function sizeOf(path) {
  let size = 0
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    size += entry.isDirectory() ? await sizeOf(child) : (await stat(child)).size
  }
  return size
}

async function startWorkload(config) {
  const directory = join(workspace, "Managed service fixtures")
  await mkdir(directory)
  const file = join(directory, "service.cjs")
  await writeFile(
    file,
    [
      'const assert = require("node:assert/strict")',
      'const fs = require("node:fs")',
      'for (const key of ["DATABASE_URL", "DAEMON_AUTH_TOKEN", "DEVSTATION_ENV_ENCRYPTION_KEY", "DEVSTATION_LAUNCHER_MODE"])',
      "  assert.equal(process.env[key], undefined)",
      'fs.writeFileSync(process.argv[2], String(process.pid), { flag: "wx" })',
      "setInterval(() => {}, 1000)",
    ].join("\n")
  )
  const project = await internal(config, "/api/projects", {
    name: "Launcher smoke fixture",
    rootPath: directory,
  })
  const services = `/api/projects/${project.id}/services`
  const node = join(root, "node", "node.exe")
  const pids = []
  for (const [label, preparing] of [
    ["Running fixture", false],
    ["Preparing fixture", true],
  ]) {
    const marker = join(directory, label + ".pid")
    const command = { executable: node, arguments: [file, marker] }
    const service = await internal(config, services, {
      name: label,
      category: "CUSTOM",
      workingDirectory: directory,
      ...command,
      configuredPort: null,
      portStrategy: "MONITOR_ONLY",
      portEnvironmentVariable: null,
      portArguments: [],
      preCommands: preparing ? [command] : [],
    })
    await internal(config, `${services}/${service.id}/start`, {
      environment: "DEVELOPMENT",
    })
    pids.push(
      Number(
        await eventually(async () => {
          try {
            return await readFile(marker, "utf8")
          } catch (error) {
            if (error.code !== "ENOENT") throw error
          }
        }, label)
      )
    )
  }
  return pids
}

function live(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    throw error
  }
}

async function gone(pids) {
  await eventually(
    () => pids.every((pid) => !live(pid)),
    "verified process exit",
    8000
  )
}

async function windowsMetrics(pid) {
  const result = await run(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$p = Get-Process -Id ([int]$env:DEVSTATION_MEASURE_PID); " +
        "$w = Get-CimInstance Win32_PerfRawData_PerfProc_Process -Filter ('IDProcess=' + $p.Id); " +
        "@{ privateBytes = $p.PrivateMemorySize64; privateWorkingSet = $w.WorkingSetPrivate } | ConvertTo-Json -Compress",
    ],
    {
      env: { ...process.env, DEVSTATION_MEASURE_PID: String(pid) },
      capture: true,
    }
  )
  return JSON.parse(result)
}

async function closeFixtureBrowser(stamp, graceful = true) {
  const started = performance.now()
  const command = `
    $ErrorActionPreference = 'Stop'
    $p = Get-Process -Id ([int]$env:DEVSTATION_FIXTURE_BROWSER_PID) -ErrorAction SilentlyContinue
    if (-not $p) { 'already-exited'; exit 0 }
    try {
      $null = $p.Handle
      if ($p.HasExited -or $p.Path -ne $env:DEVSTATION_FIXTURE_BROWSER_IMAGE -or
          $p.StartTime.ToUniversalTime().ToFileTimeUtc() -ne [long]$env:DEVSTATION_FIXTURE_BROWSER_CREATED) { 'stamp-no-longer-live'; exit 0 }
      if (($env:DEVSTATION_FIXTURE_BROWSER_GRACEFUL -ne '1' -or -not $p.CloseMainWindow()) -and -not $p.HasExited) { $p.Kill() }
      if (-not $p.WaitForExit(5000)) {
        if (-not $p.HasExited) { $p.Kill() }
        if (-not $p.WaitForExit(3000)) { throw 'Fixture browser is still running.' }
      }
    } catch {
      if (-not $p.HasExited) { throw }
    }
    'exit-verified'
    exit 0
  `
  const result = await run(
    powershell,
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      capture: true,
      timeout: 12_000,
      env: {
        ...process.env,
        DEVSTATION_FIXTURE_BROWSER_PID: String(stamp.pid),
        DEVSTATION_FIXTURE_BROWSER_CREATED: String(stamp.created),
        DEVSTATION_FIXTURE_BROWSER_IMAGE: stamp.image,
        DEVSTATION_FIXTURE_BROWSER_GRACEFUL: graceful ? "1" : "0",
      },
    }
  )
  console.log(
    `Fixture Chrome close (${graceful ? "warm startup" : "teardown"}): ${result} in ${Math.round(performance.now() - started)} ms`
  )
}

async function verifyFixtureProfilesClosed(profiles) {
  const started = performance.now()
  // Chrome can leave profile workers draining after the stamped browser exits.
  const profileExitBudgetMs = 20_000
  const command = String.raw`
    $ErrorActionPreference = 'Stop'
    $patterns = foreach ($profile in (ConvertFrom-Json $env:DEVSTATION_SMOKE_PROFILES)) {
      $path = [regex]::Escape($profile)
      '(?:^|\s)(?:"--user-data-dir=' + $path + '"|--user-data-dir="' + $path + '"|--user-data-dir=' + $path + ')(?=\s|$)'
    }
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    do {
      $remaining = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='chrome_crashpad_handler.exe'" | Where-Object {
        $line = $_.CommandLine
        $line -and ($patterns | Where-Object { $line -match $_ })
      })
      if ($remaining.Count -eq 0 -or $clock.ElapsedMilliseconds -ge ${profileExitBudgetMs}) { break }
      Start-Sleep -Milliseconds 125
    } while ($true)
    [PSCustomObject]@{ pids = @($remaining | ForEach-Object { $_.ProcessId }) } | ConvertTo-Json -Compress
  `
  const output = await run(
    powershell,
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      capture: true,
      timeout: profileExitBudgetMs + 8_000,
      env: {
        ...process.env,
        DEVSTATION_SMOKE_PROFILES: JSON.stringify(profiles),
      },
    }
  )
  const { pids } = JSON.parse(output)
  assert(Array.isArray(pids) && pids.every(Number.isInteger))
  console.log(
    `Fixture Chrome profile census: ${pids.length} remaining in ${Math.round(performance.now() - started)} ms`
  )
  assert.equal(
    pids.length,
    0,
    "Fixture-owned Chrome processes are still active: " + pids.join(", ")
  )
}

function stillRunning(child) {
  return child?.pid && child.exitCode === null && child.signalCode === null
}

async function stopChild(child, grace = 0) {
  if (grace && stillRunning(child))
    await once(child, "exit", { signal: AbortSignal.timeout(grace) }).catch(
      (error) => {
        if (error.name !== "AbortError") throw error
      }
    )
  if (!stillRunning(child)) return
  child.kill()
  if (stillRunning(child))
    await once(child, "exit", { signal: AbortSignal.timeout(5000) })
}

async function smoke() {
  await mkdir(roaming)
  if (values.relocate)
    await run(
      join(system32, "robocopy.exe"),
      [
        source,
        root,
        "/E",
        "/R:1",
        "/W:1",
        "/XJ",
        "/MT:16",
        "/NFL",
        "/NDL",
        "/NJH",
        "/NJS",
        "/NP",
      ],
      { allowedExitCodes: [0, 1], timeout: 180_000 }
    )
  const [web, daemon] = await ports()
  if (!values["lifecycle-only"]) {
    const missing = launch({ id: randomUUID().replaceAll("-", "") })
    await expectStartupStatus(missing, "INVALID_CONFIGURATION")
    const invalid = await fixture(web, daemon)
    await writeFile(
      join(invalid.path, "Config", "current.json"),
      "invalid DPAPI data"
    )
    await expectStartupStatus(launch(invalid), "INVALID_CONFIGURATION")
    const partial = join(workspace, "DevStation partial runtime")
    await mkdir(partial)
    const copiedExe = join(partial, "DevStation.exe")
    await copyFile(executable, copiedExe)
    const missingRuntime = await fixture(web, daemon, legacyFixtureUrl, partial)
    missingRuntime.executable = copiedExe
    await expectMissingRuntime(copiedExe, missingRuntime, launch)
    console.log("PASS missing and corrupt configuration and missing runtime")

    const collision = await fixture(web, daemon)
    const occupied = await reserve(web)
    try {
      await expectStartupStatus(launch(collision), "PORT_OCCUPIED")
      assert.match(await log(collision), /PORT_OCCUPIED/)
      assert.equal(occupied.listening, true)
    } finally {
      await new Promise((done) => occupied.close(done))
    }
    console.log("PASS occupied port and unrelated listener preservation")

    const bindRace = await fixture(web, daemon)
    const lateController = launch(bindRace)
    const bindState = await eventually(async () => {
      const state = await readState(bindRace)
      if (state?.owner.pid === lateController.child.pid && state.daemon)
        return state
    }, "daemon creation before web bind")
    const lateListener = await reserve(web)
    try {
      await expectStartupStatus(lateController, "PORT_OCCUPIED", 1, 70_000)
      assert.match(await log(bindRace), /PORT_OCCUPIED/)
      assert(lateListener.listening)
      await gone([bindState.daemon.pid])
    } finally {
      await new Promise((done) => lateListener.close(done))
    }
    console.log("PASS post-preflight bind race and owned startup rollback")

    const unavailable = await fixture(web, daemon)
    await writeFile(join(unavailable.path, "Config", "Setup", "sqlite-selection.bin"), "damaged")
    await expectStartupStatus(launch(unavailable), "SQLITE_RECOVERY_REQUIRED", 1, 70_000)
    console.log("PASS damaged SQLite selection and startup rollback")
  }

  const config = await fixture(web, daemon)
  config.measure = true
  const controller = launch(config)
  const first = await running(config, controller)
  const coldMs = Math.round(performance.now() - controller.started)
  assert.equal(first.owner.pid, controller.child.pid)
  assert.equal(
    (await internal(config, "/api/daemon/status")).state,
    "connected"
  )
  await internal(config, "/api/projects")
  const memory = await windowsMetrics(first.owner.pid)
  assert(
    memory.privateWorkingSet > 0 &&
      memory.privateWorkingSet <= 100 * 1024 * 1024
  )
  const extractionBytes = await sizeOf(extract).catch((error) => {
    if (error.code !== "ENOENT") throw error
    return 0
  })
  console.log(
    JSON.stringify({
      coldMs,
      extractionBytes,
      executableBytes: (await stat(executable)).size,
      ...memory,
    })
  )
  const reopened = launch(config)
  assert.equal((await reopened.exit)[0], 0, await log(config))
  const after = await readState(config)
  assert.equal(after.generation, first.generation)
  assert.deepEqual(after.daemon, first.daemon)
  assert.deepEqual(after.web, first.web)
  console.log(
    "PASS startup and duplicate launch with the same runtime generation"
  )

  const forged = await fetch(config.origin + "/api/runtime-control/preview", {
    method: "POST",
    headers: {
      Origin: config.origin,
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/json",
    },
    body: "{}",
  })
  assert.equal(forged.status, 403)
  await connectChrome(config.origin)
  assert.equal(
    (await browserPost("preview", { oversize: "x".repeat(600) })).status,
    400
  )
  const before = await browserPost("preview", {})
  assert.equal(before.status, 200)
  const servicePids = await startWorkload(config)
  const terminal = await internal(config, "/api/terminals", {
    name: "Launcher PowerShell fixture",
  })
  const { ticket } = await internal(
    config,
    `/api/terminals/${terminal.id}/attach`,
    {}
  )
  const ws = new WebSocket(
    config.origin.replace("http:", "ws:") + "/api/terminals/connect",
    ["devstation-terminal-v1", ticket],
    { origin: config.origin }
  )
  terminalSocket = ws
  ws.on("error", () => undefined)
  let shellOutput = "",
    attachment
  ws.on("message", (bytes) => {
    const message = JSON.parse(bytes)
    if (message.type === "attached") attachment = message.attachmentId
    if (message.type === "output") {
      shellOutput += Buffer.from(message.data, "base64").toString("utf8")
      ws.send(
        JSON.stringify({
          v: 1,
          type: "ack",
          attachmentId: attachment,
          sequence: message.sequence,
        })
      )
    }
  })
  await eventually(
    () => attachment && shellOutput.includes(">"),
    "PowerShell prompt"
  )
  const send = (value) =>
    ws.send(
      JSON.stringify({
        v: 1,
        type: "input",
        attachmentId: attachment,
        data: Buffer.from(value).toString("base64"),
      })
    )
  send(
    "Get-Command Write-Output | Out-Null; Get-ChildItem -LiteralPath $PSHOME | Out-Null; if ($env:DATABASE_URL -or $env:DAEMON_AUTH_TOKEN -or $env:DEVSTATION_ENV_ENCRYPTION_KEY) { throw 'Unexpected runtime secret' }; Write-Output ('LAUNCHER_' + 'PS_READY:' + $PID)"
  )
  await delay(250)
  send("\r")
  const shellPid = Number(
    await eventually(
      () => /LAUNCHER_PS_READY:(\d+)/.exec(shellOutput)?.[1],
      "PowerShell result"
    )
  )
  assert(live(shellPid))
  assert.equal(
    (
      await browserPost("confirm", {
        confirmationId: before.data.confirmationId,
      })
    ).status,
    409
  )
  const fresh = await browserPost("preview", {})
  assert.equal(fresh.status, 200)
  assert.equal(fresh.data.workload.terminals.count, 1)
  assert.equal(fresh.data.workload.running.count, 1)
  assert.equal(fresh.data.workload.preparing.count, 1)
  assert(live(shellPid))
  assert(servicePids.every(live))
  // An unsubmitted confirmation preserves the workload and a later preview remains available.
  const cancelled = await browserPost("preview", {})
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.data.workload.terminals.count, 1)
  assert.equal((await browserPost("confirm", { confirmationId: fresh.data.confirmationId })).status, 202)
  assert.equal((await controller.exit)[0], 0)
  await gone([first.web.pid, first.daemon.pid, shellPid, ...servicePids])
  assert.match(await log(config), /GRACEFUL_CLEANUP_VERIFIED/)
  console.log(
    "PASS forged peer rejection, real Chrome authorization, changed-workload confirmation, PowerShell execution and graceful cleanup"
  )

  async function warmStart(previous, cycle) {
    console.log("Close fixture Chrome before warm startup")
    assert(previous.browser, "Expected an owned Chrome fixture")
    await closeFixtureBrowser(previous.browser)
    browserStamps.delete(previous.browser.pid)
    await verifyFixtureProfilesClosed([join(config.path, "Browser")])
    assert((await stat(join(config.path, "Browser", "Local State"))).isFile())

    const attempt = launch(config)
    const state = await running(config, attempt, true)
    assert.notEqual(state.generation, previous.generation)
    for (const role of ["owner", "daemon", "web", "browser"]) {
      assert(state[role], "Missing process identity for " + role)
      assert.notDeepEqual(state[role], previous[role])
    }
    assert.equal(
      (await internal(config, "/api/daemon/status")).state,
      "connected"
    )
    console.log(
      JSON.stringify({
        cycle,
        warmMs: Math.round(performance.now() - attempt.started),
      })
    )
    return { attempt, state }
  }

  let previous = first
  for (let cycle = 1; cycle < warmCycles; cycle++) {
    const { attempt, state } = await warmStart(previous, cycle)
    const preview = await browserPost("preview", {})
    assert.equal(preview.status, 200)
    const confirmation = await browserPost("confirm", {
      confirmationId: preview.data.confirmationId,
    })
    assert.equal(confirmation.status, 202)
    assert.equal((await attempt.exit)[0], 0)
    await gone([state.daemon.pid, state.web.pid])
    assert.equal(await readState(config), undefined)
    previous = state
  }
  const { attempt: second, state: secondState } = await warmStart(
    previous,
    warmCycles
  )
  console.log("Force controller exit and wait for its runtime to exit")
  second.child.kill()
  await second.exit
  await gone([secondState.web.pid, secondState.daemon.pid])
  const instancePath = join(config.path, "State", "instance.json")
  assert.deepEqual(await readState(config), secondState)
  // Restrict a fixture process so the test can exercise access denied on any Windows runner.
  const protectedProcess = spawn(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class FixtureProcessSecurity
{
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetKernelObjectSecurity(IntPtr process, uint information, byte[] descriptor);

    public static void DenyLimitedQuery(int pid, byte[] descriptor)
    {
        if (!SetKernelObjectSecurity(GetCurrentProcess(), 4, descriptor))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        using (var process = OpenProcess(0x1000, false, pid))
            if (!process.IsInvalid || Marshal.GetLastWin32Error() != 5)
                throw new InvalidOperationException("Expected access denied for the fixture process.");
    }
}
'@
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$dacl = [Security.AccessControl.CommonSecurityDescriptor]::new($false, $false, "D:P(D;;0x1000;;;WD)(A;;GA;;;$sid)(A;;GA;;;SY)")
$bytes = [byte[]]::new($dacl.BinaryLength)
$dacl.GetBinaryForm($bytes, 0)
[FixtureProcessSecurity]::DenyLimitedQuery($PID, $bytes)
[Console]::WriteLine('QUERY_DENIED')
Start-Sleep -Seconds 120
`, "utf16le").toString("base64"),
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] }
  )
  controllers.add(protectedProcess)
  await once(protectedProcess, "spawn")
  const output = createInterface({ input: protectedProcess.stdout })
  try {
    const [status] = await once(output, "line", { signal: AbortSignal.timeout(12_000) })
    assert.equal(status, "QUERY_DENIED")
  } finally {
    output.close()
  }
  async function replaceStale(changes) {
    const record = JSON.stringify({ ...secondState, ...changes })
    // Write through the existing file to retain its private ACL.
    await writeFile(instancePath, record, { flag: "w" })
    return record
  }
  async function expectBlocked(record, status) {
    await expectStartupStatus(launch(config), status)
    assert.equal(await readFile(instancePath, "utf8"), record)
  }

  assert(secondState.browser && live(secondState.browser.pid))
  await expectBlocked(await replaceStale({ owner: secondState.browser }), "OWNERSHIP_UNCERTAIN")
  await expectBlocked(await replaceStale({
    web: { ...secondState.web, pid: protectedProcess.pid, image: powershell },
  }), "OWNERSHIP_UNCERTAIN")

  const reused = await replaceStale({ web: { ...secondState.web, pid: protectedProcess.pid } })
  const occupied = createServer((socket) => socket.destroy())
  occupied.listen(secondState.webPort, "127.0.0.1")
  await once(occupied, "listening")
  try {
    await expectBlocked(reused, "STALE_OWNERSHIP")
    assert(occupied.listening)
  } finally {
    await new Promise((done) => occupied.close(done))
  }
  console.log("PASS verified owner, unverified process identity, and occupied stale port preserve state")

  console.log("Start launcher with a reused web PID and missing owner and daemon PIDs")
  const recovered = launch(config)
  const recoveredState = await running(config, recovered)
  assert.notEqual(recoveredState.generation, secondState.generation)
  assert.equal(protectedProcess.exitCode, null)
  const killer = (stamp) =>
    run(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$p = Get-Process -Id ([int]$env:DEVSTATION_OWNED_FIXTURE_PID); " +
          "if ($p.Path -ne $env:DEVSTATION_OWNED_FIXTURE_IMAGE -or $p.StartTime.ToUniversalTime().ToFileTimeUtc() -ne [long]$env:DEVSTATION_OWNED_FIXTURE_CREATED) { throw 'Fixture identity changed' }; $p.Kill()",
      ],
      {
        env: {
          ...process.env,
          DEVSTATION_OWNED_FIXTURE_PID: String(stamp.pid),
          DEVSTATION_OWNED_FIXTURE_IMAGE: stamp.image,
          DEVSTATION_OWNED_FIXTURE_CREATED: stamp.created,
        },
      }
    )
  console.log("Force web exit and wait for its runtime to exit")
  await killer(recoveredState.web)
  assert.equal((await recovered.exit)[0], 1)
  await gone([recoveredState.web.pid, recoveredState.daemon.pid])
  console.log(
    "Start launcher after forced web exit and exercise forced daemon exit"
  )
  const last = launch(config)
  const lastState = await running(config, last)
  await killer(lastState.daemon)
  assert.equal((await last.exit)[0], 1)
  await gone([lastState.web.pid, lastState.daemon.pid])
  await assert.rejects(stat(join(root, ".next", "server", "route-cache")), {
    code: "ENOENT",
  })
  console.log(
    "PASS forced controller, web, and daemon exits, descendant cleanup, and stale ownership recovery"
  )
}

async function cleanup() {
  const failures = []
  async function settle(operations) {
    for (const result of await Promise.allSettled(operations))
      if (result.status === "rejected") failures.push(result.reason)
  }

  console.log("Clean up launcher fixture sockets and controllers")
  terminalSocket?.terminate()
  await settle([...controllers].map((child) => stopChild(child)))
  for (const child of controllers) child.stderr?.destroy()
  console.log("Close and verify independent and launcher fixture browsers")
  if (protocol?.socket.readyState === WebSocket.OPEN)
    await browserCommand("Browser.close", undefined, 2000).catch(
      () => undefined
    )
  protocol?.socket.terminate()
  await settle([
    stopChild(inspector, 3000),
    ...[...browserStamps.values()].map((stamp) =>
      closeFixtureBrowser(stamp, false)
    ),
  ])
  await settle([
    verifyFixtureProfilesClosed([
      browserProfile,
      ...fixtures.map((path) => join(path, "Browser")),
    ]),
  ])

  console.log("Remove and verify launcher fixture directories")
  const directoryCleanup = `
    import { removeSmokeDirectories } from ${JSON.stringify(new URL("./windows-launcher-fixtures.mjs", import.meta.url).href)}
    await removeSmokeDirectories(JSON.parse(process.env.DEVSTATION_SMOKE_DIRECTORIES))
  `
  await settle([
    run(process.execPath, ["--input-type=module", "--eval", directoryCleanup], {
      env: {
        ...process.env,
        DEVSTATION_SMOKE_DIRECTORIES: JSON.stringify({
          local,
          temp,
          workspace,
          fixtures,
        }),
      },
      timeout: 25_000,
    }),
  ])
  if (failures.length)
    throw new AggregateError(failures, "Launcher fixture cleanup failed")
  console.log("PASS verified fixture process and directory cleanup")
}

await withSmokeCleanup(async () => {
  try {
    await smoke()
  } catch (error) {
    console.error("Primary launcher smoke failure:", error)
    throw error
  }
}, cleanup)
