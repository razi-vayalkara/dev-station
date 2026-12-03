import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"

import { FilesystemError, inspectDirectory, listDirectories } from "../../daemon/src/services/filesystem.js"

let fixture = ""
before(async () => {
  fixture = await mkdtemp(path.join(tmpdir(), "devstation-projects-"))
  await Promise.all([
    mkdir(path.join(fixture, "Zulu")),
    mkdir(path.join(fixture, "alpha")),
    mkdir(path.join(fixture, "Folder with spaces")),
    mkdir(path.join(fixture, "日本語")),
    writeFile(path.join(fixture, "not-a-directory.txt"), "fixture"),
  ])
})
after(async () => { await rm(fixture, { recursive: true, force: true }) })

test("validates existing directories and suggests their name", async () => {
  const result = await inspectDirectory(fixture.replaceAll("\\", "/"))
  assert.equal(result.isDirectory, true)
  assert.equal(result.accessible, true)
  assert.equal(result.suggestedName, path.basename(fixture))
})

test("rejects missing paths and files supplied as directories", async () => {
  await assert.rejects(inspectDirectory(path.join(fixture, "missing")), (error: unknown) => error instanceof FilesystemError && error.code === "DIRECTORY_NOT_FOUND")
  await assert.rejects(inspectDirectory(path.join(fixture, "not-a-directory.txt")), (error: unknown) => error instanceof FilesystemError && error.code === "INVALID_PROJECT_DIRECTORY")
})

test("lists only immediate directories deterministically with a bound and parent", async () => {
  const full = await listDirectories(fixture, 20)
  assert.deepEqual(full.directories.map((entry) => entry.name), ["alpha", "Folder with spaces", "Zulu", "日本語"])
  assert.equal(full.parentPath, path.dirname(fixture))
  const bounded = await listDirectories(fixture, 2)
  assert.equal(bounded.directories.length, 2)
  assert.equal(bounded.truncated, true)
})

test("rejects unsupported network and drive-relative paths", async () => {
  for (const input of ["\\\\server\\share", "C:relative", "\\\\?\\C:\\work"]) {
    await assert.rejects(inspectDirectory(input), (error: unknown) => error instanceof FilesystemError && error.code === "UNSUPPORTED_PATH")
  }
})
