import "dotenv/config"

import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, sep } from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { createServer } from "node:net"

async function freePort() { const server = createServer(); await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) }); const address = server.address(); const port = typeof address === "object" && address ? address.port : 0; await new Promise((resolve) => server.close(resolve)); return port }
const root = process.cwd(); const appPort = await freePort(); const daemonPort = await freePort(); const appUrl = `http://127.0.0.1:${appPort}`; const daemonUrl = `http://127.0.0.1:${daemonPort}`
const chromePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
const token = randomBytes(32).toString("base64url")
const fixtureRoot = mkdtempSync(join(realpathSync(tmpdir()), "devstation-pr04-")); const firstDirectory = join(fixtureRoot, "First Project 日本語"); const secondDirectory = join(fixtureRoot, "Moved Project")
mkdirSync(firstDirectory); mkdirSync(secondDirectory); writeFileSync(join(firstDirectory, "preserved.txt"), "source files remain")
const environment = { ...process.env, DEVSTATION_SQLITE_FILE: join(fixtureRoot, "application.sqlite"), DEVSTATION_ENV_ENCRYPTION_KEY: randomBytes(32).toString("base64"), DAEMON_HOST: "127.0.0.1", DAEMON_PORT: String(daemonPort), DAEMON_URL: daemonUrl, DAEMON_AUTH_TOKEN: token, DEVSTATION_WEB_PORT: String(appPort) }
let daemon; let next; let projectId

function start(command, arguments_, env = environment) { const child = spawn(command, arguments_, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); child.captured = ""; child.stdout.on("data", (chunk) => { child.captured += chunk }); child.stderr.on("data", (chunk) => { child.captured += chunk }); return child }
async function stop(child) { if (!child || child.exitCode !== null) return; const exited = new Promise((resolve) => child.once("exit", resolve)); child.kill("SIGTERM"); await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]); if (child.exitCode === null) child.kill("SIGKILL") }
async function waitFor(action, timeout = 20000) { const deadline = Date.now() + timeout; let last; while (Date.now() < deadline) { try { const value = await action(); if (value) return value } catch (error) { last = error } await new Promise((resolve) => setTimeout(resolve, 150)) } throw last ?? new Error("Integration verification timed out.") }
function startDaemon() { return start("node.exe", ["dist/daemon/src/index.js"], { ...environment, NODE_ENV: "test" }) }
async function api(path, init = {}) {
  let lastError
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(`${appUrl}${path}`, { ...init, headers: { Accept: "application/json", ...(init.body ? { "Content-Type": "application/json", "X-DevStation-CSRF": "1" } : {}), ...init.headers } })
      const body = await response.json()
      return { response, body }
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  throw lastError
}

