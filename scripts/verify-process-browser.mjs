import "dotenv/config"

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import pg from "pg"

const databaseUrl = new URL(process.env.TEST_DATABASE_URL)
assert.equal(decodeURIComponent(databaseUrl.pathname), "/devstation_test")
const database = new pg.Client({ connectionString: databaseUrl.href, connectionTimeoutMillis: 5_000, query_timeout: 5_000 })
const browserPath = process.env.DEVSTATION_BROWSER ?? "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
const token = randomBytes(32).toString("base64url")
const fixture = await mkdtemp(join(tmpdir(), "devstation-process-ui-"))
const projectRoot = join(fixture, "Runtime Project 日本語")
let socket
let nextId = 0
const pending = new Map()
const browserErrors = []
let tokenSeen = false
let daemon
let next
let browser
let projectId
let serviceId
const registrations = new Map()
const fixturePorts = []

async function waitFor(check, label, timeout = 15_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    try { if (await check()) return } catch { }
    await delay(75)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
  const address = server.address()
  const value = typeof address === "object" && address ? address.port : 0
  await new Promise((resolve) => server.close(resolve))
  return value
}

function start(executable, arguments_, environment, stdio = "ignore") {
  const child = spawn(executable, arguments_, { env: environment, windowsHide: true, stdio })
  child.on("error", () => {})
  return child
}

async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  child.kill()
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, "fixture shutdown", 8_000)
}

let app
let upstream
let environment
async function api(path, init = {}) {
  const mutation = init.method && init.method !== "GET"
  const response = await fetch(new URL(path, app), {
    ...init,
    headers: { Accept: "application/json", ...(mutation ? { "X-DevStation-CSRF": "1" } : {}), ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
    signal: AbortSignal.timeout(5_000),
  })
  return { response, body: await response.json() }
}

async function daemonRuntime(id = serviceId, project = projectId) {
  const response = await fetch(new URL(`/projects/${project}/services/${id}/runtime`, upstream), {
    headers: { Authorization: `Bearer ${token}`, Host: upstream.host }, signal: AbortSignal.timeout(5_000),
  })
  return (await response.json()).data
}

async function createProject(path) {
  const project = await api("/api/projects", { method: "POST", body: JSON.stringify({ name: `Runtime ${randomUUID()}`, rootPath: path }) })
  assert.equal(project.response.status, 201)
  registrations.set(project.body.data.id, new Set())
  return project.body.data.id
}

async function createService(project, path, configuration) {
  const service = await api(`/api/projects/${project}/services`, {
    method: "POST",
    body: JSON.stringify({
      category: "FRONTEND", workingDirectory: path, executable: process.execPath,
      arguments: ["-e", "setInterval(()=>{},1000)"], configuredPort: null,
      portStrategy: "MONITOR_ONLY", portEnvironmentVariable: null, portArguments: [],
      ...configuration,
    }),
  })
  assert.equal(service.response.status, 201)
  registrations.get(project).add(service.body.data.id)
  return service.body.data.id
}

const listenSource = "require('node:http').createServer((_,res)=>res.end(String(process.pid))).listen(Number(process.argv[1]),'127.0.0.1')"
function descendantArguments(port, rootRemains) {
  const root = "require('child_process').spawn(process.execPath,['-e',process.argv[1],process.argv[2]],{detached:true,windowsHide:true,stdio:'ignore'}).unref()"
  return ["-e", rootRemains ? root + ";setInterval(()=>{},1000)" : root, listenSource, String(port)]
}

async function listenerPid(port) {
  let pid
  await waitFor(async () => {
    pid = Number(await (await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(250) })).text())
    return pid > 0
  }, `fixture listener ${port}`)
  return pid
}

async function assertReleased(port, pid) {
  await waitFor(() => processGone(pid), `fixture PID ${pid} to exit`)
  await assert.rejects(fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(500) }))
}

function command(method, params = {}) {
  const id = ++nextId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`DevTools command timed out: ${method}`)) }, 5_000)
    pending.set(id, (message) => { clearTimeout(timer); pending.delete(id); if (message.error) reject(new Error(`DevTools command failed: ${method}`)); else resolve(message.result) })
    socket.send(JSON.stringify({ id, method, params }))
  })
}

async function evaluate(expression) {
  const result = await command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
  assert.ok(!result.exceptionDetails, "Browser evaluation failed")
  return result.result.value
}

