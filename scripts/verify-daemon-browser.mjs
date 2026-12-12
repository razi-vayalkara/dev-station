import "dotenv/config"

import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, sep } from "node:path"
import { randomBytes } from "node:crypto"

const root = process.cwd()
const chromePath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
const daemonUrl = "http://127.0.0.1:7701"
const appUrl = "http://127.0.0.1:7700"
const fixture = mkdtempSync(join(realpathSync(tmpdir()), "devstation-daemon-browser-"))
const databaseFile = join(fixture, "application.sqlite")
const encryptionKey = randomBytes(32).toString("base64")
const token = randomBytes(32).toString("base64url")
const commonEnvironment = {
  ...process.env,
  DAEMON_HOST: "127.0.0.1",
  DAEMON_PORT: "7701",
  DAEMON_URL: daemonUrl,
  DAEMON_AUTH_TOKEN: token,
}

let daemon
let next
let chrome
let profile
let socket

function start(command, arguments_, environment = commonEnvironment) {
  const child = spawn(command, arguments_, {
    cwd: root,
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })
  child.stdout.resume()
  child.stderr.resume()
  return child
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((resolve) => child.once("exit", resolve))
  child.kill("SIGTERM")
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL")
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))])
  }
}

async function waitFor(predicate, timeoutMs = 20_000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const result = await predicate()
      if (result) return result
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw lastError ?? new Error("Timed out waiting for integration state.")
}

async function statusState() {
  const response = await fetch(`${appUrl}/api/daemon/status`, { cache: "no-store" })
  const body = await response.json()
  return body.data?.state
}

function startDaemon(sqliteFile = databaseFile) {
  return start("node.exe", ["dist/daemon/src/index.js"], {
    ...commonEnvironment,
    NODE_ENV: "test",
    DEVSTATION_SQLITE_FILE: sqliteFile,
    DEVSTATION_ENV_ENCRYPTION_KEY: encryptionKey,
  })
}

