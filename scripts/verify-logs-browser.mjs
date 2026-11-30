import "dotenv/config"

import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import pg from "pg"
import { WebSocket as NodeWebSocket } from "ws"
import { pressureProgram, verifyTcp } from "./verify-logs-tcp.mjs"

const databaseUrl = new URL(process.env.TEST_DATABASE_URL)
assert.equal(decodeURIComponent(databaseUrl.pathname), "/devstation_test")
const database = new pg.Client({ connectionString: databaseUrl.href, connectionTimeoutMillis: 5_000, query_timeout: 5_000 })
const browserPath = process.env.DEVSTATION_BROWSER ?? "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
const token = randomBytes(32).toString("base64url")
const nextMode = process.env.DEVSTATION_NEXT_MODE === "dev" ? "dev" : "start"
const tcpOnly = process.argv.includes("--tcp")
const terminalsOnly = process.argv.includes("--terminals")
const terminalFinal = process.argv.includes("--terminal-final")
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
let hmrConnected = false
let originalClipboard
let clipboardChanged = false
let dialogChoice = true
const hmrSockets = new Set()

async function waitFor(check, label, timeout = nextMode === "dev" ? 30_000 : 15_000, interval = 75) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try { if (await check()) return } catch { }
    await delay(interval)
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
    headers: { Accept: "application/json", ...(mutation ? { "X-DevStation-CSRF": "1", Origin: app.origin } : {}), ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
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
  browser = spawn(browserPath, [...(terminalFinal ? [] : ["--headless=new"]), "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { env: browserEnvironment, windowsHide: !terminalFinal, stdio: "ignore" })
  browser.on("error", () => {})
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
    if (message.method === "Page.javascriptDialogOpening") void command("Page.handleJavaScriptDialog", { accept: dialogChoice }).catch(() => {})
    if (message.method === "Network.webSocketCreated" && new URL(message.params.url).pathname === "/_next/hmr") hmrSockets.add(message.params.requestId)
    if (message.method === "Network.webSocketHandshakeResponseReceived" && message.params.response.status === 101 && hmrSockets.has(message.params.requestId)) hmrConnected = true
    if (nextMode === "dev" && message.method === "Network.webSocketFrameReceived" && message.params.response.opcode === 1) {
      try {
        const frame = JSON.parse(message.params.response.payloadData)
        if (frame.type === "reloadPage") hmrReloads.add(frame.data === "HMR hash mismatch" ? frame.data : "reload requested")
      } catch { /* Ignore non-JSON frames. */ }
    }
  }
  for (const domain of ["Page", "Runtime", "Network"]) await command(`${domain}.enable`)
  if (terminalFinal) await command("Page.bringToFront")
  await command("Browser.grantPermissions", { origin: app.origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] }).catch(() => undefined)
}

async function navigate(path) {
  await command("Page.navigate", { url: new URL(path, app).href }, nextMode === "dev" ? 30_000 : 5_000)
  await waitFor(() => evaluate(`location.pathname===${literal(path)}&&!!document.querySelector('main')`), path)
}

// All clipboard bytes stay in this short-lived process and are never logged.
function clipboard(commandText) {
  const encoded = Buffer.from("[Console]::OutputEncoding=[Text.Encoding]::UTF8;" + commandText, "utf16le").toString("base64")
  try {
    return execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-EncodedCommand", encoded],
      { encoding: "utf8", timeout: 5_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).replace(/\r?\n$/, "")
  } catch {
    throw new Error("Windows clipboard fixture access failed.")
  }
}
function getClipboard() { return clipboard("Get-Clipboard -Raw") }

