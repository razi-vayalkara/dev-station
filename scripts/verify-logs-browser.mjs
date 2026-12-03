import "dotenv/config"

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import pg from "pg"
import { pressureProgram, verifyTcp } from "./verify-logs-tcp.mjs"

const databaseUrl = new URL(process.env.TEST_DATABASE_URL)
assert.equal(decodeURIComponent(databaseUrl.pathname), "/devstation_test")
const database = new pg.Client({ connectionString: databaseUrl.href, connectionTimeoutMillis: 5_000, query_timeout: 5_000 })
const browserPath = process.env.DEVSTATION_BROWSER ?? "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
const token = randomBytes(32).toString("base64url")
const nextMode = process.env.DEVSTATION_NEXT_MODE === "dev" ? "dev" : "start"
const tcpOnly = process.argv.includes("--tcp")
const fixture = await mkdtemp(join(tmpdir(), "devstation-logs-ui-"))
const projectRoot = join(fixture, "Log Project Unicode")
let daemon
let next
let browser
let socket
let app
let upstream
let projectId
let serviceId
let nextCommandId = 0
let tokenSeen = false
const pending = new Map()
const browserErrors = []
const hmrReloads = new Set()

async function waitFor(check, label, timeout = nextMode === "dev" ? 30_000 : 15_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try { if (await check()) return } catch { }
    await delay(75)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  await new Promise((resolve) => server.close(resolve))
  return port
}

function start(executable, arguments_, environment, stdio = "ignore") {
  const child = spawn(executable, arguments_, { env: environment, windowsHide: true, stdio })
  child.on("error", () => {})
  return child
}

function startNext(environment) {
  return start(process.execPath, ["--experimental-transform-types", "scripts/web-server.mjs", nextMode, "--hostname", "127.0.0.1", "--port", app.port], environment,
    nextMode === "dev" ? "inherit" : "ignore")
}

async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  child.kill()
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, "process shutdown", 8_000)
}

async function api(path, init = {}) {
  const mutation = init.method && init.method !== "GET"
  const response = await fetch(new URL(path, app), {
    ...init,
    headers: { Accept: "application/json", ...(mutation ? { "X-DevStation-CSRF": "1" } : {}), ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
    signal: AbortSignal.timeout(5_000),
  })
  return { response, body: await response.json() }
}

function command(method, params = {}, timeoutMs = 5_000) {
  const id = ++nextCommandId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`DevTools command timed out: ${method}`)) }, timeoutMs)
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
  const result = await command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
  assert.ok(!result.exceptionDetails, `Browser evaluation failed: ${expression}`)
  return result.result.value
}

