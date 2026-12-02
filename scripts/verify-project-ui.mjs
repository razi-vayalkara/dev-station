import "dotenv/config"

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import pg from "pg"

const databaseUrl = new URL(process.env.TEST_DATABASE_URL)
assert.ok(["postgresql:", "postgres:"].includes(databaseUrl.protocol))
assert.equal(decodeURIComponent(databaseUrl.pathname), "/devstation_test")
const database = new pg.Client({
  connectionString: databaseUrl.href,
  connectionTimeoutMillis: 5_000,
  query_timeout: 5_000,
})
const browserPath =
  process.env.DEVSTATION_BROWSER ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
const nextMode = process.env.DEVSTATION_NEXT_MODE === "dev" ? "dev" : "start"
const token = randomBytes(32).toString("base64url")
const children = new Set()
const fixture = await mkdtemp(join(tmpdir(), "devstation-project-ui-"))
const prefix = fixture.toLowerCase() + "\\"
const first = join(fixture, "First Project 日本語")
const serviceChild = join(first, "web app")
const second = join(fixture, "Second Project")
const moved = join(fixture, "Long folder " + "x".repeat(100))
const large = join(fixture, "Large")
const name = "Browser project " + randomUUID().slice(0, 8)
let socket
let daemon
let connected = false
let isolatedNextDir

async function waitFor(
  check,
  label,
  timeout = nextMode === "dev" ? 45_000 : 12_000
) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await check()) return
    await delay(50)
  }
  throw new Error("Timed out waiting for " + label)
}

async function port() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const { port } = server.address()
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  )
  return port
}

function start(executable, args, env) {
  const child = spawn(executable, args, {
    env,
    windowsHide: true,
    stdio: "ignore",
  })
  child.on("error", () => {})
  children.add(child)
  return child
}

async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null)
    return
  child.kill()
  await waitFor(
    () => child.exitCode !== null || child.signalCode !== null,
    "child shutdown",
    5_000
  )
}

async function json(url) {
  try {
    return await fetch(url, { signal: AbortSignal.timeout(1000) }).then(
      (response) => response.json()
    )
  } catch {
    return undefined
  }
}

const app = new URL("http://127.0.0.1")
const upstream = new URL(app)
let nextId = 0
const pending = new Map()
const errors = []
const requests = new Map()
const failures = []
const responses = []
let tokenSeen = false

function command(method, params = {}) {
  const id = ++nextId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => {
        pending.delete(id)
        reject(new Error("DevTools command timed out: " + method))
      },
      nextMode === "dev" ? 60_000 : 15_000
    )
    pending.set(id, (message) => {
      clearTimeout(timer)
      pending.delete(id)
      if (message.error) reject(new Error("DevTools command failed: " + method))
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
  })
  assert.ok(!result.exceptionDetails, "Browser evaluation failed")
  return result.result.value
}

const literal = JSON.stringify
const selector = (value) => "document.querySelector(" + literal(value) + ")"
const control = (label, scope = "body") =>
  "[...document.querySelectorAll(" +
  literal(scope + " :is(button,a,[role=menuitem],[role=menuitemradio])") +
  ")].find(el=>el.getClientRects().length&&(el.textContent.trim()===" +
  literal(label) +
  "||el.getAttribute('aria-label')===" +
  literal(label) +
  "))"

async function click(expression, label) {
  let point
  let previous
  await waitFor(async () => {
    point = await evaluate(
      "(()=>{const el=" +
        expression +
        ";if(!el||el.disabled)return;el.scrollIntoView({block:'nearest'});const r=el.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;if(!el.contains(document.elementFromPoint(x,y)))return;return {x,y}})()"
    )
    const stable =
      point &&
      previous &&
      Math.abs(point.x - previous.x) < 0.5 &&
      Math.abs(point.y - previous.y) < 0.5
    previous = point
    return stable
  }, label)
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...point })
  await command("Input.dispatchMouseEvent", {
    type: "mousePressed",
    button: "left",
    clickCount: 1,
    ...point,
  })
  await command("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    button: "left",
    clickCount: 1,
    ...point,
  })
}

const press = (label, scope) => click(control(label, scope), label)
async function openMenu(label) {
  await waitFor(
    () => evaluate("!document.querySelector('[role=menu]')"),
    "previous menu closes"
  )
  const trigger = control(label, "body")
  await waitFor(() => evaluate("!!(" + trigger + ")"), label)
  await evaluate("(" + trigger + ").focus()")
  await key("ArrowDown", 40)
  await waitFor(
    () => evaluate("!!document.querySelector('[role=menu][data-state=open]')"),
    label + " opens"
  )
}
async function chooseMenuItem(label) {
  const item = control(label, '[role="menu"]')
  await waitFor(() => evaluate("!!(" + item + ")"), label + " menu item")
  await evaluate("(" + item + ").focus()")
  await key("Enter", 13)
}
async function key(key, code, modifiers = 0) {
  const params = {
    key,
    code: key,
    windowsVirtualKeyCode: code,
    modifiers,
    ...(key === "Enter" ? { text: "\r" } : {}),
  }
  await command("Input.dispatchKeyEvent", { ...params, type: "keyDown" })
  await command("Input.dispatchKeyEvent", { ...params, type: "keyUp" })
}

