import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import {
  copyFile,
  readdir,
  readFile,
  mkdtemp,
  mkdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import { parseArgs } from "node:util"
import pg from "pg"
import { WebSocket as TerminalSocket } from "ws"
import {
  controlledEnvironment,
  disposableDatabaseUrl,
  powershell,
  run,
  system32,
} from "./windows-package-process.mjs"

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    relocate: { type: "boolean" },
    "lifecycle-only": { type: "boolean" },
  },
})
assert(positionals.length <= 1, "Supply at most one package path.")
const source = resolve(positionals[0] ?? "dist/package/windows-x64")
const database = disposableDatabaseUrl(
  process.env.DEVSTATION_PACKAGE_DATABASE_URL,
  "devstation"
)
const provision = fileURLToPath(
  new URL("./provision-windows-launcher-test.ps1", import.meta.url)
)
const chrome = join(
  process.env.ProgramFiles,
  "Google/Chrome/Application/chrome.exe"
)
const local = await run(
  powershell,
  [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)",
  ],
  { capture: true }
)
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
  databaseUrl = database,
  runtime = root
) {
  const id = randomUUID().replaceAll("-", "")
  const path = join(local, "DevStation.Test." + id)
  fixtures.push(path)
  await run(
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
      env: { ...process.env, DEVSTATION_PACKAGE_DATABASE_URL: databaseUrl },
      capture: true,
    }
  )
  return {
    id,
    path,
    webPort,
    daemonPort,
    origin: "http://127.0.0.1:" + webPort,
  }
}