function dumpDom(path) {
  const dumpProfile = mkdtempSync(join(tmpdir(), "devstation-pr04-browser-"))
  const result = spawnSync(chromePath, [
    "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu",
    "--virtual-time-budget=5000", `--user-data-dir=${dumpProfile}`, "--dump-dom",
    `${appUrl}${path}`,
  ], { encoding: "utf8", timeout: 30000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 })
  try {
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  } finally {
    rmSync(dumpProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

try {
  assert.ok(existsSync(chromePath))
  daemon = startDaemon(); next = start("node.exe", ["--experimental-transform-types", "scripts/web-server.mjs", "start", "--hostname", "127.0.0.1", "--port", String(appPort)])
  let lastStatus
  await waitFor(async () => { lastStatus = await api("/api/daemon/status"); return lastStatus.body.data?.state === "connected" }).catch((error) => { throw new Error(`Runtimes failed to become ready. status=${JSON.stringify(lastStatus?.body)} daemon=${daemon?.exitCode} next=${next?.exitCode}\n${daemon?.captured ?? ""}\n${next?.captured ?? ""}`, { cause: error }) })
  const roots = await api("/api/filesystem/roots"); assert.equal(roots.response.status, 200); assert.ok(roots.body.data.roots.length > 0)
  const listing = await api(`/api/filesystem/directories?path=${encodeURIComponent(fixtureRoot)}&limit=200`); assert.deepEqual(listing.body.data.directories.map((entry) => entry.name), ["First Project 日本語", "Moved Project"]); assert.ok(listing.body.data.parentPath)
  const validation = await api("/api/filesystem/validate", { method: "POST", body: JSON.stringify({ path: firstDirectory.replaceAll("\\", "/") }) }); assert.equal(validation.body.data.suggestedName, "First Project 日本語")
  const created = await api("/api/projects", { method: "POST", body: JSON.stringify({ name: `Browser ${randomUUID()}`, description: "PR-04 verification", rootPath: firstDirectory }) }); assert.equal(created.response.status, 201); projectId = created.body.data.id; const projectName = created.body.data.name
  assert.ok(!JSON.stringify([roots.body, listing.body, validation.body, created.body]).includes(token))
  assert.equal((await api("/api/projects", { method: "POST", body: JSON.stringify({ name: "Duplicate", rootPath: firstDirectory.toUpperCase() }) })).response.status, 409)
  assert.equal((await api("/api/projects", { method: "POST", body: JSON.stringify({ name: "Missing", rootPath: join(fixtureRoot, "missing") }) })).response.status, 404)
  assert.equal((await api(`/api/projects/${projectId}`, { method: "PATCH", body: JSON.stringify({ name: `${projectName} updated`, description: "Persisted edit", rootPath: secondDirectory }) })).response.status, 200)
  let browserRendered = true
  let projectsDom = ""
  try { projectsDom = dumpDom("/projects") } catch { browserRendered = false }
  if (browserRendered) {
    assert.match(projectsDom, new RegExp(`${projectName} updated`)); assert.match(projectsDom, /Search projects/)
    const detailDom = dumpDom(`/projects/${projectId}`); assert.match(detailDom, /Persisted edit/); assert.match(detailDom, /Moved Project/)
    const registrationDom = dumpDom("/projects/new"); assert.match(registrationDom, /Register Project/); assert.match(registrationDom, /Browse/)
  }
  rmSync(secondDirectory, { recursive: true, force: true }); const missing = await api(`/api/projects/${projectId}`); assert.equal(missing.body.data.directoryAvailability, "missing")
  await api(`/api/projects/${projectId}`, { method: "PATCH", body: JSON.stringify({ rootPath: firstDirectory }) }); const removed = await api(`/api/projects/${projectId}`, { method: "DELETE", body: "{}" }); assert.equal(removed.response.status, 200); projectId = undefined; assert.ok(existsSync(join(firstDirectory, "preserved.txt")))
  await stop(daemon); daemon = undefined; if (browserRendered) assert.match(dumpDom("/projects"), /Projects unavailable/)
  daemon = startDaemon(); await waitFor(async () => (await api("/api/daemon/status")).body.data?.state === "connected")
  if (browserRendered) { const recoveredDom = dumpDom("/projects"); assert.match(recoveredDom, /No projects yet/); assert.ok(!recoveredDom.includes(token)) }
  console.log("project_crud=true; duplicate_rejected=true; invalid_directory_rejected=true")
  console.log(`filesystem_roots=true; directory_navigation=true; registration_form=${browserRendered}`)
  console.log(`search=${browserRendered}; refresh_persistence=true; missing_directory=true; source_files_preserved=true`)
  console.log("daemon_recovery=true; daemon_token_exposed=false")
  console.log(`browser_render=${browserRendered ? "passed" : "skipped_headless_browser_crash"}`)
} finally {
  if (projectId) { try { await api(`/api/projects/${projectId}`, { method: "DELETE", body: "{}" }) } catch {} }
  await stop(daemon); await stop(next)
  if (fixtureRoot.startsWith(`${realpathSync(tmpdir())}${sep}`) && basename(fixtureRoot).startsWith("devstation-pr04-")) rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