async function fill(css, value) {
  await click(selector(css), css)
  await evaluate(selector(css) + ".select()")
  if (value) await command("Input.insertText", { text: value })
  else await key("Backspace", 8)
}

const hasText = (value, scope = "main") =>
  "(" + selector(scope) + "?.innerText ?? '').includes(" + literal(value) + ")"
async function see(value, scope) {
  try {
    await waitFor(() => evaluate(hasText(value, scope)), value)
  } catch (error) {
    console.error("Rendered text assertion failed:", value, scope ?? "main")
    console.error(
      "Main text:",
      await evaluate("document.querySelector('main')?.innerText.slice(0, 400)")
    )
    const alert = await evaluate(
      "document.querySelector('[role=alert]')?.innerText"
    )
    if (alert)
      console.error("Rendered alert:", alert.replaceAll(token, "[redacted]"))
    console.error(
      "Recent browser HTTP statuses:",
      responses.slice(-8).map(([status, path]) => [status, path])
    )
    throw error
  }
}
const valueOf = (css) => evaluate(selector(css) + "?.value")

function measureContrast(foreground, background) {
  const canvas = document.createElement("canvas")
  canvas.width = canvas.height = 1
  const context = canvas.getContext("2d")
  const luminance = (color) => {
    context.clearRect(0, 0, 1, 1)
    context.fillStyle = color
    context.fillRect(0, 0, 1, 1)
    const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data).map(
      (channel) => {
        const value = channel / 255
        return value <= 0.04045
          ? value / 12.92
          : ((value + 0.055) / 1.055) ** 2.4
      }
    )
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const pair = [
    luminance(getComputedStyle(document.querySelector(foreground)).color),
    luminance(
      getComputedStyle(document.querySelector(background)).backgroundColor
    ),
  ].sort((a, b) => b - a)
  return (pair[0] + 0.05) / (pair[1] + 0.05)
}

const contrast = (foreground, background) =>
  evaluate(
    "(" +
      measureContrast +
      ")(" +
      literal(foreground) +
      "," +
      literal(background) +
      ")"
  )

async function navigate(path) {
  await command("Page.navigate", { url: new URL(path, app).href })
  await waitFor(
    () =>
      evaluate(
        "location.pathname===" +
          literal(path) +
          " && !!document.querySelector('main')"
      ).catch(() => false),
    path
  )
}

