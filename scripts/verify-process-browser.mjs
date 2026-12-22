import "dotenv/config"

import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import Database from "better-sqlite3"
import { initializeDevelopmentSqlite } from "../lib/persistence/sqlite-development.mjs"
import { nativeBinding } from "../lib/persistence/sqlite-runtime.mjs"
import { WebSocket as NodeWebSocket } from "ws"

const browserPath =
  process.env.DEVSTATION_BROWSER ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
const token = randomBytes(32).toString("base64url")
const fixture = await mkdtemp(join(await realpath(tmpdir()), "devstation-process-ui-"))
const sqliteFile = initializeDevelopmentSqlite(join(fixture, "application.sqlite"), nativeBinding)
const database = new Database(sqliteFile, { fileMustExist: true, timeout: 100, nativeBinding })
database.pragma("foreign_keys = ON")
const encryptionKey = randomBytes(32).toString("base64")
const projectRoot = join(fixture, "Runtime Project 日本語")
let socket
let nextId = 0
const pending = new Map()
const browserErrors = []
let tokenSeen = false
let daemon
let next
let browser
let recognizedFixture
let externalPortFixture
let udpPortFixture
let projectId
let serviceId
const registrations = new Map()
const fixturePorts = []
const mode = process.env.DEVSTATION_NEXT_MODE === "dev" ? "dev" : "start"
const headed = process.argv.includes("--headed")
let distDirectory
function startWeb() {
  return start(
    process.execPath,
    ["--experimental-transform-types", "scripts/web-server.mjs", mode],
    { ...environment, NODE_ENV: mode === "dev" ? "development" : "production" }
  )
}

async function waitFor(check, label, timeout = 15_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    try {
      if (await check()) return
    } catch {}
    await delay(75)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  const value = typeof address === "object" && address ? address.port : 0
  await new Promise((resolve) => server.close(resolve))
  return value
}

function start(executable, arguments_, environment, stdio = "ignore", cwd) {
  const child = spawn(executable, arguments_, {
    env: environment,
    windowsHide: true,
    stdio,
    cwd,
  })
  child.on("error", () => {})
  return child
}

async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null)
    return
  child.kill()
  await waitFor(
    () => child.exitCode !== null || child.signalCode !== null,
    "fixture shutdown",
    8_000
  )
}

let app
let upstream
let environment
async function api(path, init = {}) {
  const mutation = init.method && init.method !== "GET"
  const response = await fetch(new URL(path, app), {
    ...init,
    headers: {
      Accept: "application/json",
      ...(mutation ? { "X-DevStation-CSRF": "1", Origin: app.origin } : {}),
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
    signal: AbortSignal.timeout(5_000),
  })
  return { response, body: await response.json() }
}

async function daemonRuntime(id = serviceId, project = projectId) {
  const response = await fetch(
    new URL(`/projects/${project}/services/${id}/runtime`, upstream),
    {
      headers: { Authorization: `Bearer ${token}`, Host: upstream.host },
      signal: AbortSignal.timeout(5_000),
    }
  )
  return (await response.json()).data
}

async function createProject(path) {
  const project = await api("/api/projects", {
    method: "POST",
    body: JSON.stringify({ name: `Runtime ${randomUUID()}`, rootPath: path }),
  })
  assert.equal(project.response.status, 201)
  registrations.set(project.body.data.id, new Set())
  return project.body.data.id
}

async function createService(project, path, configuration) {
  const service = await api(`/api/projects/${project}/services`, {
    method: "POST",
    body: JSON.stringify({
      category: "FRONTEND",
      workingDirectory: path,
      executable: process.execPath,
      arguments: ["-e", "setInterval(()=>{},1000)"],
      configuredPort: null,
      portStrategy: "MONITOR_ONLY",
      portEnvironmentVariable: null,
      portArguments: [],
      ...configuration,
    }),
  })
  assert.equal(service.response.status, 201)
  registrations.get(project).add(service.body.data.id)
  return service.body.data.id
}

const listenSource =
  "const port=Number(process.argv[1]);require('node:http').createServer((_,res)=>res.end(String(process.pid))).listen(port,'127.0.0.1',()=>console.log('Captured port '+port))"
function descendantArguments(port, rootRemains) {
  const root =
    "require('child_process').spawn(process.execPath,['-e',process.argv[1],process.argv[2]],{detached:true,windowsHide:true,stdio:'inherit'}).unref()"
  return [
    "-e",
    rootRemains ? root + ";setInterval(()=>{},1000)" : root,
    listenSource,
    String(port),
  ]
}

async function listenerPid(port) {
  let pid
  await waitFor(async () => {
    pid = Number(
      await (
        await fetch(`http://127.0.0.1:${port}`, {
          signal: AbortSignal.timeout(250),
        })
      ).text()
    )
    return pid > 0
  }, `fixture listener ${port}`)
  return pid
}

async function assertReleased(port, pid) {
  await waitFor(() => processGone(pid), `fixture PID ${pid} to exit`)
  await assert.rejects(
    fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(500) })
  )
}

function command(method, params = {}, timeout = 10_000) {
  const id = ++nextId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`DevTools command timed out: ${method}`))
    }, timeout)
    pending.set(id, (message) => {
      clearTimeout(timer)
      pending.delete(id)
      if (message.error) reject(new Error(`DevTools command failed: ${method}`))
      else resolve(message.result)
    })
    socket.send(JSON.stringify({ id, method, params }))
  })
}