async function openBrowser() {
  profile = mkdtempSync(join(tmpdir(), "devstation-browser-"))
  chrome = start(chromePath, [
    "--headless=new", "--no-first-run", "--disable-gpu", "--force-dark-mode",
    "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank",
  ], { ...process.env, DATABASE_URL: undefined, TEST_DATABASE_URL: undefined })
  const portFile = join(profile, "DevToolsActivePort")
  const port = await waitFor(() => readFileSync(portFile, "utf8").split(/\r?\n/)[0])
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((res) => res.json())
  socket = new WebSocket(targets.find((target) => target.type === "page").webSocketDebuggerUrl)
  await waitFor(() => socket.readyState === WebSocket.OPEN, 5000)

  let id = 0
  let navigations = 0
  const pending = new Map()
  const errors = []
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data)
    if (message.id) pending.get(message.id)?.(message)
    if (message.method === "Page.frameNavigated" && !message.params.frame.parentId) navigations++
    if (message.method === "Runtime.exceptionThrown" ||
        (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") ||
        (message.method === "Log.entryAdded" && message.params.entry.level === "error")) {
      errors.push(message.method)
    }
  })

  async function send(method, params = {}) {
    const requestId = ++id
    let timer
    try {
      const reply = await new Promise((resolve, reject) => {
        pending.set(requestId, resolve)
        timer = setTimeout(() => reject(new Error(`Chrome command timed out: ${method}`)), 5000)
        socket.send(JSON.stringify({ id: requestId, method, params }))
      })
      assert.ok(!reply.error, `Chrome command failed: ${method}`)
      return reply.result
    } finally {
      clearTimeout(timer)
      pending.delete(requestId)
    }
  }
  async function evaluate(expression) {
    const result = await send("Runtime.evaluate", { expression, returnByValue: true })
    assert.ok(!result.exceptionDetails, "Browser evaluation failed")
    return result.result.value
  }

  await send("Page.enable")
  await send("Runtime.enable")
  await send("Log.enable")
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.verification = { states: [], requests: [] };
      new MutationObserver(() => {
        const text = document.querySelector("footer [aria-live] span")?.textContent;
        const states = window.verification.states;
        if (text && states.at(-1) !== text) states.push(text);
      }).observe(document, { subtree: true, childList: true, characterData: true });
      const originalFetch = window.fetch;
      window.fetch = async function(input, options) {
        if (input !== "/api/daemon/status") return originalFetch.call(this, input, options);
        const request = { start: performance.now() };
        window.verification.requests.push(request);
        try { return await originalFetch.call(this, input, options); }
        finally { request.end = performance.now(); }
      };`,
  })
  await send("Page.navigate", { url: `${appUrl}/projects` })
  return { evaluate, errors, navigations: () => navigations }
}

try {
  assert.ok(existsSync(chromePath), "Google Chrome is required for browser verification")

  daemon = startDaemon()
  next = start("node.exe", [
    "node_modules/next/dist/bin/next",
    "start",
    "-H",
    "127.0.0.1",
    "-p",
    "7700",
  ])

  await waitFor(async () => (await statusState()) === "connected")

  const unauthorized = await fetch(`${daemonUrl}/health/live`)
  assert.equal(unauthorized.status, 401)
  const authorized = await fetch(`${daemonUrl}/health/live`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(authorized.status, 200)

  const netstat = execFileSync("netstat.exe", ["-ano", "-p", "tcp"], {
    encoding: "utf8",
  })
  const daemonListener = netstat
    .split(/\r?\n/)
    .find((line) => line.includes("127.0.0.1:7701") && line.includes("LISTENING"))
  assert.ok(daemonListener, "Daemon did not expose a 127.0.0.1:7701 listener")
  assert.ok(!netstat.includes("0.0.0.0:7701"), "Daemon exposed a wildcard IPv4 listener")

  for (const route of ["/projects", "/ports", "/settings"]) {
    assert.equal((await fetch(`${appUrl}${route}`)).status, 200)
  }
  assert.equal((await fetch(`${appUrl}/terminal`)).status, 404)

  const openedAt = performance.now()
  const browser = await openBrowser()
  async function expectStatus(state, since) {
    await waitFor(() => browser.evaluate(
      `document.querySelector("footer [aria-live] span")?.textContent === ${JSON.stringify(`Daemon ${state}`)}`
    ), 25_000)
    console.log(`${state} after ${((performance.now() - since) / 1000).toFixed(2)}s`)
  }
  await expectStatus("connected", openedAt)

  for (let cycle = 1; cycle <= 2; cycle++) {
    console.log(`Polling cycle ${cycle}`)
    await stop(daemon)
    daemon = undefined
    await expectStatus("disconnected", performance.now())
    const restartedAt = performance.now()
    daemon = startDaemon()
    await expectStatus("connected", restartedAt)
  }

  await stop(daemon)
  const unavailableDatabase = join(databaseFile, "unreachable.sqlite")
  const degradedAt = performance.now()
  daemon = startDaemon(unavailableDatabase)
  await expectStatus("degraded", degradedAt)

  const priorRequests = await browser.evaluate("window.verification.requests.length")
  const retryAt = performance.now()
  await browser.evaluate('document.querySelector("[aria-label=\\\"Retry daemon connection\\\"]").click()')
  await waitFor(() => browser.evaluate(`window.verification.requests.length > ${priorRequests}`), 2000)
  console.log(`manual retry requested after ${((performance.now() - retryAt) / 1000).toFixed(2)}s`)
  await waitFor(() => browser.evaluate("window.verification.requests.at(-1).end !== undefined"))
  await stop(daemon)
  const recoveredAt = performance.now()
  daemon = startDaemon()
  await expectStatus("connected", recoveredAt)

  const observed = await browser.evaluate("window.verification")
  assert.deepEqual(observed.states, [
    "Daemon connecting", "Daemon connected", "Daemon disconnected", "Daemon connected",
    "Daemon disconnected", "Daemon connected", "Daemon degraded", "Daemon connected",
  ])
  const gaps = observed.requests.slice(1).map((request, index) => {
    assert.ok(request.start >= observed.requests[index].end, "Overlapping status requests")
    return (request.start - observed.requests[index].start) / 1000
  })
  assert.equal(gaps.length, 7, "Unexpected extra status requests")
  for (const [index, expected] of [15, 5, 15, 5, 15, 0, 10].entries()) {
    assert.ok(Math.abs(gaps[index] - expected) < 2, "Unexpected status polling cadence")
  }
  assert.equal(browser.navigations(), 1)
  assert.deepEqual(browser.errors, [])
  assert.equal(await browser.evaluate("document.documentElement.classList.contains('dark')"), true)
  assert.ok(!(await browser.evaluate("document.documentElement.outerHTML")).includes(token))
  console.log(`status_request_gaps_seconds=${gaps.map((gap) => gap.toFixed(2)).join(",")}`)
  console.log("same_page=true; status_requests=8; overlapping_requests=0")
  console.log("theme_dark=true")
  console.log("console_errors=0")
  console.log("daemon_token_exposed=false")
  console.log("daemon_listener=127.0.0.1:7701")
} finally {
  socket?.close()
  await stop(chrome)
  await stop(daemon)
  await stop(next)
  rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  if (profile && profile.startsWith(`${tmpdir()}${sep}`) && basename(profile).startsWith("devstation-browser-")) {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}
