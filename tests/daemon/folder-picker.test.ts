import assert from "node:assert/strict"
import { test } from "node:test"
import { createTemporaryProjectDirectory } from "./project-fixture.ts"
import { mkdir, realpath, rm } from "node:fs/promises"
import { join } from "node:path"
import { createDaemonApp } from "../../daemon/src/app.ts"
import { validateDaemonEnvironment } from "../../daemon/src/config/environment.ts"
import { decodeFolderPickerOutput, FolderPicker } from "../../daemon/src/services/folder-picker.ts"
import { FOLDER_PICKER_ROUTE, type FolderPickerResult } from "../../lib/contracts/folder-picker.ts"
import { handleProjectGateway } from "../../lib/daemon/project-gateway.ts"

const path = "C:\\Fixture 日本語"
const token = "a".repeat(43)
const environment = { DAEMON_AUTH_TOKEN: token, DAEMON_URL: "http://127.0.0.1:7701" }
const config = validateDaemonEnvironment(environment)
const signal = () => new AbortController().signal

test("native folder protocol validates Unicode paths and distinguishes cancel and unavailable", () => {
  assert.deepEqual(decodeFolderPickerOutput(0, Buffer.from(path).toString("base64")), { status: "selected", path })
  assert.deepEqual(decodeFolderPickerOutput(1, ""), { status: "cancelled" })
  assert.deepEqual(decodeFolderPickerOutput(3, ""), { status: "unavailable" })
  for (const malformed of ["", "invalid!", Buffer.from("relative").toString("base64"), "/w=="]) {
    assert.deepEqual(decodeFolderPickerOutput(0, malformed), { status: "failed" })
  }
})

test("admission reserves one slot through cancellation and ignores late helper output", async () => {
  const helper = Promise.withResolvers<FolderPickerResult>()
  let upstreamSignal: AbortSignal | undefined
  const picker = new FolderPicker(async (_, requestSignal) => {
    upstreamSignal = requestSignal
    return helper.promise
  }, async () => { throw new Error("missing") })
  const controller = new AbortController()
  const first = picker.select({}, controller.signal)
  assert.deepEqual(await picker.select({}, signal()), { status: "busy" })
  controller.abort()
  assert.deepEqual(await first, { status: "cancelled" })
  assert.equal(upstreamSignal?.aborted, true)
  assert.deepEqual(await picker.select({}, signal()), { status: "busy" })
  helper.resolve({ status: "selected", path })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(await picker.select({}, signal()), { status: "invalid_selection" })
})

test("validates both the initial folder and returned filesystem directory", async () => {
  const validated = { displayPath: path, exists: true, accessible: true, supported: true, isDirectory: true, suggestedName: "Fixture" }
  const picker = new FolderPicker(async (hint) => {
    assert.equal(hint, path)
    return { status: "selected", path }
  }, async (candidate) => {
    if (candidate !== path) throw new Error("missing")
    return validated
  })
  assert.deepEqual(await picker.select({ initialDirectory: "C:\\Missing" }, signal()), { status: "invalid_hint" })
  assert.deepEqual(await picker.select({ initialDirectory: path }, signal()), { status: "selected", path })
})

test("shutdown cancels the dialog and rejects subsequent requests", async () => {
  const picker = new FolderPicker((_, requestSignal) => new Promise((resolve) => {
    requestSignal.addEventListener("abort", () => resolve({ status: "cancelled" }), { once: true })
  }))
  const pending = picker.select({}, signal())
  picker.stop()
  assert.deepEqual(await pending, { status: "cancelled" })
  assert.deepEqual(await picker.select({}, signal()), { status: "unavailable" })
})

test("native service selection validates real containment before accepting the path", { skip: process.platform !== "win32" }, async () => {
  const fixture = await createTemporaryProjectDirectory("devstation-folder-test-")
  try {
    const root = join(fixture, "project")
    const inside = join(root, "inside")
    const outside = join(fixture, "outside")
    await mkdir(inside, { recursive: true })
    await mkdir(outside)
    const projectId = "a403f63d-b7ad-4003-be69-c6827c65df85"
    let selected = outside
    const picker = new FolderPicker(async () => ({ status: "selected", path: selected }), undefined, async () => root)
    assert.deepEqual(await picker.select({ projectId }, signal()), { status: "invalid_selection" })
    assert.deepEqual(await picker.select({ projectId, initialDirectory: outside }, signal()), { status: "invalid_hint" })
    selected = inside
    assert.deepEqual(await picker.select({ projectId }, signal()), { status: "selected", path: await realpath(inside) })
  } finally {
    await rm(fixture, { recursive: true, force: true })
  }
})

test("helper startup rejection is sanitized and releases admission", async () => {
  const picker = new FolderPicker(async () => { throw new Error("private helper details") })
  assert.deepEqual(await picker.select({}, signal()), { status: "failed" })
  assert.deepEqual(await picker.select({}, signal()), { status: "failed" })
})

test("native picker routes enforce fixed Host, Origin, CSRF, authentication and strict input", async () => {
  const operation = { kind: "filesystem-select-folder" } as const
  const headers = { Host: "127.0.0.1:7700", Origin: "http://127.0.0.1:7700", "X-DevStation-CSRF": "1", "Content-Type": "application/json" }
  const picker = new FolderPicker(async () => ({ status: "cancelled" }))
  const daemon = createDaemonApp(config, { folderPicker: picker })
  const request = (changes = {}, body = "{}") => new Request(`http://127.0.0.1:7700/api${FOLDER_PICKER_ROUTE}`, {
    method: "POST", body, headers: { ...headers, ...changes },
  })
  const forward: typeof fetch = async (url, init) => daemon.request(String(url), init)
  assert.equal((await handleProjectGateway(request({ Host: "127.0.0.1:1" }), operation, environment, forward)).status, 400)
  assert.equal((await handleProjectGateway(request({ Origin: "" }), operation, environment, forward)).status, 403)
  assert.equal((await handleProjectGateway(request({ "X-DevStation-CSRF": "" }), operation, environment, forward)).status, 403)
  assert.equal((await handleProjectGateway(request({}, '{"mode":"file"}'), operation, environment, forward)).status, 400)
  const direct = (overrides: Record<string, string>) => daemon.request(FOLDER_PICKER_ROUTE, {
    method: "POST", body: "{}", headers: { Host: config.expectedHost, "Content-Type": "application/json", ...overrides },
  })
  assert.equal((await direct({})).status, 401)
  assert.equal((await direct({ Origin: headers.Origin })).status, 403)
  assert.equal((await direct({ Host: "localhost:7701" })).status, 400)
  const response = await handleProjectGateway(request(), operation, environment, forward)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, data: { status: "cancelled" } })
  assert.equal((await handleProjectGateway(request(), operation, environment, async () => { throw new Error("offline") })).status, 503)
})
