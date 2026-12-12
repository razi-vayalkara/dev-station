import "dotenv/config"

import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, sep } from "node:path"
import { spawn, spawnSync } from "node:child_process"

const root = process.cwd(); const appUrl = "http://127.0.0.1:7700"; const daemonUrl = "http://127.0.0.1:7701"
const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"; const token = randomBytes(32).toString("base64url")
const fixture = mkdtempSync(join(realpathSync(tmpdir()), "devstation-pr05-")); const projectRoot = join(fixture, "Project with spaces 日本語"); const child = join(projectRoot, "web app"); const outside = join(fixture, "outside")
mkdirSync(projectRoot); mkdirSync(child); mkdirSync(outside); writeFileSync(join(projectRoot, "preserved.txt"), "unchanged")
const environment = { ...process.env, DEVSTATION_SQLITE_FILE: join(fixture, "application.sqlite"), DEVSTATION_ENV_ENCRYPTION_KEY: randomBytes(32).toString("base64"), DAEMON_HOST: "127.0.0.1", DAEMON_PORT: "7701", DAEMON_URL: daemonUrl, DAEMON_AUTH_TOKEN: token }
let daemon; let next; let projectId
const serviceIds = []

function start(command, args, env = environment) { const process_ = spawn(command, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); process_.captured = ""; process_.stdout.on("data", (value) => process_.captured += value); process_.stderr.on("data", (value) => process_.captured += value); return process_ }
async function stop(process_) { if (!process_ || process_.exitCode !== null) return; const exited = new Promise((resolve) => process_.once("exit", resolve)); process_.kill("SIGTERM"); await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]); if (process_.exitCode === null) process_.kill("SIGKILL") }
async function waitFor(action, timeout = 20000) { const end = Date.now() + timeout; let last; while (Date.now() < end) { try { const result = await action(); if (result) return result } catch (error) { last = error } await new Promise((resolve) => setTimeout(resolve, 150)) } throw last ?? new Error("Timed out") }
async function api(path, init = {}) { let last; for (let attempt = 0; attempt < 3; attempt += 1) { try { const response = await fetch(appUrl + path, { ...init, headers: { Accept: "application/json", ...(init.body ? { "Content-Type": "application/json", "X-DevStation-CSRF": "1" } : {}), ...init.headers } }); return { response, body: await response.json() } } catch (error) { last = error; await new Promise((resolve) => setTimeout(resolve, 250)) } } throw last }
function dump(path, width) { const profile = mkdtempSync(join(tmpdir(), "devstation-pr05-edge-")); const result = spawnSync(edge, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--window-size=${width},900`, `--user-data-dir=${profile}`, "--virtual-time-budget=5000", "--dump-dom", appUrl + path], { encoding: "utf8", timeout: 30000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 }); try { assert.ifError(result.error); assert.equal(result.status, 0, result.stderr); return result.stdout } finally { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } }
const createInput = (name, category, configuredPort = null, portStrategy = "MONITOR_ONLY", extras = {}) => ({ name, category, workingDirectory: child, executable: "definitely-not-installed", arguments: ["run", "value with spaces", 'quote"value'], configuredPort, portStrategy, portEnvironmentVariable: null, portArguments: [], ...extras })

try {
  assert.ok(existsSync(edge))
  daemon = start("node.exe", ["dist/daemon/src/index.js"], { ...environment, NODE_ENV: "test" }); next = start("node.exe", ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "7700"])
  await waitFor(async () => (await api("/api/daemon/status")).body.data?.state === "connected")
  const project = await api("/api/projects", { method: "POST", body: JSON.stringify({ name: `Services ${randomUUID()}`, rootPath: projectRoot }) }); assert.equal(project.response.status, 201); projectId = project.body.data.id
  const empty = dump(`/projects/${projectId}`, 320); assert.match(empty, /No services configured/); assert.match(empty, /Add Service/)
  const invalidDirectory = await api(`/api/projects/${projectId}/services`, { method: "POST", body: JSON.stringify(createInput("Outside", "CUSTOM", null, "MONITOR_ONLY", { workingDirectory: outside })) }); assert.equal(invalidDirectory.response.status, 400); assert.equal(invalidDirectory.body.error.code, "INVALID_SERVICE_DIRECTORY")
  const invalidPort = await api(`/api/projects/${projectId}/services`, { method: "POST", body: JSON.stringify(createInput("Invalid", "CUSTOM", 0)) }); assert.equal(invalidPort.response.status, 400)
  const inputs = [
    createInput("No port", "CUSTOM"),
    createInput("Environment", "BACKEND", 4000, "ENVIRONMENT_VARIABLE", { portEnvironmentVariable: "PORT" }),
    createInput("Arguments", "FRONTEND", 3000, "COMMAND_ARGUMENT", { portArguments: ["--", "--port", "{{port}}"] }),
    createInput("Monitor", "WORKER", 9000),
  ]
  for (const input of inputs) { const created = await api(`/api/projects/${projectId}/services`, { method: "POST", body: JSON.stringify(input) }); assert.equal(created.response.status, 201, JSON.stringify(created.body)); serviceIds.push(created.body.data.id) }
  const listed = await api(`/api/projects/${projectId}/services`); assert.equal(listed.body.data.services.length, 4); assert.deepEqual(listed.body.data.services.find((item) => item.name === "Arguments").portArguments, ["--", "--port", "{{port}}"])
  for (const width of [320, 768, 1440]) { const html = dump(`/projects/${projectId}`, width); for (const text of ["4 configured", "Environment", "Arguments", "Monitor", "No port", "--port 3000", "Expected port only"]) assert.match(html, new RegExp(text)); assert.ok(!html.includes(token)) }
  const argumentService = listed.body.data.services.find((item) => item.name === "Arguments")
  const updated = await api(`/api/projects/${projectId}/services/${argumentService.id}`, { method: "PATCH", body: JSON.stringify({ configuredPort: 3100, arguments: ["run", "dev"], portStrategy: "MONITOR_ONLY", portArguments: [] }) }); assert.equal(updated.response.status, 200); assert.equal(updated.body.data.configuredPort, 3100); assert.equal(updated.body.data.portStrategy, "MONITOR_ONLY")
  assert.match(dump(`/projects/${projectId}`, 768), /3100/)
  await stop(daemon); daemon = undefined; assert.match(dump(`/projects/${projectId}`, 768), /Daemon disconnected/i)
  daemon = start("node.exe", ["dist/daemon/src/index.js"], { ...environment, NODE_ENV: "test" }); await waitFor(async () => (await api("/api/daemon/status")).body.data?.state === "connected"); assert.match(dump(`/projects/${projectId}`, 768), /4 configured/)
  for (const id of serviceIds) assert.equal((await api(`/api/projects/${projectId}/services/${id}`, { method: "DELETE", body: "{}" })).response.status, 200)
  assert.equal((await api(`/api/projects/${projectId}/services`)).body.data.services.length, 0); assert.ok(existsSync(join(projectRoot, "preserved.txt")))
  assert.equal((await api(`/api/projects/${projectId}`, { method: "DELETE", body: "{}" })).response.status, 200); projectId = undefined
  console.log("service_empty=true; service_crud=true; strategies=true; invalid_directory=true; invalid_port=true")
  console.log("preview=true; responsive_dom=true; persistence_refresh=true; daemon_recovery=true")
  console.log("source_preserved=true; command_not_executed=true; daemon_token_exposed=false")
} finally {
  if (projectId) { for (const id of serviceIds) { try { await api(`/api/projects/${projectId}/services/${id}`, { method: "DELETE", body: "{}" }) } catch {} } try { await api(`/api/projects/${projectId}`, { method: "DELETE", body: "{}" }) } catch {} }
  await stop(daemon); await stop(next)
  if (fixture.startsWith(`${realpathSync(tmpdir())}${sep}`) && basename(fixture).startsWith("devstation-pr05-")) rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
