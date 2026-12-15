import assert from "node:assert/strict"
import { mkdir, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { after, before, test } from "node:test"
import { createTemporaryProjectDirectory } from "./project-fixture.ts"

import { FilesystemError, inspectDirectory, inspectServiceDirectory, listDirectories } from "../../daemon/src/services/filesystem.js"

let fixture = ""
before(async () => {
  fixture = await createTemporaryProjectDirectory("devstation-projects-")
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

test("accepts project roots and children while rejecting outside and sibling-prefix directories", async () => {
  const child = path.join(fixture, "Folder with spaces")
  assert.equal((await inspectServiceDirectory(fixture, fixture)).displayPath, (await inspectDirectory(fixture)).displayPath)
  assert.equal((await inspectServiceDirectory(fixture, child)).displayPath, (await inspectDirectory(child)).displayPath)
  const sibling = `${fixture}-sibling`
  await mkdir(sibling)
  try {
    await assert.rejects(inspectServiceDirectory(fixture, sibling), (error: unknown) => error instanceof FilesystemError && error.code === "INVALID_SERVICE_DIRECTORY")
  } finally {
    await rm(sibling, { recursive: true, force: true })
  }
})

test("prevents junction or symbolic-link escape when the platform permits fixture creation", async (context) => {
  const outside = await createTemporaryProjectDirectory("devstation-outside-")
  const link = path.join(fixture, "escape-link")
  try {
    await symlink(outside, link, process.platform === "win32" ? "junction" : "dir")
  } catch {
    await rm(outside, { recursive: true, force: true })
    context.skip("The current account cannot create a reparse-point fixture.")
    return
  }
  try {
    await assert.rejects(inspectServiceDirectory(fixture, link), (error: unknown) => error instanceof FilesystemError && ["INVALID_PROJECT_DIRECTORY", "INVALID_SERVICE_DIRECTORY"].includes(error.code))
  } finally {
    await rm(link, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})