function launch(config) {
  const child = spawn(
    config.executable ?? executable,
    ["--test-config", config.id],
    {
      windowsHide: true,
      stdio: "ignore",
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
  controllers.add(child)
  const exit = once(child, "exit")
  exit.catch(() => undefined)
  return { child, exit, started: performance.now() }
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

async function running(config, process) {
  return eventually(
    async () => {
      if (process.child.exitCode !== null || process.child.signalCode !== null)
        throw new Error(
          "Launcher exited before readiness. " + (await log(config))
        )
      const state = await readState(config)
      if (state?.browser) browserStamps.set(state.browser.pid, state.browser)
      if (state?.phase === "running" && state.owner.pid === process.child.pid)
        return state
    },
    "launcher readiness",
    75_000
  )
}

async function browserCommand(method, params) {
  const id = ++protocol.sequence
  return new Promise((resolve, reject) => {
    const listener = ({ data }) => {
      const message = JSON.parse(data)
      if (message.id !== id) return
      clearTimeout(timer)
      protocol.socket.removeEventListener("message", listener)
      if (message.error) reject(new Error("Chrome command failed: " + method))
      else resolve(message.result)
    }
    const timer = setTimeout(() => {
      protocol.socket.removeEventListener("message", listener)
      reject(new Error("Chrome command timed out: " + method))
    }, 8000)
    protocol.socket.addEventListener("message", listener)
    protocol.socket.send(JSON.stringify({ id, method, params }))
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
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await once(socket, "open")
  protocol = { sequence: 0, socket }
  await browserCommand("Page.navigate", { url: origin + "/settings" })
  await eventually(
    () =>
      evaluate(
        "location.pathname === '/settings' && document.body?.innerText.includes('Shut down DevStation')"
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

async function closeFixtureBrowser(stamp) {
  const command = `
    $ErrorActionPreference = 'Stop'
    $p = Get-Process -Id ([int]$env:DEVSTATION_FIXTURE_BROWSER_PID) -ErrorAction SilentlyContinue
    if (-not $p) { exit 0 }
    try {
      $null = $p.Handle
      if ($p.HasExited -or $p.Path -ne $env:DEVSTATION_FIXTURE_BROWSER_IMAGE -or
          $p.StartTime.ToUniversalTime().ToFileTimeUtc() -ne [long]$env:DEVSTATION_FIXTURE_BROWSER_CREATED) { exit 0 }
      if (-not $p.CloseMainWindow() -and -not $p.HasExited) { $p.Kill() }
      if (-not $p.WaitForExit(5000)) {
        if (-not $p.HasExited) { $p.Kill() }
        if (-not $p.WaitForExit(3000)) { throw 'Fixture browser is still running.' }
      }
    } catch {
      if (-not $p.HasExited) { throw }
    }
    exit 0
  `
  await run(
    powershell,
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      env: {
        ...process.env,
        DEVSTATION_FIXTURE_BROWSER_PID: String(stamp.pid),
        DEVSTATION_FIXTURE_BROWSER_CREATED: String(stamp.created),
        DEVSTATION_FIXTURE_BROWSER_IMAGE: stamp.image,
      },
    }
  )
}

try {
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
    assert.equal((await missing.exit)[0], 1)
    const invalid = await fixture(web, daemon)
    await writeFile(
      join(invalid.path, "Config", "secrets.bin"),
      "invalid DPAPI data"
    )
    assert.equal((await launch(invalid).exit)[0], 1)
    const partial = join(workspace, "DevStation partial runtime")
    await mkdir(partial)
    const copiedExe = join(partial, "DevStation.exe")
    await copyFile(executable, copiedExe)
    const missingRuntime = await fixture(web, daemon, database, partial)
    assert.equal(
      (await launch({ ...missingRuntime, executable: copiedExe }).exit)[0],
      1
    )
    assert.match(await log(missingRuntime), /INVALID_RUNTIME/)
    console.log("PASS missing and corrupt configuration and missing runtime")

    const occupied = await reserve()
    try {
      const collision = await fixture(occupied.address().port, daemon)
      assert.equal((await launch(collision).exit)[0], 1)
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
      assert.equal((await lateController.exit)[0], 1)
      assert.match(await log(bindRace), /PORT_OCCUPIED/)
      assert(lateListener.listening)
      await gone([bindState.daemon.pid])
    } finally {
      await new Promise((done) => lateListener.close(done))
    }
    console.log("PASS post-preflight bind race and owned startup rollback")

    const unused = await reserve()
    const offline = new URL(database)
    offline.port = String(unused.address().port)
    await new Promise((done) => unused.close(done))
    const unreachable = await fixture(web, daemon, offline.href)
    assert.equal((await launch(unreachable).exit)[0], 1)
    assert.match(await log(unreachable), /DATABASE_NOT_READY/)
    console.log("PASS unreachable PostgreSQL and startup rollback")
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
  const ws = new TerminalSocket(
    config.origin.replace("http:", "ws:") + "/api/terminals/connect",
    ["devstation-terminal-v1", ticket],
    { origin: config.origin }
  )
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
  const observer = new pg.Client({ connectionString: database })
  await observer.connect()
  async function databasePeers() {
    const { rows } = await observer.query(
      "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND usename = current_user AND pid <> pg_backend_pid()"
    )
    return rows.map(({ pid }) => pid)
  }
  try {
    const pools = await eventually(
      async () => {
        await internal(config, "/api/projects")
        const active = await databasePeers()
        return active.length ? active : undefined
      },
      "a live daemon database connection",
      3000
    )
    assert.equal(
      (
        await browserPost("confirm", {
          confirmationId: fresh.data.confirmationId,
        })
      ).status,
      202
    )
    assert.equal((await controller.exit)[0], 0)
    await gone([first.web.pid, first.daemon.pid, shellPid, ...servicePids])
    await eventually(async () => {
      const remaining = await databasePeers()
      return pools.every((pid) => !remaining.includes(pid))
    }, "daemon database connections to close while PostgreSQL stays available")
  } finally {
    await observer.end()
  }
  assert.match(await log(config), /GRACEFUL_CLEANUP_VERIFIED/)
  console.log(
    "PASS forged peer rejection, real Chrome authorization, changed-workload confirmation, PowerShell execution and graceful cleanup"
  )

  await closeFixtureBrowser(first.browser)
  browserStamps.delete(first.browser.pid)
  const second = launch(config)
  const secondState = await running(config, second)
  console.log(
    JSON.stringify({ warmMs: Math.round(performance.now() - second.started) })
  )
  second.child.kill()
  await second.exit
  await gone([secondState.web.pid, secondState.daemon.pid])
  const recovered = launch(config)
  const recoveredState = await running(config, recovered)
  assert.notEqual(recoveredState.generation, secondState.generation)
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
  await killer(recoveredState.web)
  assert.equal((await recovered.exit)[0], 1)
  await gone([recoveredState.web.pid, recoveredState.daemon.pid])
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
} finally {
  const failures = []
  for (const child of controllers) {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        const exited = once(child, "exit")
        child.kill()
        await exited
      } catch (error) {
        failures.push(error)
      }
    }
  }
  if (protocol) {
    await browserCommand("Browser.close").catch(() => undefined)
    protocol.socket.close()
  }
  if (
    inspector?.pid &&
    inspector.exitCode === null &&
    inspector.signalCode === null
  ) {
    await Promise.race([once(inspector, "exit"), delay(3000)])
    if (inspector.exitCode === null && inspector.signalCode === null)
      inspector.kill()
  }
  for (const stamp of browserStamps.values()) {
    try {
      await closeFixtureBrowser(stamp)
    } catch (error) {
      failures.push(error)
    }
  }
  for (const path of fixtures) {
    try {
      const actual = await realpath(path).catch((error) => {
        if (error.code !== "ENOENT") throw error
      })
      if (!actual) continue
      assert.equal(
        dirname(actual).toLowerCase(),
        (await realpath(local)).toLowerCase()
      )
      await rm(actual, { recursive: true, maxRetries: 10, retryDelay: 200 })
    } catch (error) {
      failures.push(error)
    }
  }
  assert.equal(dirname(await realpath(workspace)), temp)
  await rm(workspace, { recursive: true, maxRetries: 5, retryDelay: 200 })
  if (failures.length)
    throw new AggregateError(failures, "Launcher fixture cleanup failed")
}
