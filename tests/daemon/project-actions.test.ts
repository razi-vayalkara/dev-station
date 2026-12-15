import assert from "node:assert/strict"
import { copyFile, mkdir, rm, rmdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { test } from "node:test"

import { findEditors, openProjectRoot, ProjectActionError, readEditorIcons } from "../../daemon/src/services/project-actions.ts"
import { FilesystemError } from "../../daemon/src/services/filesystem.ts"
import { createTemporaryProjectDirectory } from "./project-fixture.ts"

const fixtureExecutable = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "charmap.exe")

test("detects native editor binaries from Windows install locations and local configuration", { skip: process.platform !== "win32" }, async (t) => {
  const fixture = await createTemporaryProjectDirectory("devstation-project-actions-")
  t.after(() => rm(fixture, { recursive: true, force: true }))
  const vscode = join(fixture, "Programs", "Microsoft VS Code", "Code.exe")
  const idea = join(fixture, "Programs", "IntelliJ IDEA 2026.2", "bin", "idea64.exe")
  const custom = join(fixture, "Custom Editor.exe")
  const config = join(fixture, "DevStation", "custom-editor.txt")
  for (const file of [vscode, idea, custom]) {
    await mkdir(dirname(file), { recursive: true })
    await copyFile(fixtureExecutable, file)
  }
  await mkdir(dirname(config))
  await writeFile(config, `\ufeff${custom}\r\n`)
  const environment: NodeJS.ProcessEnv = { LOCALAPPDATA: fixture, NODE_ENV: "test" }
  const { installed, customEditorUnavailable } = await findEditors(environment)
  assert.deepEqual([...installed], [["vscode", vscode], ["idea", idea], ["custom", custom]])
  assert.equal(customEditorUnavailable, false)

  const invalid = join(fixture, "Fake.exe")
  await writeFile(invalid, "This is not an executable")
  for (const executable of [invalid, "C:relative.exe", "\\\\host\\share\\editor.exe", `${custom} --arg`]) {
    const editors = await findEditors({ ...environment, DEVSTATION_CUSTOM_EDITOR_EXE: executable })
    assert.equal(editors.installed.has("custom"), false)
    assert.equal(editors.customEditorUnavailable, true)
  }
})

test("extracts a PNG icon from a Windows executable", { skip: process.platform !== "win32" }, async () => {
  // Test extraction independently of the shorter, interactive request budget.
  const [icon] = await readEditorIcons([process.execPath], { timeoutMs: 20_000 })
  assert.match(icon ?? "", /^iVBORw0KGgo/)
})

test("an icon extraction timeout leaves the editor icon unset for the UI fallback", async () => {
  let configuredTimeout: number | undefined
  const icons = await readEditorIcons([process.execPath], {
    run: async (_file, _args, options) => {
      configuredTimeout = options.timeout
      throw Object.assign(new Error("Timed out"), { killed: true, stdout: "iVBORw0KGgo" })
    },
  })
  assert.equal(configuredTimeout, 3_000)
  assert.deepEqual(icons, [])
})

test("a deleted project root fails before attempting to open Explorer", { skip: process.platform !== "win32" }, async () => {
  const fixture = await createTemporaryProjectDirectory("devstation-project-actions-missing-")
  await rmdir(fixture)
  await assert.rejects(openProjectRoot(fixture, { action: "explorer" }),
    (error) => error instanceof FilesystemError && error.code === "DIRECTORY_NOT_FOUND")
})

test("an unavailable editor returns an actionable error", { skip: process.platform !== "win32" }, async () => {
  const original = process.env.DEVSTATION_CUSTOM_EDITOR_EXE
  process.env.DEVSTATION_CUSTOM_EDITOR_EXE = "relative.exe"
  try {
    await assert.rejects(openProjectRoot("C:\\", { action: "editor", editor: "custom" }),
      (error) => error instanceof ProjectActionError && error.code === "EDITOR_NOT_FOUND")
  } finally {
    if (original === undefined) delete process.env.DEVSTATION_CUSTOM_EDITOR_EXE
    else process.env.DEVSTATION_CUSTOM_EDITOR_EXE = original
  }
})