const literal = JSON.stringify
const control = (label, scope = "main") => `([...document.querySelectorAll(${literal(`${scope} :is(button,a)`)})].find(el=>el.getClientRects().length&&(el.textContent.trim()===${literal(label)}||el.getAttribute('aria-label')===${literal(label)})))`
async function click(expression, label) {
  let point
  await waitFor(async () => {
    point = await evaluate(`(()=>{const el=${expression};if(!el||el.disabled)return;el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`)
    return point
  }, label)
  await command("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...point })
  await command("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...point })
}
const press = (label) => click(control(label), label)
function processGone(pid) {
  try { process.kill(pid, 0); return false }
  catch (error) { if (error.code === "ESRCH") return true; throw error }
}
async function see(text) {
  try { await waitFor(() => evaluate(`document.querySelector('main')?.innerText.includes(${literal(text)})`), text) }
  catch (error) {
    console.error("Rendered main:", await evaluate("document.querySelector('main')?.innerText"))
    if (projectId && serviceId) console.error("Daemon runtime:", await daemonRuntime().catch(() => undefined))
    throw error
  }
}
async function navigate(path) {
  await command("Page.navigate", { url: new URL(path, app).href })
  await waitFor(() => evaluate(`location.pathname===${literal(path)}&&!!document.querySelector('main')`).catch(() => false), path)
}

async function openBrowser(profile) {
  const browserEnvironment = { ...process.env }; delete browserEnvironment.DATABASE_URL; delete browserEnvironment.TEST_DATABASE_URL; delete browserEnvironment.DAEMON_AUTH_TOKEN
  browser = start(browserPath, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], browserEnvironment)
  let target
  await waitFor(async () => {
    const active = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")
    if (!active) return false
    target = await fetch(`http://127.0.0.1:${active.split(/\r?\n/)[0]}/json/list`).then((response) => response.json()).then((list) => list.find((item) => item.type === "page"))
    return target
  }, "Edge DevTools")
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await waitFor(() => socket.readyState === WebSocket.OPEN, "DevTools connection")
  socket.onmessage = ({ data }) => {
    if (data.includes(token)) tokenSeen = true
    const message = JSON.parse(data)
    if (message.id) pending.get(message.id)?.(message)
    if (message.method === "Runtime.exceptionThrown") browserErrors.push("uncaught exception")
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") browserErrors.push("console error")
  }
  for (const domain of ["Page", "Runtime", "Network"]) await command(`${domain}.enable`)
}

try {
  await database.connect()
  assert.equal((await database.query('SELECT COUNT(*)::int AS count FROM "Project"')).rows[0].count, 0, "Empty devstation_test database required")
  await mkdir(projectRoot)
  await writeFile(join(projectRoot, "preserved.txt"), "unchanged")
  app = new URL(`http://127.0.0.1:${await freePort()}`)
  upstream = new URL(`http://127.0.0.1:${await freePort()}`)
  environment = { ...process.env, DATABASE_URL: databaseUrl.href, DAEMON_HOST: "127.0.0.1", DAEMON_PORT: upstream.port, DAEMON_URL: upstream.origin, DAEMON_AUTH_TOKEN: token }
  daemon = start(process.execPath, ["dist/daemon/src/index.js"], { ...environment, NODE_ENV: "test" })
  next = start(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", app.port], { ...environment, NODE_ENV: "production" })
  await waitFor(async () => (await api("/api/daemon/status")).body.data?.state === "connected", "compiled runtimes", 20_000)
  projectId = await createProject(projectRoot)
  const port = await freePort()
  fixturePorts.push(port)
  serviceId = await createService(projectId, projectRoot, {
    name: "Fixture app", arguments: descendantArguments(port, true), configuredPort: port,
  })
  await openBrowser(join(fixture, "edge-profile"))
  await navigate(`/projects/${projectId}`)
  await see("Stopped")
  await waitFor(() => evaluate(`Boolean(${control("Start")} && !${control("Start")}.disabled)`), "enabled Start")
  await evaluate(`${control("Start")}.focus()`)
  await command("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" })
  await command("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 })
  await see("Running")
  const first = await daemonRuntime(); assert.ok(first.pid); assert.equal(first.status, "RUNNING")
  const firstListener = await listenerPid(port)
  await see(`PID ${first.pid}`)
  await see("Uptime")
  assert.equal(await evaluate(`document.querySelector(${literal(`button[aria-label="Edit Fixture app"]`)})?.disabled`), true)
  assert.equal(await evaluate(`document.querySelector(${literal(`button[aria-label="Remove Fixture app"]`)})?.disabled`), true)
  assert.equal(await evaluate(`document.querySelector(${literal(`input[aria-label="Port for Fixture app"]`)})?.disabled`), true)
  await command("Page.reload")
  await see("Running")
  assert.equal((await daemonRuntime()).executionId, first.executionId, "browser refresh must not restart the process")
  await press("Restart")
  await waitFor(async () => {
    const current = await daemonRuntime()
    return current.executionId !== first.executionId && current.status === "RUNNING" && current.pid > 0
  }, "new running execution generation")
  await see("Running")
  const restarted = await daemonRuntime()
  await waitFor(() => processGone(first.pid), "previous service PID to exit")
  await waitFor(() => processGone(firstListener), "previous descendant PID to exit")
  const restartedListener = await listenerPid(port)
  await press("Stop")
  await see("Stopped")
  assert.equal((await daemonRuntime()).pid, null)
  await waitFor(() => processGone(restarted.pid), "stopped service PID to exit")
  await assertReleased(port, restartedListener)
  const secondPort = await freePort()
  assert.notEqual(secondPort, port)
  fixturePorts.push(secondPort)
  const secondId = await createService(projectId, projectRoot, {
    name: "Root exit fixture", arguments: descendantArguments(secondPort, false), configuredPort: secondPort,
  })
  await createService(projectId, projectRoot, { name: "Failed fixture", executable: "devstation-fixture-executable-does-not-exist.exe" })
  const otherRoot = join(fixture, "Other project")
  await mkdir(otherRoot)
  const otherProject = await createProject(otherRoot)
  const otherService = await createService(otherProject, otherRoot, { name: "Independent fixture" })
  assert.equal((await api(`/api/projects/${otherProject}/services/${otherService}/start`, { method: "POST" })).response.status, 200)
  const otherPid = (await daemonRuntime(otherService, otherProject)).pid
  await navigate(`/projects/${projectId}`)
  await see("3 configured")
  await press("Start All")
  await see("2 running")
  await see("Failed fixture —")
  await see("The root process exited with code 0")
  const secondJob = await daemonRuntime(secondId)
  assert.equal(secondJob.pid, null)
  assert.equal(secondJob.status, "RUNNING")
  const bulkPid = await listenerPid(port)
  const secondPid = await listenerPid(secondPort)
  const beforeNextRestart = await daemonRuntime()
  await command("Browser.close").catch(() => undefined)
  await waitFor(() => browser.exitCode !== null || browser.signalCode !== null, "browser close")
  socket.close()
  assert.equal((await daemonRuntime()).executionId, beforeNextRestart.executionId)
  await openBrowser(join(fixture, "reopened-profile"))
  await stop(next); next = undefined
  assert.equal((await daemonRuntime()).executionId, beforeNextRestart.executionId, "Next shutdown must not stop daemon-owned services")
  next = start(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", app.port], { ...environment, NODE_ENV: "production" })
  await waitFor(async () => (await api("/api/daemon/status")).body.data?.state === "connected", "restarted Next frontend", 20_000)
  await navigate(`/projects/${projectId}`); await see("2 running")
  await press("Stop All"); await see("0 running")
  await waitFor(() => processGone(beforeNextRestart.pid), "Stop All service PID to exit")
  await assertReleased(port, bulkPid)
  await assertReleased(secondPort, secondPid)
  assert.equal((await daemonRuntime(otherService, otherProject)).pid, otherPid)
  assert.equal(processGone(otherPid), false)
  for (const width of [320, 768, 1440]) {
    await command("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false })
    assert.equal(await evaluate("document.documentElement.scrollWidth<=innerWidth"), true, `horizontal overflow at ${width}px`)
  }
  assert.equal(browserErrors.length, 0)
  assert.equal(tokenSeen, false)
  await press("Start All"); await see("2 running")
  const crashRoot = (await daemonRuntime()).pid
  const crashListeners = await Promise.all(fixturePorts.map(listenerPid))
  await stop(daemon); daemon = undefined
  await see("Daemon unavailable")
  await waitFor(() => processGone(crashRoot) && processGone(otherPid), "all known root PIDs after forced daemon death")
  await Promise.all(fixturePorts.map((port, index) => assertReleased(port, crashListeners[index])))
  console.log("runtime_ui_start_stop_restart=true; three_service_partial_bulk=true; unrelated_project_preserved=true")
  console.log("refresh_browser_reopen_next_restart=true; active_edit_remove_port_locked=true; responsive=true; daemon_token_exposed=false")
  console.log("forced_daemon_death_cleaned_root_and_descendant_pids=true; fixture_listeners_released=true")
} finally {
  socket?.close()
  await stop(browser); await stop(next); await stop(daemon)
  for (const project of registrations.keys()) {
    await database.query('DELETE FROM "Project" WHERE id = $1', [project])
  }
  await database.end().catch(() => undefined)
  await rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