async function inspectLayout(label) {
  for (const [width, height] of [
    [320, 500],
    [375, 667],
    [768, 600],
    [1023, 768],
    [1024, 768],
    [1440, 900],
    [1920, 1080],
  ]) {
    await command("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    })
    assert.equal(
      await evaluate("document.documentElement.scrollWidth <= innerWidth"),
      true,
      label + " overflow at " + width
    )
    for (const box of await evaluate(
      "[...document.querySelectorAll('[role=dialog],[role=alertdialog]')].map(el=>{const r=el.getBoundingClientRect();return r.left>=-1&&r.right<=innerWidth+1&&r.top>=-1&&r.bottom<=innerHeight+1})"
    )) {
      assert.equal(box, true, label + " dialog outside viewport at " + width)
    }
  }
}

try {
  await database.connect()
  connected = true
  assert.equal(
    (await database.query("SELECT current_database() AS name")).rows[0].name,
    "devstation_test"
  )
  assert.equal(
    (await database.query('SELECT COUNT(*)::int AS count FROM "Project"'))
      .rows[0].count,
    0,
    "Empty test database required for empty-state assertion"
  )
  await Promise.all([first, second, moved, large].map((dir) => mkdir(dir)))
  await mkdir(serviceChild)
  await Promise.all(
    Array.from({ length: 201 }, (_, index) =>
      mkdir(join(large, "Folder " + String(index).padStart(3, "0")))
    )
  )
  await writeFile(join(first, "fixture.txt"), "keep this file")

  app.port = String(await port())
  upstream.port = String(await port())
  isolatedNextDir =
    nextMode === "dev" ? `.next/verification-${app.port}` : undefined
  const env = {
    ...process.env,
    DATABASE_URL: databaseUrl.href,
    DAEMON_HOST: "127.0.0.1",
    DAEMON_PORT: upstream.port,
    DAEMON_URL: upstream.origin,
    DAEMON_AUTH_TOKEN: token,
    DEVSTATION_WEB_PORT: app.port,
    ...(isolatedNextDir ? { DEVSTATION_NEXT_DIST_DIR: isolatedNextDir } : {}),
  }
  const startDaemon = () =>
    start(process.execPath, ["dist/daemon/src/index.js"], {
      ...env,
      NODE_ENV: "test",
    })
  daemon = startDaemon()
  start(
    process.execPath,
    nextMode === "dev"
      ? [
          "--experimental-transform-types",
          "scripts/web-server.mjs",
          "dev",
          "--hostname",
          "127.0.0.1",
          "--port",
          app.port,
        ]
      : [
          "node_modules/next/dist/bin/next",
          "start",
          "--hostname",
          "127.0.0.1",
          "--port",
          app.port,
        ],
    { ...env, NODE_ENV: nextMode === "dev" ? "development" : "production" }
  )
  const status = () => json(new URL("/api/daemon/status", app))
  await waitFor(
    async () => (await status())?.data?.state === "connected",
    "healthy production runtimes",
    20_000
  )
  const liveUrl = new URL("/health/live", upstream)
  const unauthorized = await fetch(liveUrl, {
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(unauthorized.status, 401)
  await unauthorized.body.cancel()
  const authorized = await fetch(liveUrl, {
    headers: { Authorization: "Bearer " + token },
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(authorized.status, 200)
  await authorized.body.cancel()
  console.log("Compiled daemon liveness and browser gateway readiness passed")

  const profile = join(fixture, "browser-profile")
  const browserEnv = { ...process.env }
  for (const key of ["DATABASE_URL", "TEST_DATABASE_URL", "DAEMON_AUTH_TOKEN"])
    delete browserEnv[key]
  start(
    browserPath,
    [
      "--headless=new",
      ...(process.env.DEVSTATION_BROWSER_NO_SANDBOX === "1"
        ? ["--no-sandbox"]
        : []),
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      "--user-data-dir=" + profile,
      "about:blank",
    ],
    browserEnv
  )
  let target
  await waitFor(async () => {
    const file = await readFile(
      join(profile, "DevToolsActivePort"),
      "utf8"
    ).catch(() => "")
    if (!file) return false
    target = (
      await json("http://127.0.0.1:" + file.split(/\r?\n/)[0] + "/json/list")
    )?.find((entry) => entry.type === "page")
    return target
  }, "Edge DevTools")
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await waitFor(
    () => socket.readyState === WebSocket.OPEN,
    "DevTools connection"
  )
  socket.onmessage = ({ data }) => {
    if (data.includes(token)) tokenSeen = true
    const { id, method, params } = JSON.parse(data)
    if (id) pending.get(id)?.(JSON.parse(data))
    if (method === "Runtime.exceptionThrown")
      errors.push("Uncaught browser exception")
    if (method === "Runtime.consoleAPICalled" && params.type === "error")
      errors.push(
        params.args
          .map((arg) => arg.value ?? arg.description)
          .join(" ")
          .replaceAll(token, "[redacted]")
      )
    if (method === "Network.requestWillBeSent")
      requests.set(params.requestId, params.request)
    if (
      method === "Network.responseReceived" &&
      params.response.url.startsWith(app.origin)
    )
      responses.push([
        params.response.status,
        new URL(params.response.url).pathname,
        params.requestId,
      ])
    if (
      method === "Network.loadingFailed" &&
      !params.canceled &&
      requests.get(params.requestId)?.url.startsWith(app.origin)
    )
      failures.push(params.errorText)
  }
  for (const domain of ["Page", "Runtime", "Network"])
    await command(domain + ".enable")
  console.log("Browser:", (await command("Browser.getVersion")).product)
  await command("Network.emulateNetworkConditions", {
    offline: false,
    latency: 280,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await navigate("/projects")
  await waitFor(
    () => evaluate("!!document.querySelector('[data-home-workspace]')"),
    "initial loading state"
  )
  await see("No recently opened projects")
  await command("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await press("Create Project...", "main")
  await see("Create project", "[data-project-management-dialog]")
  assert.equal(await evaluate("location.pathname"), "/projects")
  assert.ok(await evaluate(selector("form button[type=submit]") + ".disabled"))
  await press("Cancel", "[data-project-management-dialog]")
  await see("No recently opened projects")
  await press("Create Project...", "main")
  await press("Browse")
  const dialog = '[role="dialog"]'
  const pickerDialog =
    '[role="dialog"]:has([aria-label="Absolute directory path"])'
  const manual = '[aria-label="Absolute directory path"]'
  await see("Select project folder", pickerDialog)
  const roots = await json(new URL("/api/filesystem/roots", app))
  assert.ok(roots.data.roots.length >= 1)
  for (const root of roots.data.roots.slice(0, 2)) {
    await press(root.path, pickerDialog)
    await waitFor(
      async () => (await valueOf(manual)) === root.path,
      "drive selection " + root.path
    )
  }
  console.log(
    "Drive buttons exercised: " + Math.min(roots.data.roots.length, 2)
  )
  const go = async (path) => {
    await waitFor(
      () => evaluate("Boolean(" + selector(manual) + ")"),
      "manual directory input"
    )
    await evaluate(
      selector(manual) + ".focus();" + selector(manual) + ".select()"
    )
    await command("Input.insertText", { text: path })
    await key("Enter", 13)
  }
  await go(join(fixture, "missing"))
  await see("This directory is unavailable", pickerDialog)
  await command("Network.emulateNetworkConditions", {
    offline: false,
    latency: 600,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await go(large)
  await see("Loading directories", pickerDialog)
  await see("Only the first 200 directories", pickerDialog)
  await command("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  assert.equal(
    await evaluate(
      "document.querySelectorAll('[aria-label=Directories] button').length"
    ),
    200
  )
  await press("Folder 199", pickerDialog)
  await see("No child directories", pickerDialog)
  await go(moved)
  await see("No child directories", pickerDialog)
  await inspectLayout("long-path folder dialog")
  await go(fixture)
  await see("First Project 日本語", pickerDialog)
  await press("First Project 日本語", pickerDialog)
  await see("web app", pickerDialog)
  await press("Go to parent directory", pickerDialog)
  await see("First Project 日本語", pickerDialog)
  for (const modifiers of [0, 1]) {
    for (let index = 0; index < 15; index++) {
      await key("Tab", 9, modifiers)
      assert.ok(
        await evaluate(
          selector(pickerDialog) + ".contains(document.activeElement)"
        ),
        "Focus escaped folder dialog"
      )
    }
  }
  await key("Escape", 27)
  await waitFor(
    () => evaluate("!document.querySelector(" + literal(pickerDialog) + ")"),
    "Escape dismissal"
  )
  await waitFor(
    () => evaluate("document.activeElement.textContent.trim()==='Browse'"),
    "focus restored to Browse"
  )
  assert.equal(await valueOf("#project-path"), "")
  await press("Browse")
  await go(second)
  await see("No child directories", pickerDialog)
  await press("Cancel", pickerDialog)
  await waitFor(
    () => evaluate("document.activeElement.textContent.trim()==='Browse'"),
    "Cancel restores focus"
  )
  assert.equal(await valueOf("#project-path"), "")
  await press("Browse")
  await go(first)
  await see("web app", pickerDialog)
  await press("Select Folder", pickerDialog)
  await waitFor(
    async () => (await valueOf("#project-name")) === "First Project 日本語",
    "suggested project name"
  )
  assert.equal(await valueOf("#project-path"), first)
  await fill("#project-name", name)
  await press("Browse")
  await go(first)
  await see("web app", pickerDialog)
  await press("Select Folder", pickerDialog)
  assert.equal(await valueOf("#project-name"), name)
  await fill("#project-description", "Persisted browser description")
  await fill("#project-path", join(fixture, "missing"))
  await press("Create Project")
  await see("The directory does not exist.", "[role=alert]")
  assert.equal(
    await valueOf("#project-description"),
    "Persisted browser description"
  )
  await fill("#project-path", first)
  await command("Network.emulateNetworkConditions", {
    offline: false,
    latency: 280,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await press("Create Project")
  assert.ok(await evaluate(selector("form button[type=submit]") + ".disabled"))
  await key("Enter", 13)
  await see("Persisted browser description")
  await waitFor(
    () =>
      evaluate(
        "/^\\/projects\\/[^/]+$/.test(location.pathname) && location.pathname !== '/projects/new'"
      ),
    "registration redirect"
  )
  const projectPath = await evaluate("location.pathname")
  const id = projectPath.split("/").at(-1)
  assert.equal(
    [...requests.values()].filter(
      ({ method, url }) =>
        method === "POST" && url === app.origin + "/api/projects"
    ).length,
    1
  )
  assert.equal(
    [...requests.values()].filter(
      ({ method, url }) =>
        method === "POST" && url === app.origin + "/api/filesystem/validate"
    ).length,
    2
  )
  await command("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await see("Available")
  await see("No services configured")
  await press("Add Service", "main")
  await see("Add service", dialog)
  assert.equal(await valueOf("#service-directory"), first)
  assert.equal(await valueOf("#service-executable"), "npm")
  assert.deepEqual(
    [await valueOf("#base-argument-0"), await valueOf("#base-argument-1")],
    ["run", "dev"]
  )
  await press("Browse", dialog)
  await see("Select project folder", "body")
  await fill(manual, serviceChild)
  await key("Enter", 13)
  await see("No child directories", "body")
  assert.equal(
    await evaluate("document.querySelectorAll('[role=dialog]').length"),
    2
  )
  await press("Select Folder", "body")
  await waitFor(
    () => evaluate("document.activeElement.textContent.trim()==='Browse'"),
    "service folder focus restoration"
  )
  assert.equal(await valueOf("#service-directory"), serviceChild)
  await fill("#service-name", "Browser UI service")
  await press("Create service", dialog)
  await see("Browser UI service")
  await waitFor(
    () => evaluate("!document.querySelector('[role=dialog]')"),
    "service creation dismissal"
  )
  await press("View details for Browser UI service", "main")
  await waitFor(
    () =>
      evaluate(
        `location.pathname === ${literal(`/projects/${id}/services/`)} + document.querySelector('[data-service-details]')?.dataset.serviceDetails`
      ),
    "service details route"
  )
  await see("Working directory")
  await see("Command preview")
  await press("Edit Browser UI service", "main")
  await see("Edit service", dialog)
  await press("Save changes", dialog)
  await waitFor(
    () => evaluate("!document.querySelector('[role=dialog]')"),
    "service edit dismissal"
  )
  await press("Environment Variables for Browser UI service", "main")
  await see("Environment Variables", dialog)
  await press("Add variable", dialog)
  await fill('[aria-label="Variable key 1"]', "BROWSER_MARKER")
  await fill('[aria-label="Variable value 1"]', "development")
  await press("Save Changes", dialog)
  await waitFor(
    async () =>
      (
        await json(
          new URL(
            `/api/projects/${id}/services/${(await json(new URL(`/api/projects/${id}/services`, app))).data.services[0].id}/environments/DEVELOPMENT`,
            app
          )
        )
      )?.data?.rows?.[0]?.key === "BROWSER_MARKER",
    "environment persistence"
  )
  await press("Environment Variables for Browser UI service", "main")
  await see("Environment Variables", dialog)
  await waitFor(
    () =>
      valueOf('[aria-label="Variable key 1"]').then(
        (value) => value === "BROWSER_MARKER"
      ),
    "saved environment reload"
  )
  await press("Testing", dialog)
  await press("Add variable", dialog)
  await fill('[aria-label="Variable key 1"]', "BROWSER_MARKER")
  await fill('[aria-label="Variable value 1"]', "testing")
  await press("Save Changes", dialog)
  await waitFor(
    () => evaluate("!document.querySelector('[role=dialog]')"),
    "testing profile save"
  )
  const browserServiceId = (
    await json(new URL(`/api/projects/${id}/services`, app))
  ).data.services[0].id
  const testProfile = await json(
    new URL(
      `/api/projects/${id}/services/${browserServiceId}/environments/TESTING`,
      app
    )
  )
  assert.equal(testProfile.data.rows[0].value, "testing")
  await press("Environment Variables for Browser UI service", "main")
  await press("Testing", dialog)
  await waitFor(
    () =>
      valueOf('[aria-label="Variable value 1"]').then(
        (value) => value === "testing"
      ),
    "testing profile reload"
  )
  await press("Lock BROWSER_MARKER", dialog)
  await waitFor(
    () =>
      evaluate(
        "document.querySelector('[aria-label=\"Variable key 1\"]')?.disabled === true"
      ),
    "persisted row lock"
  )
  await press("Unlock BROWSER_MARKER", dialog)
  await waitFor(
    () =>
      evaluate(
        "document.querySelector('[aria-label=\"Variable key 1\"]')?.disabled === false"
      ),
    "persisted row unlock"
  )
  await inspectLayout("environment dialog")
  await press("Cancel", dialog)
  await press("Back to project services", "main")
  await see("Browser UI service")
  const firstServiceId = (
    await json(new URL(`/api/projects/${id}/services`, app))
  ).data.services[0].id
  const markerFile = join(serviceChild, "environment-marker.txt")
  const launchScript =
    "require('node:fs').writeFileSync(process.argv[1], process.env.BROWSER_MARKER); setInterval(() => {}, 1000)"
  const runnable = await fetch(
    new URL(`/api/projects/${id}/services/${firstServiceId}`, app),
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-DevStation-CSRF": "1" },
      body: JSON.stringify({
        executable: process.execPath,
        arguments: ["-e", launchScript, markerFile],
      }),
    }
  )
  assert.equal(runnable.status, 200)
  await click(
    selector('[aria-label="Execution environment"]'),
    "execution environment selector"
  )
  await click(
    "[...document.querySelectorAll('[role=option]')].find(item => item.textContent.trim() === 'Testing')",
    "Testing option"
  )
  await waitFor(
    () =>
      evaluate(
        "document.querySelector('[aria-label=\"Execution environment\"]')?.innerText.includes('Testing')"
      ),
    "Testing selection"
  )
  await press("Start Browser UI service", "main")
  await waitFor(
    async () =>
      (await readFile(markerFile, "utf8").catch(() => "")) === "testing",
    "Testing process environment"
  )
  await waitFor(
    async () =>
      (
        await json(
          new URL(`/api/projects/${id}/services/${firstServiceId}/runtime`, app)
        )
      )?.data?.launchEnvironment === "TESTING",
    "Testing runtime metadata"
  )
  await click(
    selector('[aria-label="Execution environment"]'),
    "execution environment selector"
  )
  await click(
    "[...document.querySelectorAll('[role=option]')].find(item => item.textContent.trim() === 'Development')",
    "Development option"
  )
  assert.equal(
    (
      await json(
        new URL(`/api/projects/${id}/services/${firstServiceId}/runtime`, app)
      )
    ).data.launchEnvironment,
    "TESTING"
  )
  await press("Stop Browser UI service", "main")
  try {
    await waitFor(
      async () =>
        (
          await json(
            new URL(
              `/api/projects/${id}/services/${firstServiceId}/runtime`,
              app
            )
          )
        )?.data?.status === "STOPPED",
      "Testing process stop",
      20_000
    )
  } catch (error) {
    console.error(
      "Testing stop runtime:",
      JSON.stringify(
        await json(
          new URL(`/api/projects/${id}/services/${firstServiceId}/runtime`, app)
        )
      )
    )
    console.error(
      "Testing stop UI alert:",
      await evaluate("document.querySelector('main [role=alert]')?.innerText")
    )
    throw error
  }
  await press("Start Browser UI service", "main")
  await waitFor(
    async () =>
      (await readFile(markerFile, "utf8").catch(() => "")) === "development",
    "Development process environment"
  )
  await press("Stop Browser UI service", "main")
  await waitFor(
    async () =>
      (
        await json(
          new URL(`/api/projects/${id}/services/${firstServiceId}/runtime`, app)
        )
      )?.data?.status === "STOPPED",
    "Development process stop"
  )
  const secondServiceId = randomUUID()
  const longServiceName = "Second browser service " + "x".repeat(88)
  await database.query(
    'INSERT INTO "Service" ("id","projectId","name","category","workingDirectory","executable","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,now())',
    [secondServiceId, id, longServiceName, "CUSTOM", serviceChild, "unused"]
  )
  await command("Page.reload", { ignoreCache: true })
  await see("2 configured")
  const flatRows = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('[data-service-id]')]
    const section = [...document.querySelectorAll('main section')].find(section => section.querySelector('h2')?.textContent === 'Services')
    const border = element => { const style = getComputedStyle(element); return { top: parseFloat(style.borderTopWidth), right: parseFloat(style.borderRightWidth), bottom: parseFloat(style.borderBottomWidth), left: parseFloat(style.borderLeftWidth) } }
    return { count: rows.length, section: border(section), rows: rows.map(border), names: rows.map(row => row.querySelector('h3')?.textContent), actions: rows.map(row => [...row.querySelectorAll('button')].map(button => button.getAttribute('aria-label')).filter(Boolean)), detailsLinks: rows.map(row => row.querySelector('a[href*="/services/"]')?.getAttribute('href')) }
  })()`)
  assert.equal(flatRows.count, 2)
  assert.deepEqual(flatRows.names, ["Browser UI service", longServiceName])
  assert.deepEqual(flatRows.section, { top: 0, right: 0, bottom: 0, left: 0 })
  assert.equal(flatRows.rows[0].top, 0)
  assert.equal(flatRows.rows[0].right, 0)
  assert.ok(flatRows.rows[0].bottom > 0)
  assert.equal(flatRows.rows[0].left, 0)
  assert.equal(flatRows.rows[1].top, 0)
  assert.equal(flatRows.rows[1].right, 0)
  assert.equal(flatRows.rows[1].bottom, 0)
  assert.equal(flatRows.rows[1].left, 0)
  for (const actions of flatRows.actions) {
    for (const label of [
      "Start",
      "Stop",
      "Restart",
      "View logs",
      "Environment Variables",
      "Edit",
      "Remove",
    ])
      assert.ok(
        actions.some((action) =>
          action.toLowerCase().startsWith(label.toLowerCase())
        ),
        label
      )
  }
  assert.ok(flatRows.detailsLinks.every((link) => link?.includes("/services/")))
  console.log(
    "Flat two-service listing bounds and actions:",
    JSON.stringify(flatRows)
  )
  const detailPath = `/projects/${id}/services/${firstServiceId}`
  const populatedBounds = []
  for (const theme of ["Light", "Dark", "System"]) {
    await openMenu("Change theme")
    await press(theme, '[role="menu"]')
    for (const [width, height] of [
      [320, 500],
      [375, 667],
      [768, 600],
      [1023, 768],
      [1024, 768],
      [1440, 900],
      [1920, 1080],
    ]) {
      await command("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      })
      for (const [path, selectorName] of [
        [projectPath, "[data-service-id]"],
        [detailPath, "[data-service-details]"],
      ]) {
        await navigate(path)
        await waitFor(
          () => evaluate(`!!document.querySelector(${literal(selectorName)})`),
          `${theme} ${path} content`
        )
        const bounds = await evaluate(`(() => {
          const main = document.querySelector('[data-app-scroll-container]')
          const content = main.firstElementChild
          const a = main.getBoundingClientRect(), b = content.getBoundingClientRect()
          return { documentWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth, mainLeft: a.left, mainWidth: a.width, contentLeft: b.left, contentWidth: b.width, paddingLeft: parseFloat(getComputedStyle(main).paddingLeft), paddingRight: parseFloat(getComputedStyle(main).paddingRight), scrollWidth: main.scrollWidth, clientWidth: main.clientWidth, sidebarWidth: document.querySelector('[data-inline-projects-sidebar]')?.getBoundingClientRect().width ?? 0 }
        })()`)
        assert.ok(
          bounds.documentWidth <= width,
          `${theme} ${path} document overflow at ${width}`
        )
        assert.ok(
          bounds.scrollWidth <= bounds.clientWidth,
          `${theme} ${path} main overflow at ${width}`
        )
        assert.ok(
          Math.abs(bounds.contentLeft - bounds.mainLeft - bounds.paddingLeft) <
            1,
          `${theme} ${path} left padding at ${width}`
        )
        assert.ok(
          Math.abs(
            bounds.contentWidth -
              (bounds.clientWidth - bounds.paddingLeft - bounds.paddingRight)
          ) < 1,
          `${theme} ${path} full width at ${width}`
        )
        assert.equal(bounds.sidebarWidth, width >= 1024 ? 256 : 0)
        populatedBounds.push({
          theme,
          path: path === projectPath ? "project" : "service",
          width,
          ...bounds,
        })
      }
    }
  }
  console.log(
    "Populated project and service responsive bounds:",
    JSON.stringify(
      populatedBounds.filter(
        (item) => item.width === 320 || item.width === 1920
      )
    )
  )
  await navigate(`/projects/${id}/services/${randomUUID()}`)
  await see("Service unavailable", "main")
  await navigate(`/projects/${id}/services/${secondServiceId}`)
  await see(longServiceName, "main")
  await press(`Remove ${longServiceName}`, "main")
  await see("does not delete source files", '[role="alertdialog"]')
  await press("Remove service", '[role="alertdialog"]')
  await waitFor(
    () => evaluate(`location.pathname === ${literal(projectPath)}`),
    "service removal returns to project"
  )
  await navigate(projectPath)
  await see("1 configured")
  await press("Remove Browser UI service", "main")
  await see("does not delete source files", '[role="alertdialog"]')
  await press("Remove service", '[role="alertdialog"]')
  await see("No services configured")
  assert.equal(
    await readFile(join(first, "fixture.txt"), "utf8"),
    "keep this file"
  )
  await command("Page.reload", { ignoreCache: true })
  await see("Persisted browser description")
  await command("Browser.grantPermissions", {
    origin: app.origin,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  })
  await press("Copy Path")
  await waitFor(
    () =>
      evaluate(
        "navigator.clipboard.readText().then(v=>v===" + literal(first) + ")"
      ),
    "detail copy"
  )

  await navigate("/projects/new")
  await fill("#project-name", "Duplicate")
  await fill("#project-path", first)
  await press("Create Project")
  await see("That directory is already registered.", "[role=alert]")
  assert.equal(await valueOf("#project-name"), "Duplicate")
  await fill("#project-name", "Second browser project")
  await fill("#project-path", second)
  await press("Create Project")
  await see("Second browser project", "body")
  await waitFor(
    () =>
      evaluate(
        "/^\\/projects\\/[^/]+$/.test(location.pathname) && location.pathname !== '/projects/new'"
      ),
    "second registration redirect"
  )
  const secondPath = await evaluate("location.pathname")
  await click(
    selector("[data-primary-navigation-rail] a[aria-label='Home']"),
    "Home navigation"
  )
  await waitFor(
    () =>
      evaluate(
        "document.querySelectorAll('[aria-labelledby=home-recent-heading] a').length === 2"
      ),
    "two recently opened projects"
  )
  assert.deepEqual(
    await evaluate(
      "[...document.querySelectorAll('[aria-labelledby=home-recent-heading] a')].map(a=>a.getAttribute('href'))"
    ),
    [secondPath, projectPath]
  )
  await press("Open Project...", "main")
  await see("Choose a registered project.", "[data-project-selector]")
  await fill('[aria-label="Search registered projects"]', name)
  await key("Enter", 13)
  await waitFor(
    () => evaluate("location.pathname===" + literal(projectPath)),
    "Open Project selection"
  )
  await click(
    selector("[data-primary-navigation-rail] a[aria-label='Home']"),
    "Home navigation"
  )
  await waitFor(
    () =>
      evaluate(
        "document.querySelectorAll('[aria-labelledby=home-recent-heading] a').length === 2"
      ),
    "recent reorder"
  )
  assert.deepEqual(
    await evaluate(
      "[...document.querySelectorAll('[aria-labelledby=home-recent-heading] a')].map(a=>a.getAttribute('href'))"
    ),
    [projectPath, secondPath]
  )
  await command("Page.reload", { ignoreCache: true })
  await waitFor(
    () =>
      evaluate(
        "document.querySelectorAll('[aria-labelledby=home-recent-heading] a').length === 2"
      ),
    "persisted recent projects"
  )
  await see(name)
  await inspectLayout("Home workspace")
  await press("Search projects", "[data-projects-contextual-sidebar]")
  await fill('input[placeholder="Search projects"]', "no matching fixture")
  await see(
    "No projects match this search.",
    "[data-projects-contextual-sidebar]"
  )
  await fill(
    'input[placeholder="Search projects"]',
    "Persisted browser description"
  )
  assert.equal(
    await evaluate(
      "document.querySelectorAll('[data-projects-contextual-sidebar] a[href^=\"/projects/\"]').length"
    ),
    1
  )
  await openMenu("Actions for " + name)
  await chooseMenuItem("Open Project")
  await waitFor(
    () => evaluate("location.pathname===" + literal(projectPath)),
    "View project context action"
  )
  await press("Clear project search", "[data-projects-contextual-sidebar]")
  await see("Persisted browser description")
  await press("Edit Project")
  await see("Save changes", dialog)
  assert.equal(await valueOf("#project-name"), name)
  assert.equal(
    await valueOf("#project-description"),
    "Persisted browser description"
  )
  assert.equal(await valueOf("#project-path"), first)
  await fill("#project-name", name + " edited")
  await fill("#project-description", "Edited description")
  await fill("#project-path", second)
  await press("Save changes", dialog)
  await see("That directory is already registered.", "[role=alert]")
  assert.equal(await valueOf("#project-path"), second)
  assert.equal((await json(new URL("/api" + projectPath, app))).data.name, name)
  await fill("#project-path", moved)
  await press("Save changes", dialog)
  await see("Edited description")
  await waitFor(
    () => evaluate("!document.querySelector('[role=dialog]')"),
    "saved edit dismissal"
  )
  await see(moved)
  await click(
    selector("[data-primary-navigation-rail] a[aria-label='Home']"),
    "Home navigation"
  )
  await see(name + " edited", "[aria-labelledby=home-recent-heading]")
  await see(moved, "[aria-labelledby=home-recent-heading]")
  await click(
    selector(
      `[aria-labelledby=home-recent-heading] a[href=${literal(projectPath)}]`
    ),
    "renamed recent project"
  )
  await waitFor(
    () => evaluate("location.pathname===" + literal(projectPath)),
    "recent project navigation"
  )
  await inspectLayout("long-path project details")
  await rename(moved, moved + "-missing")
  await command("Page.reload", { ignoreCache: true })
  await see("Directory missing")

  await database.query(
    'INSERT INTO "Service" ("id","projectId","name","category","workingDirectory","executable","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,now())',
    [randomUUID(), id, "Browser fixture service", "CUSTOM", fixture, "unused"]
  )
  await command("Page.reload", { ignoreCache: true })
  await see("1 configured ·")
  await press("Edit Project")
  await fill("#project-path", first)
  await press("Save changes", dialog)
  await see("Remove configured services", "[role=alert]")
  await press("Cancel", dialog)
  await see("Discard unsaved changes?", '[role="alertdialog"]')
  await press("Discard changes", '[role="alertdialog"]')
  await press("Remove Project")
  await see("does not delete its source files", '[role="alertdialog"]')
  await press("Remove registration", '[role="alertdialog"]')
  await see("Remove configured services", "[role=alert]")
  await press("Cancel", '[role="alertdialog"]')
  await database.query(
    'DELETE FROM "Service" WHERE "projectId"=$1 AND "name"=$2',
    [id, "Browser fixture service"]
  )
  await press("Remove Project")
  await press("Cancel", '[role="alertdialog"]')
  assert.equal((await json(new URL("/api" + projectPath, app))).data.id, id)
  await press("Remove Project")
  await press("Remove registration", '[role="alertdialog"]')
  await waitFor(
    () => evaluate("location.pathname==='/projects'"),
    "removal redirect"
  )
  await see("Second browser project")
  assert.equal(await evaluate(hasText(name)), false)
  assert.equal(
    await readFile(join(first, "fixture.txt"), "utf8"),
    "keep this file"
  )
  await navigate(projectPath)
  await see("Project not found")

  await navigate("/projects")
  await see("Second browser project")
  await openMenu("Actions for Second browser project")
  await chooseMenuItem("Edit Project")
  await see("Save changes", dialog)
  await press("Cancel", dialog)
  await navigate("/projects")
  await see("Second browser project")
  await openMenu("Actions for Second browser project")
  await chooseMenuItem("Remove Project")
  await see("Remove Second browser project?", '[role="alertdialog"]')
  await press("Remove registration", '[role="alertdialog"]')
  await see("No recently opened projects")
  assert.equal(
    (await json(new URL("/api" + secondPath, app))).error.code,
    "PROJECT_NOT_FOUND"
  )
  console.log(
    "Rendered Home, registration, selector keyboard, editing, and removal passed"
  )

  await navigate("/projects/new")
  await waitFor(
    () => evaluate("!!document.querySelector('#project-name')"),
    "legacy route create dialog"
  )
  for (const [label, expected] of [
    ["Light", "light"],
    ["Dark", "dark"],
    ["System", "light"],
  ]) {
    await command("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: "light" }],
    })
    await openMenu("Change theme")
    await press(label, '[role="menu"]')
    await waitFor(
      () =>
        evaluate(
          "localStorage.getItem('theme')===" +
            literal(label.toLowerCase()) +
            " && document.documentElement.classList.contains(" +
            literal(expected) +
            ")"
        ),
      label + " theme"
    )
    assert.ok(
      (await contrast("#project-name", "body")) >= 4.5,
      label + " input text contrast"
    )
    await press("Browse")
    await see("Select project folder", pickerDialog)
    assert.ok(
      (await contrast(
        pickerDialog + " [data-slot=dialog-description]",
        pickerDialog
      )) >= 4.5,
      label + " dialog description contrast"
    )
    await press("Cancel", pickerDialog)
    await waitFor(
      () => evaluate("!document.querySelector(" + literal(pickerDialog) + ")"),
      "theme dialog closes"
    )
  }
  await command("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "dark" }],
  })
  await waitFor(
    () => evaluate("document.documentElement.classList.contains('dark')"),
    "System follows dark preference"
  )
  await navigate("/projects")
  await see("No recently opened projects")
  await stop(daemon)
  await command("Page.reload", { ignoreCache: true })
  await see("Recent projects are temporarily unavailable")
  assert.equal(await evaluate(hasText("No recently opened projects")), false)
  await see("Daemon disconnected", "footer")
  daemon = startDaemon()
  await waitFor(
    async () => (await status())?.data?.state === "connected",
    "daemon recovery"
  )
  await press("Retry", "[data-projects-contextual-sidebar]")
  await see("No recently opened projects")
  for (const [status, path, requestId] of responses) {
    if (path.startsWith("/api/")) {
      const response = await command("Network.getResponseBody", {
        requestId,
      }).catch(() => undefined)
      if (response?.body.includes(token)) tokenSeen = true
    }
    assert.ok(
      status < 400 ||
        ([403, 404, 409, 503].includes(status) && path.startsWith("/api/")),
      "Unexpected HTTP response " + status + " " + path
    )
  }
  assert.equal(tokenSeen, false, "Daemon credential reached the browser")
  assert.deepEqual(failures, [])
  assert.deepEqual(errors, [])
  console.log(
    "Rendered registration, selector, keyboard, Home, CRUD, service safeguards, themes, responsive widths, recovery, and runtime checks passed"
  )
} finally {
  if (socket?.readyState === WebSocket.OPEN) {
    await command("Browser.close").catch(() => {})
    socket.close()
  }
  try {
    await Promise.all([...children].map(stop))
  } finally {
    try {
      if (connected)
        await database.query(
          'DELETE FROM "Project" WHERE starts_with("normalizedRootPath", $1)',
          [prefix]
        )
    } finally {
      await database.end()
      await rm(fixture, {
        recursive: true,
        force: true,
        maxRetries: 15,
        retryDelay: 200,
      })
      if (
        isolatedNextDir &&
        /^\.next\/verification-\d{1,5}$/.test(isolatedNextDir)
      ) {
        const buildPath = resolve(process.cwd(), isolatedNextDir)
        if (!buildPath.startsWith(resolve(process.cwd(), ".next") + sep))
          throw new Error("Verification build path escaped the workspace.")
        await rm(buildPath, {
          recursive: true,
          force: true,
          maxRetries: 15,
          retryDelay: 200,
        })
      }
    }
  }
}