async function evaluate(expression) {
  const result = await command("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  })
  assert.ok(!result.exceptionDetails, "Browser evaluation failed")
  return result.result.value
}

const literal = JSON.stringify
const control = (label, scope = "main") =>
  `([...document.querySelectorAll(${literal(`${scope} :is(button,a)`)})].find(el=>el.getClientRects().length&&(el.textContent.trim()===${literal(label)}||el.getAttribute('aria-label')===${literal(label)})))`
async function click(expression, label) {
  let point
  await waitFor(async () => {
    point = await evaluate(
      `(()=>{const el=${expression};if(!el||el.disabled)return;el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;if(el.contains(document.elementFromPoint(x,y)))return {x,y}})()`
    )
    return point
  }, label)
  await evaluate(`(()=>{const el=${expression};el.focus();el.click()})()`)
}
function processGone(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    if (error.code === "ESRCH") return true
    throw error
  }
}
async function see(text) {
  try {
    await waitFor(
      () =>
        evaluate(
          `document.querySelector('main')?.innerText.includes(${literal(text)})`
        ),
      text
    )
  } catch (error) {
    console.error(
      "Rendered main:",
      await evaluate("document.querySelector('main')?.innerText")
    )
    if (projectId && serviceId)
      console.error(
        "Daemon runtime:",
        await daemonRuntime().catch(() => undefined)
      )
    throw error
  }
}
async function navigate(path) {
  await command(
    "Page.navigate",
    { url: new URL(path, app).href },
    mode === "dev" ? 45_000 : 15_000
  )
  await waitFor(
    () =>
      evaluate(
        `location.pathname+location.search===${literal(path)}&&!!document.querySelector('main')`
      ).catch(() => false),
    path
  )
}