try {
  await database.connect()
  assert.equal((await database.query('SELECT COUNT(*)::int AS count FROM "Project"')).rows[0].count, 0, "Empty devstation_test database required")
  await mkdir(projectRoot)
  app = new URL(`http://127.0.0.1:${await freePort()}`)
  upstream = new URL(`http://127.0.0.1:${await freePort()}`)
  const environment = { ...process.env, DATABASE_URL: databaseUrl.href, DAEMON_HOST: "127.0.0.1", DAEMON_PORT: upstream.port, DAEMON_URL: upstream.origin, DAEMON_AUTH_TOKEN: token, DEVSTATION_WEB_PORT: app.port }
  const terminalHome = join(fixture, "terminal-profile")
  if (terminalsOnly) await mkdir(join(terminalHome, "AppData", "Roaming"), { recursive: true })
  daemon = start(process.execPath, ["dist/daemon/src/index.js"], {
    ...environment, NODE_ENV: "test",
    ...(terminalsOnly ? { USERPROFILE: terminalHome, APPDATA: join(terminalHome, "AppData", "Roaming"), PSREADLINE_HISTORY_SAVE: "0" } : {}),
  })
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

  if (terminalFinal) {
    originalClipboard = getClipboard()
    clipboardChanged = true
    const typeCommand = async (text) => {
      await evaluate("document.querySelector('.xterm-helper-textarea').focus()")
      await command("Input.insertText", { text })
      await command("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 })
      await command("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 })
    }
    await openBrowser(join(fixture, "edge-profile"))
    await navigate("/terminal")
    await see("No terminal sessions", "main")
    await evaluate(`${control("New Terminal", "main")}.click()`)
    await waitFor(async () => (await api("/api/terminals")).body.data.terminals[0]?.status === "DETACHED" || (await api("/api/terminals")).body.data.terminals[0]?.status === "RUNNING", "native terminal startup", 10_000)
    if (!(await evaluate("!!document.querySelector('.xterm-rows')"))) await press("Refresh terminals", "main")
    try { await see("PS ", ".xterm-rows") }
    catch (error) {
      console.error("Terminal state diagnostic:", await evaluate("document.querySelector('main')?.innerText.slice(0,700)"), (await api("/api/terminals")).body.data.terminals.map(({ status, attached }) => ({ status, attached })))
      throw error
    }
    const terminal = (await api("/api/terminals")).body.data.terminals[0]
    const marker = "CLIP_FIXTURE_λ_42"
    await typeCommand(`Write-Output ('CLIP_FIXTURE_' + [char]0x03BB + '_42')`)
    await see(marker, ".xterm-rows")
    const points = await evaluate(`(() => {
      const row = [...document.querySelectorAll('.xterm-rows > div')].find(e => e.textContent.includes(${literal(marker)}))
      if (!row) return null
      const range = document.createRange(); range.selectNodeContents(row)
      const width = document.createElement('canvas').getContext('2d')
      width.font = getComputedStyle(row).font
      const cell = width.measureText('W').width
      const rect = row.getBoundingClientRect(), start = row.textContent.indexOf(${literal(marker)})
      return { x1: rect.x + start * cell + 1, x2: rect.x + (start + ${marker.length}) * cell - 1, y: rect.y + rect.height / 2 }
    })()`)
    assert.ok(points, "clipboard selection row was absent")
    await command("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, x: points.x1, y: points.y })
    await command("Input.dispatchMouseEvent", { type: "mouseMoved", button: "left", x: points.x2, y: points.y })
    await command("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, x: points.x2, y: points.y })
    await press("Copy", "main")
    await waitFor(() => getClipboard() === marker, "actual Windows clipboard selected text")
    await evaluate("navigator.clipboard.writeText('SHORTCUT_SENTINEL')")
    await evaluate("document.querySelector('.xterm-helper-textarea').focus()")
    await command("Input.dispatchKeyEvent", { type: "keyDown", key: "c", code: "KeyC", windowsVirtualKeyCode: 67, modifiers: 10 })
    await command("Input.dispatchKeyEvent", { type: "keyUp", key: "c", code: "KeyC", windowsVirtualKeyCode: 67, modifiers: 10 })
    assert.ok(getClipboard() === marker, "selected text copy shortcut changed the expected clipboard value")
    const plainPaste = "Write-Output ('PASTE_'+'ONCE')"
    await evaluate(`navigator.clipboard.writeText(${literal(plainPaste)})`)
    assert.ok(getClipboard() === plainPaste, "plain paste fixture did not reach the Windows clipboard")
    await press("Paste", "main")
    await see("Write-Output ('PASTE_'+'ONCE')", ".xterm-rows")
    await typeCommand("")
    await see("PASTE_ONCE", ".xterm-rows")
    assert.equal(await evaluate("[...document.querySelectorAll('.xterm-rows > div')].filter(e=>e.textContent.trim()==='PASTE_ONCE').length"), 1)
    const unicodePaste = "Write-Output ('UNICODE_' + [char]0x03BB)"
    await evaluate(`navigator.clipboard.writeText(${literal(unicodePaste)})`)
    assert.ok(getClipboard() === unicodePaste, "Unicode paste fixture did not reach the Windows clipboard")
    await press("Paste", "main")
    await see("Write-Output ('UNICODE_' + [char]0x03BB)", ".xterm-rows")
    await typeCommand("")
    await see("UNICODE_λ", ".xterm-rows")
    assert.equal(await evaluate("[...document.querySelectorAll('.xterm-rows > div')].filter(e=>e.textContent.trim()==='UNICODE_λ').length"), 1)
    await evaluate(`navigator.clipboard.writeText(${literal("Write-Output ('MULTILINE_'+'CANCEL')\r\nWrite-Output ('MULTILINE_'+'SECOND')")})`)
    dialogChoice = false
    await press("Paste", "main")
    await delay(200)
    assert.equal(await evaluate("document.querySelector('.xterm-rows').textContent.includes('MULTILINE_CANCEL')"), false)
    dialogChoice = true
    await press("Paste", "main")
    await see("Write-Output ('MULTILINE_'+'SECOND')", ".xterm-rows")
    await typeCommand("")
    await see("MULTILINE_SECOND", ".xterm-rows")
    assert.equal(await evaluate("[...document.querySelectorAll('.xterm-rows > div')].filter(e=>e.textContent.trim()==='MULTILINE_SECOND').length"), 1)
    await command("Browser.setPermission", { origin: app.origin, permission: { name: "clipboard-read" }, setting: "denied" })
    await press("Paste", "main")
    await see("Clipboard access was denied.", "main")
    await command("Browser.grantPermissions", { origin: app.origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] })
    const sentinel = "SAFE_CLIPBOARD_SENTINEL"
    await evaluate(`navigator.clipboard.writeText(${literal(sentinel)})`)
    await typeCommand("[Console]::Write([char]27 + ']52;c;Rk9SR0VE' + [char]7); [Console]::Write([char]27 + ']52;c;?' + [char]7); [Console]::Write([char]27 + ']0;FORGED_TITLE' + [char]7); [Console]::Write([char]27 + ']8;;https://example.invalid/' + [char]7 + 'UNSAFE_LINK' + [char]27 + ']8;;' + [char]7); Write-Output ('OSC_'+'DONE')")
    await see("OSC_DONE", ".xterm-rows")
    assert.ok(getClipboard() === sentinel, "terminal output changed the Windows clipboard")
    assert.equal(await evaluate("document.title.includes('FORGED_TITLE')"), false)
    assert.equal(await evaluate("document.querySelector('.xterm-rows').textContent.includes('SAFE_CLIPBOARD_SENTINEL')"), false)
    const linkPoint = await evaluate(`(() => { const row=[...document.querySelectorAll('.xterm-rows > div')].find(e=>e.textContent.includes('UNSAFE_LINK')); if(!row)return null; const ctx=document.createElement('canvas').getContext('2d');ctx.font=getComputedStyle(row).font;const r=row.getBoundingClientRect();return {x:r.x+(row.textContent.indexOf('UNSAFE_LINK')+3)*ctx.measureText('W').width,y:r.y+r.height/2} })()`)
    assert.ok(linkPoint, "synthetic terminal link was not rendered")
    await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...linkPoint })
    await command("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...linkPoint })
    await command("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...linkPoint })
    assert.equal(await evaluate("location.pathname"), "/terminal")
    await typeCommand("Write-Output ('NORMAL_'+'BUFFER_SENTINEL')")
    await see("NORMAL_BUFFER_SENTINEL", ".xterm-rows")
    const pasteConsumer = join(fixture, "paste-consumer.cjs")
    await writeFile(pasteConsumer, `process.stdin.setRawMode?.(true);let n=0;console.log('PASTE_CONSUMER_READY');process.stdin.on('data',b=>{n+=b.length;if(n>=60000){console.log('LARGE_PASTE_OK:'+n);process.exit(0)}});process.stdin.resume();`, "utf8")
    await typeCommand(`& '${process.execPath.replaceAll("'", "''")}' '${pasteConsumer.replaceAll("'", "''")}'`)
    await see("PASTE_CONSUMER_READY", ".xterm-rows")
    await evaluate("navigator.clipboard.writeText('x'.repeat(60000))")
    assert.ok(getClipboard() === "x".repeat(60_000), "large paste fixture did not reach the Windows clipboard")
    await press("Paste", "main")
    await see("LARGE_PASTE_OK:60000", ".xterm-rows")
    const altFixture = join(fixture, "alternate-screen.cjs")
    await writeFile(altFixture, `const esc='\\x1b[';let n=0;const draw=()=>process.stdout.write(esc+'2J'+esc+'H'+esc+'2;4H'+esc+'31mALT_SCREEN_'+(++n)+esc+'0m'+esc+'4;8HRESIZE_READY');process.stdout.write(esc+'?1049h'+esc+'?25l');draw();process.stdout.on('resize',draw);process.stdin.on('data',b=>{if(b.includes(113)){process.stdout.write(esc+'?25h'+esc+'?1049l');process.exit(0)}else draw()});process.stdin.resume();`, "utf8")
    await typeCommand(`& '${process.execPath.replaceAll("'", "''")}' '${altFixture.replaceAll("'", "''")}'`)
    await see("ALT_SCREEN_1", ".xterm-rows")
    assert.equal(await evaluate("document.querySelectorAll('.xterm-cursor').length"), 0)
    assert.equal(await evaluate("document.querySelector('.xterm-rows').textContent.includes('NORMAL_BUFFER_SENTINEL')"), false)
    await typeCommand("r")
    await see("ALT_SCREEN_2", ".xterm-rows")
    const beforeResize = (await api(`/api/terminals/${terminal.id}`)).body.data.dimensions
    await command("Emulation.setDeviceMetricsOverride", { width: 768, height: 900, deviceScaleFactor: 1, mobile: false })
    await waitFor(async () => (await api(`/api/terminals/${terminal.id}`)).body.data.dimensions.columns !== beforeResize.columns, "native resize acknowledgment")
    await typeCommand("r")
    await see("ALT_SCREEN_3", ".xterm-rows")
    await command("Page.reload")
    await see("ALT_SCREEN_", ".xterm-rows")
    assert.equal((await api(`/api/terminals/${terminal.id}`)).body.data.instanceId, terminal.instanceId)
    await stop(next)
    next = startNext(environment)
    await waitFor(async () => (await api("/api/daemon/status")).body.data?.state === "connected", "restarted terminal gateway", 20_000)
    await navigate("/terminal")
    await see("ALT_SCREEN_", ".xterm-rows")
    await waitFor(async () => (await api(`/api/terminals/${terminal.id}`)).body.data.status === "RUNNING", "alternate viewer reattachment")
    await delay(500)
    await typeCommand("q")
    await see("NORMAL_BUFFER_SENTINEL", ".xterm-rows")
    await waitFor(() => evaluate("document.querySelectorAll('.xterm-cursor').length > 0"), "restored visible terminal cursor")
    await typeCommand("Write-Output ('AFTER_'+'ALT_OK')")
    await see("AFTER_ALT_OK", ".xterm-rows")
    await press("Terminate", "main")
    await waitFor(async () => (await api(`/api/terminals/${terminal.id}`)).body.data.exit?.cleanupVerified, "alternate terminal cleanup")
    await navigate(`/projects/${projectId}`)
    await press("Terminal", "main")
    await press("New Terminal", "[role=dialog]")
    await see("PS ", ".xterm-rows")
    const projectTerminal = (await api("/api/terminals")).body.data.terminals.find(item => item.projectId === projectId)
    assert.ok(projectTerminal)
    await typeCommand(`& '${process.execPath.replaceAll("'", "''")}' '${altFixture.replaceAll("'", "''")}'`)
    await see("ALT_SCREEN_1", ".xterm-rows")
    await press("Close", "[role=dialog]")
    await waitFor(() => evaluate("!document.querySelector('[role=dialog]')"), "project drawer closure")
    await waitFor(async () => (await api(`/api/terminals/${projectTerminal.id}`)).body.data.status === "DETACHED", "alternate drawer detach")
    await press("Terminal", "main")
    await waitFor(() => evaluate("!!document.querySelector('[role=dialog]')"), "project drawer reopening")
    await see("ALT_SCREEN_1", ".xterm-rows")
    assert.equal((await api(`/api/terminals/${projectTerminal.id}`)).body.data.instanceId, projectTerminal.instanceId)
    await typeCommand("q")
    await see("PS ", ".xterm-rows")
    await press("Terminate", "[role=dialog]")
    await waitFor(async () => (await api(`/api/terminals/${projectTerminal.id}`)).body.data.exit?.cleanupVerified, "alternate drawer cleanup")
    assert.equal(tokenSeen, false)
    assert.deepEqual(browserErrors, [])
    console.log(`terminal final browser mode=${nextMode}; clipboard OS copy/paste/Unicode/multiline/failure/OSC=true; alternate screen/refresh/web restart=true`)
  } else if (terminalsOnly) {
    const typeCommand = async (text) => {
      await evaluate("document.querySelector('.xterm-helper-textarea').focus()")
      await command("Input.insertText", { text })
      await command("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 })
      await command("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 })
    }
    await openBrowser(join(fixture, "edge-profile"))
    await navigate("/terminal")
    await see("No terminal sessions", "main")
    if (nextMode === "dev") assert.equal(hmrConnected, true)
    for (const theme of ["Light", "Dark", "System"]) {
      await press("Change theme")
      const option = `([...document.querySelectorAll('[role=menuitemradio]')].find(el => el.textContent.trim() === ${literal(theme)}))`
      await waitFor(() => evaluate(`!!${option}`), `${theme} theme option`)
      await evaluate(`${option}.click()`)
      await waitFor(() => evaluate(`localStorage.getItem('theme') === ${literal(theme.toLowerCase())}`), `${theme} terminal theme`)
      await waitFor(() => evaluate("!document.querySelector('[role=menuitemradio]')"), "closed theme menu")
    }
    await press("New Terminal", "main")
    await see("PS ", ".xterm-rows")
    await typeCommand("Write-Output ('DEVSTATION_'+'BROWSER_OK')")
    await see("DEVSTATION_BROWSER_OK", ".xterm-rows")
    await typeCommand("Write-Output ('UNICODE_' + [char]0x03BB)")
    await see("UNICODE_λ", ".xterm-rows")
    await typeCommand("Write-Host ('ANSI_'+'RED') -ForegroundColor Red")
    await waitFor(() => evaluate("Array.from(document.querySelectorAll('.xterm-rows [class*=xterm-fg-]')).some(el => el.textContent.includes('ANSI_RED'))"), "rendered ANSI colour")
    await typeCommand("Start-Sleep -Seconds 15")
    await delay(750)
    await command("Input.dispatchKeyEvent", { type: "keyDown", key: "c", code: "KeyC", windowsVirtualKeyCode: 67, modifiers: 2 })
    await command("Input.dispatchKeyEvent", { type: "keyUp", key: "c", code: "KeyC", windowsVirtualKeyCode: 67, modifiers: 2 })
    await delay(300)
    await typeCommand("Write-Output ('AFTER_'+'INTERRUPT')")
    await waitFor(() => evaluate("document.querySelector('.xterm-rows').innerText.includes('AFTER_INTERRUPT')"), "Ctrl+C interrupted foreground work", 5_000)
    await press("Rename terminal", "main")
    await evaluate("document.querySelector('input[aria-label=\"Terminal name\"]').select()")
    await command("Input.insertText", { text: "Global fixture" })
    await press("Save", "main")
    await see("Global fixture", "main")
    await command("Page.reload")
    await see("DEVSTATION_BROWSER_OK", ".xterm-rows")
    const current = (await api("/api/terminals")).body.data.terminals[0]
    await press("Terminate", "main")
    await waitFor(async () => (await api(`/api/terminals/${current.id}`)).body.data.exit?.cleanupVerified, "terminal cleanup")
    await navigate(`/projects/${projectId}`)
    await press("Terminal", "main")
    await press("New Terminal", "[role=dialog]")
    await see("PS ", ".xterm-rows")
    await typeCommand("Write-Output ('CWD_' + (Get-Location).Path)")
    await waitFor(() => evaluate(`document.querySelector('.xterm-rows').textContent.toLowerCase().includes(${literal(("CWD_" + projectRoot).toLowerCase())})`), "actual PowerShell project working directory")
    const projectTerminal = (await api("/api/terminals")).body.data.terminals.find((item) => item.projectId === projectId)
    assert.equal(projectTerminal.startingDirectory.toLowerCase(), projectRoot.toLowerCase())
    await press("Expand terminal drawer", "[role=dialog]")
    await press("Restore terminal drawer", "[role=dialog]")
    for (const width of [320, 768, 1440]) {
      await command("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false })
      await delay(200)
      const layout = await evaluate(`(() => {
        const edge = document.querySelector('[role=dialog]').getBoundingClientRect()
        return { viewport: innerWidth, page: document.documentElement.scrollWidth,
          drawer: [edge.left, edge.right], overflow: [...document.querySelectorAll('body *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 8).map(e => [e.tagName, typeof e.className === 'string' ? e.className : '', Math.round(e.getBoundingClientRect().right)]) }
      })()`)
      assert.ok(layout.page <= width && layout.drawer[0] >= -1 && layout.drawer[1] <= width + 1, `terminal drawer at ${width}px: ${JSON.stringify(layout)}`)
    }
    await press("Close", "[role=dialog]")
    await waitFor(async () => (await api(`/api/terminals/${projectTerminal.id}`)).body.data.status === "DETACHED", "drawer detach")
    assert.equal((await api(`/api/projects/${projectId}`, { method: "DELETE" })).body.error.code, "PROJECT_HAS_TERMINALS")
    const attachPath = `/api/terminals/${projectTerminal.id}/attach`
    const ticket = (await api(attachPath, { method: "POST", body: "{}" })).body.data.ticket
    const endpoint = `ws://${app.host}/api/terminals/connect`
    const protocols = ["devstation-terminal-v1", ticket]
    for (const options of [{}, { origin: "http://invalid.test" }, { origin: app.origin, headers: { Host: "localhost:12345" } }]) {
      const denied = new NodeWebSocket(endpoint, protocols, { ...options, handshakeTimeout: 2_000 })
      denied.on("error", () => undefined)
      assert.equal(await new Promise((resolve) => denied.once("close", resolve)), 1006)
    }
    const paused = new NodeWebSocket(endpoint, protocols, { origin: app.origin, handshakeTimeout: 2_000 })
    paused.on("error", () => undefined)
    try {
      await new Promise((resolve, reject) => { paused.once("open", resolve); paused.once("error", reject) })
      paused.pause()
      await navigate("/terminal")
      await press("New Terminal", "main")
      await see("PS ", ".xterm-rows")
      const healthy = (await api("/api/terminals")).body.data.terminals.find((item) => item.id !== current.id && !item.projectId)
      assert.ok(healthy)
      await typeCommand("Write-Output ('INDEPENDENT_'+'VIEWER_OK')")
      await see("INDEPENDENT_VIEWER_OK", ".xterm-rows")
      await waitFor(async () => (await api(`/api/terminals/${projectTerminal.id}`)).body.data.status === "DETACHED", "paused terminal socket reclamation", 37_000, 500)
      const closed = new Promise((resolve) => paused.once("close", resolve))
      paused.resume()
      assert.equal(await Promise.race([closed, delay(2_000, "still open")]), 1006)
      const replay = new NodeWebSocket(endpoint, protocols, { origin: app.origin, handshakeTimeout: 2_000 })
      replay.on("error", () => undefined)
      assert.equal(await new Promise((resolve) => replay.once("close", resolve)), 1006)
      assert.equal((await api(`/api/terminals/${healthy.id}`, { method: "DELETE" })).response.status, 200)
    } finally { paused.terminate(); paused.resume() }
    await stop(next)
    next = startNext(environment)
    await waitFor(async () => (await api("/api/daemon/status")).body.data?.state === "connected", "restarted terminal gateway", 20_000)
    await navigate("/terminal")
    await press("Project PowerShell", "main")
    await see("PS ", ".xterm-rows")
    assert.equal((await api(`/api/terminals/${projectTerminal.id}`)).body.data.instanceId, projectTerminal.instanceId)
    await press("Terminate", "main")
    await waitFor(async () => (await api(`/api/terminals/${projectTerminal.id}`)).body.data.exit?.cleanupVerified, "project terminal cleanup")
    assert.equal(tokenSeen, false)
    assert.deepEqual(browserErrors, [])
    console.log(`terminal browser mode=${nextMode}, executed command, refreshed, terminated, and detached the project viewer`)
  } else if (tcpOnly) {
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
  if (clipboardChanged && socket?.readyState === WebSocket.OPEN) {
    await evaluate(`navigator.clipboard.writeText(${literal(originalClipboard ?? "")})`).catch(() => undefined)
  }
  socket?.close()
  await stop(browser)
  if (serviceId && app) await api(`/api/projects/${projectId}/services/${serviceId}/stop`, { method: "POST" }).catch(() => undefined)
  await stop(next)
  await stop(daemon)
  if (projectId) await database.query('DELETE FROM "Project" WHERE id = $1', [projectId]).catch(() => undefined)
  await database.end().catch(() => undefined)
  await rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