const literal = JSON.stringify
const control = (label, scope = "body") => `([...document.querySelectorAll(${literal(`${scope} :is(button,a)`)})].find(el=>el.getClientRects().length&&(el.textContent.trim()===${literal(label)}||el.getAttribute('aria-label')===${literal(label)})))`
async function click(expression, label) {
  let point
  await waitFor(async () => {
    point = await evaluate(`(()=>{const el=${expression};if(!el||el.disabled)return;el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`)
    return point
  }, label)
  await command("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...point })
  await command("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...point })
}
const press = (label, scope) => click(control(label, scope), label)
async function see(text, scope = "body") {
  try { await waitFor(() => evaluate(`document.querySelector(${literal(scope)})?.innerText.includes(${literal(text)})`), text) }
  catch (error) {
    console.error("Rendered text:", await evaluate(`document.querySelector(${literal(scope)})?.innerText` ).catch(() => "unavailable"))
    console.error("Document:", await evaluate("({url:location.href,state:document.readyState,html:document.documentElement.outerHTML.slice(0,500)})").catch(() => "unavailable"))
    console.error("Browser errors:", browserErrors)
    if (hmrReloads.size) console.error("Development reload reasons:", [...hmrReloads])
    throw error
  }
}

async function openBrowser(profile) {
  const browserEnvironment = { ...process.env }
  delete browserEnvironment.DATABASE_URL
  delete browserEnvironment.TEST_DATABASE_URL
  delete browserEnvironment.DAEMON_AUTH_TOKEN
  browser = start(browserPath, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], browserEnvironment)
  let target
  await waitFor(async () => {
    const active = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")
    if (!active) return false
    target = await fetch(`http://127.0.0.1:${active.split(/\r?\n/)[0]}/json/list`).then((response) => response.json()).then((items) => items.find((item) => item.type === "page"))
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
    if (nextMode === "dev" && message.method === "Network.webSocketFrameReceived" && message.params.response.opcode === 1) {
      try {
        const frame = JSON.parse(message.params.response.payloadData)
        if (frame.type === "reloadPage") hmrReloads.add(frame.data === "HMR hash mismatch" ? frame.data : "reload requested")
      } catch { /* Ignore non-JSON frames. */ }
    }
  }
  for (const domain of ["Page", "Runtime", "Network"]) await command(`${domain}.enable`)
  await command("Browser.grantPermissions", { origin: app.origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] }).catch(() => undefined)
}

async function navigate(path) {
  await command("Page.navigate", { url: new URL(path, app).href }, nextMode === "dev" ? 30_000 : 5_000)
  await waitFor(() => evaluate(`location.pathname===${literal(path)}&&!!document.querySelector('main')`), path)
}

try {
  await database.connect()
  assert.equal((await database.query('SELECT COUNT(*)::int AS count FROM "Project"')).rows[0].count, 0, "Empty devstation_test database required")
  await mkdir(projectRoot)
  app = new URL(`http://127.0.0.1:${await freePort()}`)
  upstream = new URL(`http://127.0.0.1:${await freePort()}`)
  const environment = { ...process.env, DATABASE_URL: databaseUrl.href, DAEMON_HOST: "127.0.0.1", DAEMON_PORT: upstream.port, DAEMON_URL: upstream.origin, DAEMON_AUTH_TOKEN: token, DEVSTATION_WEB_PORT: app.port }
  daemon = start(process.execPath, ["dist/daemon/src/index.js"], { ...environment, NODE_ENV: "test" })
  next = startNext(environment)
  await waitFor(async () => (await api("/api/daemon/status")).body.data?.state === "connected", "compiled runtimes", 20_000)

  const project = await api("/api/projects", { method: "POST", body: JSON.stringify({ name: "Log Fixture", rootPath: projectRoot }) })
  assert.equal(project.response.status, 201)
  projectId = project.body.data.id
  const program = "let n=0;console.log('PID='+process.pid+' stdout Unicode 🧪');console.error('stderr <script>alert(1)</script>');console.log('\\u001b[31mred\\u001b[0m');setInterval(()=>console.log('tick '+(++n)),30)"
  const trigger = join(projectRoot, "start-output")
  const args = tcpOnly ? ["-e", pressureProgram(), trigger] : ["-e", program]
  const service = await api(`/api/projects/${projectId}/services`, { method: "POST", body: JSON.stringify({ name: "Log service", category: "CUSTOM", workingDirectory: projectRoot, executable: process.execPath, arguments: args, configuredPort: null, portStrategy: "MONITOR_ONLY", portEnvironmentVariable: null, portArguments: [] }) })
  assert.equal(service.response.status, 201)
  serviceId = service.body.data.id

  if (tcpOnly) {
    await verifyTcp({ app, upstream, token, base: `/api/projects/${projectId}/services/${serviceId}`, trigger, api, waitFor })
  } else {

  await openBrowser(join(fixture, "edge-profile"))
  await navigate(`/projects/${projectId}`)
  await see("View Logs", "main")
  await evaluate(`(() => {
    const original = window.fetch.bind(window)
    window.restoreFixtureFetch = () => { window.fetch = original }
    window.fixtureEstablishment = { attempts: 0, cancelled: 0 }
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (!url.pathname.endsWith('/logs/stream')) return original(input, init)
      window.fixtureEstablishment.attempts++
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          window.fixtureEstablishment.cancelled++
          reject(init.signal.reason)
        }, {once: true})
      })
    }
  })()`)
  await press("View Logs", "main")
  await waitFor(() => evaluate("window.fixtureEstablishment.attempts === 1"), "pending viewer establishment")
  await press("Close", "[role=dialog]")
  await waitFor(() => evaluate("window.fixtureEstablishment.cancelled === 1"), "aborted viewer establishment")
  assert.equal(await evaluate("window.fixtureEstablishment.attempts"), 1)
  await evaluate("window.restoreFixtureFetch()")
  // Control only this test page's stream reads. Requests still use the real gateway.
  await evaluate(`(() => {
    const fetchOriginal = window.fetch.bind(window)
    const requests = window.logReplayRequests = []
    const firstConnection = new Promise(resolve => { window.releaseLogStream = resolve })
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (!url.pathname.endsWith('/logs/stream')) return fetchOriginal(input, init)
      const attempt = requests.push(url.searchParams.get('cursor'))
      if (attempt === 1) await firstConnection
      if (attempt === 3) return new Response(JSON.stringify({
        ok: false, error: {code: 'LOG_ESTABLISHMENT_TIMEOUT', message: 'Fixture establishment timed out.'}
      }), {status: 504, headers: {'Content-Type': 'application/json'}})
      const response = await fetchOriginal(input, init)
      if (!response.ok || attempt > 2) return response
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      const encoder = new TextEncoder()
      let pending = ''
      let records = 0
      return new Response(new ReadableStream({
        async pull(controller) {
          while (!pending.includes('\\n\\n')) {
            const next = await reader.read()
            if (next.done) { controller.close(); return }
            pending += decoder.decode(next.value, {stream: true})
          }
          const end = pending.indexOf('\\n\\n') + 2
          const frame = pending.slice(0, end)
          pending = pending.slice(end)
          controller.enqueue(encoder.encode(frame))
          if (frame.includes('event: record')) records++
          if (attempt === 1 ? frame.includes('event: metadata') : records === 2) {
            controller.close()
            await reader.cancel()
          }
        },
        cancel() { return reader.cancel() }
      }), { status: response.status, headers: response.headers })
    }
  })()`)
  await press("View Logs", "main")
  await see("Start the service to capture its first execution output.", "[role=dialog]")
  await waitFor(() => evaluate("window.logReplayRequests.length === 1"), "held stream after empty snapshot")
  const started = await api(`/api/projects/${projectId}/services/${serviceId}/start`, { method: "POST" })
  assert.equal(started.response.status, 200)
  const firstPid = started.body.data.pid
  const logsPath = `/api/projects/${projectId}/services/${serviceId}/logs`
  await waitFor(async () => {
    const {body} = await api(logsPath)
    return body.data.execution?.records.some(record => record.text.startsWith("tick 5"))
  }, "numbered startup output retained before subscribing")
  await evaluate("window.releaseLogStream()")
  await see(`PID=${firstPid} stdout Unicode 🧪`, "[role=dialog]")
  await see("stderr <script>alert(1)</script>", "[role=dialog]")
  await see("red", "[role=dialog]")
  await see("tick 5", "[role=dialog]")
  const reconnectCursors = await evaluate("window.logReplayRequests.slice(0, 4)")
  assert.equal(reconnectCursors[1].split(".").at(-1), "0", "metadata must not acknowledge replay")
  assert.equal(reconnectCursors[2].split(".").at(-1), "2", "partial replay must acknowledge exactly two records")
  assert.equal(reconnectCursors[3], reconnectCursors[2], "a failed establishment must preserve the accepted cursor")
  const startupTicks = await evaluate(`Array.from(document.querySelector('[aria-label="Service log output"]').innerText.matchAll(/\\btick ([1-5])\\b/g), match => Number(match[1]))`)
  assert.deepEqual(startupTicks, [1, 2, 3, 4, 5])
  assert.equal(await evaluate("document.querySelector('[role=dialog]')?.innerHTML.includes('<script>alert(1)</script>')"), false)
  assert.equal(await evaluate("document.querySelector('[role=dialog]')?.innerText.includes('\\u001b[31m')"), false)
  for (let index = 0; index < 8; index++) {
    await command("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 })
    await command("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 })
    assert.equal(await evaluate("Boolean(document.activeElement.closest('[role=dialog]'))"), true)
  }

  await evaluate(`(()=>{const select=document.querySelector('[role=dialog] select');select.value='stderr';select.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await see("stderr <script>", "[role=dialog]")
  assert.equal(await evaluate("document.querySelector('[role=dialog]')?.innerText.includes('stdout Unicode')"), false)
  await evaluate(`(()=>{const select=document.querySelector('[role=dialog] select');select.value='all';select.dispatchEvent(new Event('change',{bubbles:true}));const input=document.querySelector('[role=dialog] input[aria-label=\"Search log output\"]');input.focus();input.select()})()`)
  await command("Input.insertText", { text: "NO MATCH" })
  await see("No visible output matches", "[role=dialog]")
  await evaluate(`(()=>{const input=document.querySelector('[role=dialog] input[aria-label=\"Search log output\"]');input.focus();input.select()})()`)
  await command("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 })
  await command("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 })

  await press("Pause", "[role=dialog]")
  const beforePause = (await api(`/api/projects/${projectId}/services/${serviceId}/logs`)).body.data.execution.latestSequence
  await delay(500)
  const afterPause = (await api(`/api/projects/${projectId}/services/${serviceId}/logs`)).body.data.execution.latestSequence
  assert.ok(afterPause > beforePause, "daemon capture must continue while the viewer is paused")
  await press("Resume", "[role=dialog]")
  await evaluate(`(()=>{const output=document.querySelector('[aria-label="Service log output"]');output.scrollTop=0;output.dispatchEvent(new Event('scroll',{bubbles:true}))})()`)
  await see("Jump to Latest", "[role=dialog]")
  await press("Jump to Latest", "[role=dialog]")
  await press("Copy visible", "[role=dialog]")
  await see("Copied", "[role=dialog]")
  assert.match(await evaluate("navigator.clipboard.readText()"), /stdout Unicode|tick/)
  await press("Wrap", "[role=dialog]")
  assert.equal(await evaluate(`${control("Wrap", "[role=dialog]")}.getAttribute('aria-pressed')`), "true")
  await press("Clear View", "[role=dialog]")
  await see("No visible output matches", "[role=dialog]")
  await see("tick", "[role=dialog]")

  await command("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
  await command("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
  await delay(350)
  await press("View Logs", "main")
  await see(`PID=${firstPid} stdout Unicode 🧪`, "[role=dialog]")
  await command("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })
  await command("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 })

  for (const theme of ["Light", "Dark", "System"]) {
    await click(control("Change theme", "header"), "theme selector")
    const item = `([...document.querySelectorAll('[role=menuitemradio]')].find(node=>node.textContent.trim()===${literal(theme)}))`
    await waitFor(() => evaluate(`Boolean(${item})`), `${theme} theme option`)
    await evaluate(`${item}.click()`)
    await waitFor(() => evaluate(`localStorage.getItem('theme')===${literal(theme.toLowerCase())}`), theme)
    await waitFor(() => evaluate("!document.querySelector('[role=menuitemradio]')"), "theme menu closed")
  }

  const restarted = await api(`/api/projects/${projectId}/services/${serviceId}/restart`, { method: "POST" })
  assert.equal(restarted.response.status, 200)
  assert.notEqual(restarted.body.data.executionId, started.body.data.executionId)
  const secondPid = restarted.body.data.pid
  await press("View Logs", "main")
  await see(`PID=${secondPid} stdout Unicode 🧪`, "[role=dialog]")
  assert.equal(await evaluate(`document.querySelector('[role=dialog]')?.innerText.includes(${literal(`PID=${firstPid} stdout`)})`), false)

  for (const width of [320, 768, 1440]) {
    await command("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false })
    assert.equal(await evaluate("document.documentElement.scrollWidth<=innerWidth"), true, `horizontal overflow at ${width}px`)
  }

  await stop(next); next = undefined
  next = startNext(environment)
  await waitFor(async () => (await api("/api/daemon/status")).body.data?.state === "connected", "restarted Next", 20_000)
  await navigate(`/projects/${projectId}`)
  await press("View Logs", "main")
  await see(`PID=${secondPid} stdout Unicode 🧪`, "[role=dialog]")

  const stopped = await api(`/api/projects/${projectId}/services/${serviceId}/stop`, { method: "POST" })
  assert.equal(stopped.response.status, 200)
  await see("Execution stopped by request.", "[role=dialog]")
  await command("Page.reload")
  await see("View Logs", "main")
  await press("View Logs", "main")
  await see("Execution stopped by request.", "[role=dialog]")
  await press("Close", "[role=dialog]")
  const configured = await api(`/api/projects/${projectId}/services/${serviceId}`, {
    method: "PATCH",
    body: JSON.stringify({ arguments: ["-e", "for(let i=1;i<=5100;i++)console.log('pressure '+i);setInterval(()=>{},1000)"] }),
  })
  assert.equal(configured.response.status, 200)
  assert.equal((await api(`/api/projects/${projectId}/services/${serviceId}/start`, { method: "POST" })).response.status, 200)
  await waitFor(async () => {
    const { body } = await api(logsPath)
    return body.data.execution?.truncated && body.data.execution.latestSequence >= 5101
  }, "full pressure burst retained within the record limit")
  await press("View Logs", "main")
  await see("Older output was evicted by the daemon retention limit.", "[role=dialog]")
  await see("pressure 5100", "[role=dialog]")
  assert.equal((await api(`/api/projects/${projectId}/services/${serviceId}/stop`, { method: "POST" })).response.status, 200)
  await stop(daemon)
  await see("Reconnecting", "[role=dialog]")
  daemon = start(process.execPath, ["dist/daemon/src/index.js"], { ...environment, NODE_ENV: "test" })
  await see("The daemon restarted. Earlier in-memory log history is unavailable.", "[role=dialog]")
  assert.equal(browserErrors.length, 0)
  assert.equal(tokenSeen, false)
  console.log(`next_mode=${nextMode}; streaming=true; actual_stdout_stderr=true; retained_replay=true; execution_isolation=true`)
  console.log("search_filter_pause_copy_clear_wrap=true; responsive=true; unsafe_output_text_only=true; daemon_token_exposed=false")
  console.log("empty_snapshot_race=true; metadata_interruption=true; partial_replay=true; startup_ticks_exactly_once=true")
  console.log("refresh=true; retained_gap_visible=true; daemon_replacement_visible=true")
  }
} finally {
  socket?.close()
  await stop(browser)
  if (serviceId && app) await api(`/api/projects/${projectId}/services/${serviceId}/stop`, { method: "POST" }).catch(() => undefined)
  await stop(next)
  await stop(daemon)
  if (projectId) await database.query('DELETE FROM "Project" WHERE id = $1', [projectId]).catch(() => undefined)
  await database.end().catch(() => undefined)
  await rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