async function openBrowser(profile) {
  const browserEnvironment = { ...process.env }
  delete browserEnvironment.DATABASE_URL
  delete browserEnvironment.TEST_DATABASE_URL
  delete browserEnvironment.DAEMON_AUTH_TOKEN
  delete browserEnvironment.DEVSTATION_ENV_ENCRYPTION_KEY
  browser = start(
    browserPath,
    [
      ...(headed ? [] : ["--headless=new"]),
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    browserEnvironment
  )
  let target
  await waitFor(async () => {
    const active = await readFile(
      join(profile, "DevToolsActivePort"),
      "utf8"
    ).catch(() => "")
    if (!active) return false
    target = await fetch(
      `http://127.0.0.1:${active.split(/\r?\n/)[0]}/json/list`
    )
      .then((response) => response.json())
      .then((list) => list.find((item) => item.type === "page"))
    return target
  }, "Edge DevTools")
  socket = new NodeWebSocket(target.webSocketDebuggerUrl)
  await waitFor(
    () => socket.readyState === NodeWebSocket.OPEN,
    "DevTools connection"
  )
  socket.onmessage = ({ data }) => {
    if (data.includes(token)) tokenSeen = true
    const message = JSON.parse(data)
    if (message.id) pending.get(message.id)?.(message)
    if (message.method === "Runtime.exceptionThrown")
      browserErrors.push("uncaught exception")
    if (
      message.method === "Runtime.consoleAPICalled" &&
      message.params.type === "error"
    )
      browserErrors.push("console error")
  }
  for (const domain of ["Page", "Runtime", "Network"])
    await command(`${domain}.enable`, {}, 60_000)
}

try {
  assert.equal(
    database.prepare('SELECT COUNT(*) FROM "Project"').pluck().get(),
    0,
    "Empty disposable SQLite database required"
  )
  await mkdir(projectRoot)
  await writeFile(join(projectRoot, "preserved.txt"), "unchanged")
  app = new URL(`http://127.0.0.1:${await freePort()}`)
  upstream = new URL(`http://127.0.0.1:${await freePort()}`)
  environment = {
    ...process.env,
    DEVSTATION_SQLITE_FILE: sqliteFile,
    DEVSTATION_ENV_ENCRYPTION_KEY: encryptionKey,
    DAEMON_HOST: "127.0.0.1",
    DAEMON_PORT: upstream.port,
    DAEMON_URL: upstream.origin,
    DAEMON_AUTH_TOKEN: token,
    DEVSTATION_WEB_PORT: app.port,
  }
  daemon = start(process.execPath, ["dist/daemon/src/index.js"], {
    ...environment,
    NODE_ENV: "test",
  })
  if (mode === "dev") {
    distDirectory = `.next/verification-${app.port}`
    environment.DEVSTATION_NEXT_DIST_DIR = distDirectory
  }
  next = startWeb()
  await waitFor(
    async () =>
      (await api("/api/daemon/status")).body.data?.state === "connected",
    "compiled runtimes",
    20_000
  )
  projectId = await createProject(projectRoot)
  const port = await freePort()
  fixturePorts.push(port)
  serviceId = await createService(projectId, projectRoot, {
    name: "Fixture app",
    arguments: ["-e", listenSource, String(port)],
  })
  await openBrowser(join(fixture, "edge-profile"))
  const serviceRow = `[data-service-id="${serviceId}"]`
  const browserAction = control("Open Fixture app in default browser", serviceRow)
  const rowStatus = `document.querySelector(${literal(`${serviceRow} [role="status"]`)})`
  await navigate(`/projects/${projectId}`)
  await waitFor(
    () => evaluate(`${rowStatus}?.textContent.trim() === "Stopped"`),
    "stopped service row"
  )
  assert.equal(await evaluate(`Boolean(${browserAction})`), false)
  await navigate(`/projects/${projectId}/services/${serviceId}`)
  await see("Stopped")
  await waitFor(
    () =>
      evaluate(`Boolean(${control("Start")} && !${control("Start")}.disabled)`),
    "enabled Start"
  )
  assert.equal(
    (
      await api(`/api/projects/${projectId}/services/${serviceId}/start`, {
        method: "POST",
      })
    ).response.status,
    200
  )
  await navigate(`/projects/${projectId}/services/${serviceId}`)
  await see("Running")
  const first = await daemonRuntime()
  assert.ok(first.pid)
  assert.equal(first.status, "RUNNING")
  const firstListener = await listenerPid(port)
  assert.equal(firstListener, first.pid, "managed root owns the listener")
  let browserListener
  let inventoryResult
  try {
    await waitFor(async () => {
      const { response, body } = await api("/api/ports/development")
      inventoryResult = { status: response.status, code: body.error?.code }
      browserListener = body.data?.listeners.find(
        (listener) => listener.port === port &&
          listener.ownership.executionId === first.executionId
      )
      return browserListener
    }, "managed service web address")
  } catch (error) {
    console.error("Development port inventory result:", inventoryResult)
    throw error
  }
  await navigate(`/projects/${projectId}`)
  await waitFor(
    () => evaluate(`${rowStatus}?.textContent.trim() === "Running" && Boolean(${browserAction})`),
    "running service status and browser action"
  )
  assert.equal(await evaluate(`getComputedStyle(${rowStatus}).fontSize`), "12px")
  const dot = `${rowStatus}.querySelector('[aria-hidden="true"]')`
  assert.equal(await evaluate(`getComputedStyle(${dot}).animationName`), "pulse")
  await command("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
  assert.equal(await evaluate(`getComputedStyle(${dot}).animationName`), "none")
  await command("Emulation.setEmulatedMedia", { features: [] })
  // Observe the service-row request without opening a tab in the user's browser.
  await evaluate(`(() => {
    const fetch = window.fetch
    window.fetch = (url, options) => {
      if (url !== "/api/ports/open-browser") return fetch(url, options)
      window.browserLaunch = { method: options.method, body: JSON.parse(options.body) }
      window.fetch = fetch
      return Promise.resolve(Response.json({ ok: true, data: { opened: true } }))
    }
  })()`)
  await click(browserAction, "open running service in default browser")
  await waitFor(() => evaluate("Boolean(window.browserLaunch)"), "browser launch request")
  assert.deepEqual(await evaluate("window.browserLaunch"), {
    method: "POST",
    body: { listenerId: browserListener.id },
  })
  await evaluate(`(() => {
    const fetch = window.fetch
    window.fetch = (url, options) => {
      if (url !== "/api/ports/open-browser") return fetch(url, options)
      window.fetch = fetch
      return Promise.resolve(Response.json({
        ok: false,
        error: { code: "DESKTOP_LAUNCH_FAILED", message: "Browser launch failed." },
      }, { status: 503 }))
    }
  })()`)
  await click(browserAction, "show service browser launch error")
  await waitFor(
    () => evaluate(`document.querySelector('[data-slot="toast"]')?.textContent.includes("Browser launch failed.")`),
    "browser launch error toast"
  )
  await evaluate(`document.querySelector('[data-slot="toast"] button')?.click()`)
  await navigate(`/projects/${projectId}/services/${serviceId}`)
  await see("Running")
  await see(String(first.pid))
  await see("Uptime")
  assert.equal(await evaluate(`${control("Edit service")}?.disabled`), true)
  assert.equal(await evaluate(`${control("Remove service")}?.disabled`), true)
  await command("Page.reload")
  await navigate(`/projects/${projectId}/services/${serviceId}`)
  await see("Running")
  assert.equal(
    (await daemonRuntime()).executionId,
    first.executionId,
    "browser refresh must not restart the process"
  )
  assert.equal(
    (
      await api(`/api/projects/${projectId}/services/${serviceId}/restart`, {
        method: "POST",
      })
    ).response.status,
    200
  )
  await waitFor(async () => {
    const current = await daemonRuntime()
    return (
      current.executionId !== first.executionId &&
      current.status === "RUNNING" &&
      current.pid > 0
    )
  }, "new running execution generation")
  await navigate(`/projects/${projectId}/services/${serviceId}`)
  await see("Running")
  const restarted = await daemonRuntime()
  await waitFor(() => processGone(first.pid), "previous service PID to exit")
  await waitFor(
    () => processGone(firstListener),
    "previous descendant PID to exit"
  )
  const restartedListener = await listenerPid(port)
  assert.equal(
    (
      await api(`/api/projects/${projectId}/services/${serviceId}/stop`, {
        method: "POST",
      })
    ).response.status,
    200
  )
  await navigate(`/projects/${projectId}/services/${serviceId}`)
  await see("Stopped")
  assert.equal((await daemonRuntime()).pid, null)
  await waitFor(() => processGone(restarted.pid), "stopped service PID to exit")
  await assertReleased(port, restartedListener)
  const staleBrowser = await api("/api/ports/open-browser", {
    method: "POST",
    body: JSON.stringify({ listenerId: browserListener.id }),
  })
  assert.equal(staleBrowser.response.status, 409)
  assert.equal(staleBrowser.body.error.code, "LISTENER_CHANGED")
  await navigate(`/projects/${projectId}`)
  await waitFor(
    () => evaluate(`${rowStatus}?.textContent.trim() === "Stopped"`),
    "stopped service row after shutdown"
  )
  assert.equal(await evaluate(`Boolean(${browserAction})`), false)
  console.log("Service row status, reduced motion, and default-browser action verified.")
  const secondPort = await freePort()
  assert.notEqual(secondPort, port)
  fixturePorts.push(secondPort)
  const secondId = await createService(projectId, projectRoot, {
    name: "Root exit fixture",
    arguments: descendantArguments(secondPort, false),
    configuredPort: secondPort,
  })
  const failedId = await createService(projectId, projectRoot, {
    name: "Failed fixture",
    executable: "devstation-fixture-executable-does-not-exist.exe",
  })
  const otherRoot = join(fixture, "Other project")
  await mkdir(otherRoot)
  const otherProject = await createProject(otherRoot)
  const otherService = await createService(otherProject, otherRoot, {
    name: "Independent fixture",
  })
  assert.equal(
    (
      await api(
        `/api/projects/${otherProject}/services/${otherService}/start`,
        { method: "POST" }
      )
    ).response.status,
    200
  )
  const otherPid = (await daemonRuntime(otherService, otherProject)).pid
  await navigate(`/projects/${projectId}`)
  await see("3 configured")
  const bulkStart = await api(`/api/projects/${projectId}/start`, {
    method: "POST",
  })
  assert.equal(bulkStart.response.status, 200)
  assert.ok(
    bulkStart.body.data.results.some(
      (result) => result.serviceId === failedId && result.error
    )
  )
  await navigate(`/projects/${projectId}`)
  await see("2 running")
  const secondJob = await daemonRuntime(secondId)
  assert.equal(secondJob.pid, null)
  assert.equal(secondJob.status, "RUNNING")
  const bulkPid = await listenerPid(port)
  const secondPid = await listenerPid(secondPort)
  const beforeNextRestart = await daemonRuntime()
  await command("Browser.close").catch(() => undefined)
  await waitFor(
    () => browser.exitCode !== null || browser.signalCode !== null,
    "browser close"
  )
  socket.close()
  assert.equal(
    (await daemonRuntime()).executionId,
    beforeNextRestart.executionId
  )
  await openBrowser(join(fixture, "reopened-profile"))
  await stop(next)
  next = undefined
  assert.equal(
    (await daemonRuntime()).executionId,
    beforeNextRestart.executionId,
    "Next shutdown must not stop daemon-owned services"
  )
  next = startWeb()
  await waitFor(
    async () =>
      (await api("/api/daemon/status")).body.data?.state === "connected",
    "restarted Next frontend",
    20_000
  )
  await navigate(`/projects/${projectId}`)
  await see("2 running")
  await navigate("/ports")
  const sidebar = 'nav[aria-label="Running ports"]'
  const selectedHeader = "[data-selected-port-header]"
  const logs = "[data-service-logs-workspace]"
  const viewportMatrix = [
    [320, 500],
    [375, 667],
    [768, 600],
    [1023, 768],
    [1024, 768],
    [1440, 900],
    [1920, 1080],
  ]
  const measurements = []
  await see("Select a port")
  await waitFor(
    () =>
      evaluate(
        `document.querySelector('${sidebar}')?.innerText.includes('Root exit fixture')`
      ),
    "running port rows"
  )
  const started = performance.now()
  const inventory = (await api("/api/ports/development")).body.data
  console.log(
    `development_inventory_ms=${(performance.now() - started).toFixed(1)}; count=${inventory.listeners.length}`
  )
  const rootPort = inventory.listeners.find((row) => row.port === port)
  const descendantPort = inventory.listeners.find(
    (row) => row.port === secondPort
  )
  assert.equal(rootPort.pid, bulkPid)
  assert.equal(descendantPort.pid, secondPid)
  assert.equal(descendantPort.ownership.executionId, secondJob.executionId)
  assert.equal(rootPort.ownership.executionId, beforeNextRestart.executionId)
  assert.equal((await daemonRuntime()).pid, bulkPid)
  assert.ok(
    !inventory.listeners.some((row) =>
      [Number(app.port), Number(upstream.port)].includes(row.port)
    )
  )
  assert.ok(
    await evaluate(
      "document.querySelector('[data-kill-port]').dataset.variant==='ghost'"
    )
  )

  const searchInput =
    "document.querySelector('input[aria-label=\"Search ports\"]')"
  async function searchPorts(value) {
    await evaluate(
      `(()=>{const input=${searchInput};input.focus();input.select()})()`
    )
    if (value) await command("Input.insertText", { text: value })
    else {
      await command("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
      })
      await command("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
      })
    }
  }
  const row = (number) =>
    `([...document.querySelectorAll('[data-development-port="${number}"]')].find(row=>row.getClientRects().length))`
  const headerHas = (value) =>
    evaluate(
      `document.querySelector('${selectedHeader}')?.innerText.includes(${literal(value)})`
    )
  const logHas = (value) =>
    evaluate(
      `document.querySelector('${logs}')?.innerText.includes(${literal(value)})`
    )
  await searchPorts(String(secondPort))
  await waitFor(
    () => evaluate(`Boolean(${row(secondPort)}) && !${row(port)}`),
    "numeric search"
  )
  await click(row(secondPort), "descendant port")
  await waitFor(
    () => logHas(`Captured port ${secondPort}`),
    "captured descendant log"
  )
  await searchPorts("nonexistent-port-owner-fixture")
  await waitFor(
    () =>
      evaluate(
        `document.querySelector('${sidebar}')?.innerText.includes('No ports match')`
      ),
    "port search empty"
  )
  assert.ok(await headerHas(`Port ${secondPort}`))
  await searchPorts("")
  await click(row(port), "managed root port")
  await waitFor(() => logHas(`Captured port ${port}`), "captured root log")
  assert.equal(await logHas(`Captured port ${secondPort}`), false)
  await evaluate("history.back()")
  await waitFor(
    () => logHas(`Captured port ${secondPort}`),
    "back navigation restores the prior execution"
  )
  await evaluate("history.forward()")
  await waitFor(
    () => logHas(`Captured port ${port}`),
    "forward navigation restores the selected execution"
  )
  // Deliver a real numeric inventory response after the user moves to a pinned listener.
  await evaluate(`(() => {
    const original = window.fetch
    window.fetch = async (input, init) => {
      const response = await original(input, init)
      if (input === "/api/ports/development/${secondPort}") {
        await new Promise(resolve => { window.releasePortFixture = resolve })
      }
      return response
    }
    window.restorePortFixture = () => { window.fetch = original }
    history.pushState(null, "", "/ports?port=${secondPort}")
  })()`)
  await waitFor(
    () => evaluate("Boolean(window.releasePortFixture)"),
    "held numeric inventory"
  )
  await evaluate(
    `history.pushState(null, "", "/ports?listener=${rootPort.id}")`
  )
  await waitFor(() => logHas(`Captured port ${port}`), "newer pinned execution")
  await evaluate("window.restorePortFixture(); window.releasePortFixture()")
  await waitFor(
    () => headerHas(`Port ${port}`),
    "newer listener after delayed response"
  )
  assert.equal(await evaluate("location.search"), `?listener=${rootPort.id}`)
  assert.equal(await logHas(`Captured port ${secondPort}`), false)
  assert.equal(
    await evaluate(`Boolean(${control("Open browser", selectedHeader)})`),
    false
  )
  assert.ok(
    await evaluate(`Boolean(${control("Copy address", selectedHeader)})`)
  )
  await click(control("Details", selectedHeader), "selected-port details")
  await waitFor(
    () =>
      evaluate(
        `document.querySelector('[role=dialog]')?.innerText.includes('TCP IPv4')`
      ),
    "verified endpoint details"
  )
  await click(control("Close", "[role=dialog]"), "close details")
  await click(control("Collapse panel", logs), "collapse selected logs")
  assert.ok(await headerHas("Listening"))
  await click(control("View logs", selectedHeader), "reopen selected logs")
  await waitFor(() => logHas(`Captured port ${port}`), "reopened pinned logs")
  const openedTerminal = await api("/api/terminals", {
    method: "POST",
    body: "{}",
  })
  assert.equal(openedTerminal.response.status, 201)
  const nativeTerminal = openedTerminal.body.data
  await click(
    control("Terminal", logs),
    "native terminal tab while viewing a port"
  )
  await waitFor(
    () =>
      evaluate("Boolean(document.querySelector('[data-terminal-workspace]'))"),
    "existing native terminal workspace"
  )
  await click(
    control("Service Logs", "[data-terminal-workspace]"),
    "switch back to pinned service output"
  )
  await waitFor(
    () => logHas(`Captured port ${port}`),
    "same captured logs after terminal"
  )
  const sessions = (await api("/api/terminals")).body.data.terminals
  assert.deepEqual(
    sessions.map((item) => item.id),
    [nativeTerminal.id]
  )
  assert.equal(
    (await api(`/api/terminals/${nativeTerminal.id}`, { method: "DELETE" }))
      .response.status,
    200
  )
  await click(
    control("View service", selectedHeader),
    "registered service link"
  )
  await waitFor(
    () =>
      evaluate(
        `location.pathname===${literal(`/projects/${projectId}/services/${serviceId}`)}`
      ),
    "registered service route"
  )
  await click(control("View logs"), "ordinary service Logs action")
  await click(
    control("Maximize workspace", logs),
    "ordinary workspace maximize"
  )
  await waitFor(
    () =>
      evaluate(`(()=>{
    const panel=document.querySelector('[data-bottom-workspace]')?.getBoundingClientRect()
    const workspace=document.querySelector('[data-app-workspace]')?.getBoundingClientRect()
    return panel?.height === workspace?.height && panel?.top === workspace?.top &&
      !document.querySelector('main')?.getClientRects().length
  })()`),
    "ordinary maximize still fills the complete route area"
  )
  await click(control("Collapse panel", logs), "close ordinary workspace")
  for (const path of [
    `/projects/${projectId}/services/${serviceId}`,
    "/projects",
    `/projects/${projectId}`,
    "/settings",
  ]) {
    await navigate(path)
    assert.equal(
      await evaluate("Boolean(document.querySelector('[data-kill-port]'))"),
      false,
      path
    )
  }
  await navigate(`/ports?listener=${rootPort.id}`)
  await waitFor(
    () => logHas(`Captured port ${port}`),
    "selection on full navigation"
  )
  const python = execFileSync(
    "python",
    ["-I", "-c", "import sys;print(sys.executable)"],
    { encoding: "utf8", windowsHide: true }
  ).trim()
  const recognizedPort = await freePort()
  const spawnRecognizedFixture = () =>
    start(
      python,
      [
        "-I",
        "-m",
        "http.server",
        String(recognizedPort),
        "--bind",
        "127.0.0.1",
      ],
      {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
      },
      "ignore",
      projectRoot
    )
  recognizedFixture = spawnRecognizedFixture()
  let recognizedId
  await waitFor(async () => {
    const rows =
      (await api("/api/ports/development")).body.data?.listeners ?? []
    const match = rows.find(
      (item) =>
        item.pid === recognizedFixture.pid && item.port === recognizedPort
    )
    if (!match) return false
    assert.equal(match.webUrl, `http://127.0.0.1:${recognizedPort}/`)
    assert.equal(match.ownership.kind, "EXTERNAL")
    recognizedId = match.id
    return true
  }, "Windows Python HTTP development listener")
  await command("Browser.grantPermissions", {
    origin: app.origin,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  })
  const screenshots = process.env.DEVSTATION_PORT_SCREENSHOTS
  if (screenshots) await mkdir(screenshots, { recursive: true })
  for (const theme of ["Light", "Dark", "System"]) {
    const trigger = control("Change theme", "body")
    await waitFor(() => evaluate(`Boolean(${trigger})`), "theme selector")
    await evaluate(
      `(()=>{const button=${trigger};button.focus();button.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true,button:0,pointerType:"mouse"}))})()`
    )
    const item = `([...document.querySelectorAll('[role=menuitemradio]')].find(item=>item.textContent.trim()===${literal(theme)}))`
    await click(item, `${theme} theme option`)
    await waitFor(
      () =>
        evaluate(
          `localStorage.getItem('theme')===${literal(theme.toLowerCase())}`
        ),
      theme
    )
    await waitFor(
      () => evaluate("!document.querySelector('[role=menuitemradio]')"),
      "theme menu closed"
    )
    for (const [width, height] of viewportMatrix) {
      await command("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      })
      for (const [id, selectionWidth, managed] of [
        [rootPort.id, port, true],
        [recognizedId, recognizedPort, false],
      ]) {
        if (width < 1024) {
          await click(
            control("Open ports navigation", "header"),
            "open temporary Ports drawer"
          )
          await waitFor(
            () =>
              evaluate(
                "Boolean(document.querySelector('[data-ports-navigation-drawer] input'))"
              ),
            "drawer search"
          )
        }
        await click(row(selectionWidth), "select responsive port")
        if (width < 1024)
          await waitFor(
            () =>
              evaluate(
                "!document.querySelector('[data-ports-navigation-drawer]')"
              ),
            "drawer closes on selection"
          )
        await waitFor(
          () => headerHas(`Port ${selectionWidth}`),
          "selected context"
        )
        if (managed)
          await waitFor(
            () => logHas(`Captured port ${port}`),
            "maximized captured output"
          )
        else await see("Logs unavailable")
        const bounds = await evaluate(`(()=>{
          const rect=(selector)=>document.querySelector(selector)?.getBoundingClientRect()
          const rail=rect('[data-primary-navigation-rail]') ?? rect('[data-application-body] > :first-child')
          const sidebar=rect('[data-inline-ports-sidebar]')
          const header=rect('${selectedHeader}'), panel=rect('[data-bottom-workspace]'), app=rect('[data-app-workspace]')
          return { rail:rail.width, sidebar:sidebar?.width ?? 0, header:header.height, panel:panel?.height ?? 0,
            workspace:app.height, contiguous:!panel || Math.abs(panel.top-header.bottom)<1,
            overflow:document.documentElement.scrollWidth-innerWidth }
        })()`)
        assert.equal(bounds.rail, 56)
        assert.equal(bounds.sidebar, width < 1024 ? 0 : 256)
        assert.ok(bounds.overflow <= 0)
        if (managed) {
          assert.equal(bounds.panel, bounds.workspace)
          assert.equal(bounds.contiguous, true)
          assert.ok(bounds.panel > 140)
        }
        measurements.push({ theme, width, height, managed, ...bounds })
        if (
          screenshots &&
          theme === "Dark" &&
          ((width === 1440 && managed) || (width === 375 && !managed))
        ) {
          const shot = await command("Page.captureScreenshot", {
            format: "png",
          })
          await writeFile(
            join(screenshots, `${mode}-ports-${width}.png`),
            Buffer.from(shot.data, "base64")
          )
        }
        assert.equal(
          await evaluate("new URL(location.href).searchParams.get('listener')"),
          id
        )
      }
    }
  }
  console.log(`ports_measurements=${JSON.stringify(measurements)}`)
  const verifiedUrl = `http://127.0.0.1:${recognizedPort}/`
  // Observe the actual browser API call without replacing the user's Windows clipboard.
  await evaluate(`Object.defineProperty(navigator.clipboard, "writeText", {
    configurable: true,
    value: async (value) => { window.devstationFixtureClipboard = value }
  })`)
  await click(control("Copy URL", selectedHeader), "copy known browser URL")
  await waitFor(
    () =>
      evaluate(
        `window.devstationFixtureClipboard === ${literal(verifiedUrl)} &&
      document.querySelector("${selectedHeader}").innerText.includes("Copied")`
      ),
    "Clipboard API receives the verified URL and shows feedback"
  )
  await evaluate(
    "delete navigator.clipboard.writeText; delete window.devstationFixtureClipboard"
  )
  assert.equal(
    await evaluate(`${control("Open browser", selectedHeader)}?.href`),
    verifiedUrl
  )
  assert.equal((await fetch(verifiedUrl)).status, 200)
  await click(control("Open browser", selectedHeader), "open browser")
  await waitFor(
    async () =>
      (await command("Target.getTargets")).targetInfos.some(
        (target) => target.url === verifiedUrl
      ),
    "Open browser creates a tab at the verified URL"
  )
  await command("Page.bringToFront")
  await click(
    control("Collapse ports sidebar", "[data-inline-ports-sidebar]"),
    "desktop collapse"
  )
  await waitFor(
    () => evaluate("!document.querySelector('[data-inline-ports-sidebar]')"),
    "collapsed sidebar"
  )
  await click(control("Open ports navigation", "header"), "desktop expand")
  await waitFor(
    () =>
      evaluate(
        "Boolean(document.querySelector('[data-inline-ports-sidebar]'))"
      ),
    "expanded sidebar"
  )
  await stop(recognizedFixture)
  await waitFor(
    () => headerHas("No longer listening"),
    "held context after listener disappears"
  )
  recognizedFixture = spawnRecognizedFixture()
  await waitFor(
    () => evaluate(`Boolean(${row(recognizedPort)})`),
    "replacement sidebar row"
  )
  assert.ok(await headerHas("No longer listening"))
  assert.equal(
    await evaluate("new URL(location.href).searchParams.get('listener')"),
    recognizedId
  )
  await click(row(recognizedPort), "explicit replacement selection")
  await waitFor(
    () => headerHas(`PID ${recognizedFixture.pid}`),
    "replacement identity"
  )
  await stop(recognizedFixture)
  await navigate("/ports")
  const protectedInspection = await api(`/api/ports/${app.port}`)
  assert.ok(
    protectedInspection.body.data.listeners.some(
      (row) =>
        row.ownership.kind === "PROTECTED" && !row.termination.confirmationId
    )
  )
  const protectedDaemon = await api(`/api/ports/${upstream.port}`)
  assert.ok(
    protectedDaemon.body.data.listeners.some(
      (row) =>
        row.process.pid === daemon.pid &&
        row.ownership.kind === "PROTECTED" &&
        !row.termination.confirmationId
    )
  )
  const portDialog = "[role=dialog]"
  const confirmDialog = "[role=alertdialog]"
  async function inspectInBrowser(port) {
    await click(control("Kill port", "header"), "Ports Kill port")
    await waitFor(
      () =>
        evaluate(
          `Boolean(document.querySelector('${portDialog} input[inputmode=numeric]'))`
        ),
      "port input"
    )
    await evaluate(
      `(()=>{const input=document.querySelector('${portDialog} input[inputmode=numeric]');input.focus();input.select()})()`
    )
    await command("Input.insertText", { text: String(port) })
    await click(control("Inspect port", portDialog), "Inspect port")
  }
  async function verifyPortResult() {
    try {
      await waitFor(
        () =>
          evaluate(
            `document.querySelector('${portDialog}')?.innerText.includes('Verified result')`
          ),
        "port termination result"
      )
    } catch (error) {
      console.error(
        "Port dialog status:",
        await evaluate(
          "document.querySelector('[role=dialog] [role=alert]')?.innerText ?? 'no error displayed'"
        )
      )
      throw error
    }
  }
  await inspectInBrowser(app.port)
  await waitFor(
    () =>
      evaluate(
        `document.querySelector('${portDialog}')?.innerText.includes('PROTECTED')`
      ),
    "protected frontend in dialog"
  )
  assert.ok(
    await evaluate(
      `Boolean(${control("Terminate process…", portDialog)}?.disabled)`
    )
  )
  for (let index = 0; index < 5; index++) {
    await command("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Tab",
      code: "Tab",
      windowsVirtualKeyCode: 9,
    })
    await command("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Tab",
      code: "Tab",
      windowsVirtualKeyCode: 9,
    })
    assert.ok(
      await evaluate(`Boolean(document.activeElement.closest('${portDialog}'))`)
    )
  }
  await click(control("Close", portDialog), "close protected inspection")
  await waitFor(
    () => evaluate("document.activeElement?.textContent.trim()==='Kill port'"),
    "navbar focus restoration"
  )
  await inspectInBrowser(await freePort())
  await waitFor(
    () =>
      evaluate(
        `document.querySelector('${portDialog}')?.innerText.includes('No current listeners')`
      ),
    "empty specific-port inspection"
  )
  await evaluate(
    `(()=>{const input=document.querySelector('${portDialog} input[inputmode=numeric]');input.focus();input.select()})()`
  )
  await command("Input.insertText", { text: "65536" })
  assert.ok(
    await evaluate(`Boolean(${control("Inspect port", portDialog)}?.disabled)`)
  )
  await click(control("Close", portDialog), "close invalid port")
  await inspectInBrowser(secondPort)
  await waitFor(
    () =>
      evaluate(
        `document.querySelector('${portDialog}')?.innerText.includes('PID ${secondPid}')`
      ),
    "managed descendant inspection"
  )
  await click(control("Stop service…", portDialog), "managed confirmation")
  await click(control("Cancel", confirmDialog), "cancel managed confirmation")
  await waitFor(
    () => evaluate(`!document.querySelector('${confirmDialog}')`),
    "confirmation closed"
  )
  assert.equal(processGone(secondPid), false)
  await click(
    control("Stop service…", portDialog),
    "reopen managed confirmation"
  )
  await click(control("Stop service", confirmDialog), "stop owned Job")
  await verifyPortResult()
  await assertReleased(secondPort, secondPid)
  assert.equal((await daemonRuntime(secondId)).status, "STOPPED")
  await click(control("Close", portDialog), "close managed dialog")
  const externalPort = await freePort()
  externalPortFixture = start(
    process.execPath,
    ["-e", listenSource, String(externalPort)],
    { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH }
  )
  assert.equal(await listenerPid(externalPort), externalPortFixture.pid)
  const udpSource =
    "const d=require('node:dgram'),p=Number(process.argv[1]);d.createSocket('udp4').bind(p,'127.0.0.1');d.createSocket('udp6').bind(0,'::1')"
  udpPortFixture = start(
    process.execPath,
    ["-e", udpSource, String(externalPort)],
    { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH }
  )
  await waitFor(
    async () =>
      (await api("/api/ports")).body.data?.listeners.filter(
        (row) =>
          row.protocol === "UDP" && row.process.pid === udpPortFixture.pid
      ).length === 2,
    "IPv4 and IPv6 UDP fixtures"
  )
  assert.ok(
    !(await api("/api/ports/development")).body.data.listeners.some(
      (row) => row.port === externalPort
    )
  )
  await navigate(`/ports?port=${externalPort}`)
  await see("Choose a listener to inspect")
  await inspectInBrowser(externalPort)
  await waitFor(
    () =>
      evaluate(
        `document.querySelector('${portDialog}')?.innerText.includes('Select an owning process')`
      ),
    "two owners on one port"
  )
  assert.ok(
    await evaluate(
      `document.querySelector('${portDialog}')?.innerText.includes('UDP IPv4')`
    )
  )
  assert.ok(
    await evaluate(
      `Boolean(${control("Terminate process…", portDialog)}?.disabled)`
    )
  )
  await click(
    `([...document.querySelectorAll('${portDialog} label')].find(item=>item.innerText.includes('PID ${externalPortFixture.pid}')))`,
    "select TCP fixture"
  )
  await click(
    control("Terminate process…", portDialog),
    "external confirmation"
  )
  await click(
    control("Terminate process", confirmDialog),
    "terminate external fixture"
  )
  await verifyPortResult()
  await assertReleased(externalPort, externalPortFixture.pid)
  assert.equal(processGone(udpPortFixture.pid), false)
  assert.ok(
    (await api(`/api/ports/${externalPort}`)).body.data.listeners.some(
      (row) => row.process.pid === udpPortFixture.pid && row.protocol === "UDP"
    )
  )
  await stop(udpPortFixture)
  await click(control("Close", portDialog), "close external dialog")
  await navigate(`/projects/${projectId}`)
  await see("1 running")
  assert.equal(
    (await api(`/api/projects/${projectId}/stop`, { method: "POST" })).response
      .status,
    200
  )
  await navigate(`/projects/${projectId}`)
  await see("0 running")
  await waitFor(
    () => processGone(beforeNextRestart.pid),
    "Stop All service PID to exit"
  )
  await assertReleased(port, bulkPid)
  await assertReleased(secondPort, secondPid)
  assert.equal((await daemonRuntime(otherService, otherProject)).pid, otherPid)
  assert.equal(processGone(otherPid), false)
  for (const width of [320, 768, 1440]) {
    await command("Emulation.setDeviceMetricsOverride", {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    })
    assert.equal(
      await evaluate("document.documentElement.scrollWidth<=innerWidth"),
      true,
      `horizontal overflow at ${width}px`
    )
  }
  assert.equal(browserErrors.length, 0)
  assert.equal(tokenSeen, false)
  assert.equal(
    (await api(`/api/projects/${projectId}/start`, { method: "POST" })).response
      .status,
    200
  )
  await navigate(`/projects/${projectId}`)
  await see("2 running")
  const crashRoot = (await daemonRuntime()).pid
  const crashListeners = await Promise.all(fixturePorts.map(listenerPid))
  await stop(daemon)
  daemon = undefined
  await see("Daemon unavailable")
  await waitFor(
    () => processGone(crashRoot) && processGone(otherPid),
    "all known root PIDs after forced daemon death"
  )
  await Promise.all(
    fixturePorts.map((port, index) =>
      assertReleased(port, crashListeners[index])
    )
  )
  await navigate("/ports")
  await waitFor(
    () =>
      evaluate(
        `document.querySelector('${sidebar}')?.innerText.includes("Daemon unavailable")`
      ),
    "daemon unavailable in sidebar"
  )
  daemon = start(process.execPath, ["dist/daemon/src/index.js"], {
    ...environment,
    NODE_ENV: "test",
  })
  await waitFor(
    async () =>
      (await api("/api/daemon/status")).body.data?.state === "connected",
    "reconnected compiled daemon"
  )
  await waitFor(
    () =>
      evaluate(
        `document.querySelector('${sidebar}')?.innerText.includes("No running development ports")`
      ),
    "automatic daemon recovery"
  )
  assert.equal(browserErrors.length, 0)
  assert.equal(tokenSeen, false)
  console.log(
    "runtime_ui_observes_start_stop_restart=true; three_service_partial_bulk=true; unrelated_project_preserved=true"
  )
  console.log(
    "refresh_browser_reopen_next_restart=true; active_edit_remove_locked=true; responsive=true; daemon_token_exposed=false"
  )
  console.log(
    "forced_daemon_death_cleaned_root_and_descendant_pids=true; fixture_listeners_released=true"
  )
  console.log(
    "ports_workspace=true; managed_descendant_and_external_confirmation=true; cancel_preserves_fixture=true; protected_frontend=true"
  )
  console.log(
    "ports_search_autorefresh=true; themes=true; focus_restored=true; ports_same_page_recovery=true"
  )
} finally {
  if (socket?.readyState === NodeWebSocket.OPEN)
    await command("Browser.close", {}, 3_000).catch(() => undefined)
  socket?.close()
  await stop(recognizedFixture)
  await stop(udpPortFixture)
  await stop(externalPortFixture)
  await stop(browser)
  await stop(next)
  await stop(daemon)
  for (const project of registrations.keys()) {
    database.prepare('DELETE FROM "Project" WHERE id = ?').run(project)
  }
  database.close()
  if (distDirectory)
    await rm(distDirectory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    })
  await rm(fixture, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  })
}
