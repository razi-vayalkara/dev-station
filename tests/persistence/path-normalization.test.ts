import assert from "node:assert/strict"
import test from "node:test"

import { normalizeWindowsProjectPath } from "../../lib/persistence/paths"

test("normalizes drive casing, separators, dot segments, and trailing separators", () => {
  assert.deepEqual(normalizeWindowsProjectPath(" c:/Work/Dev/../App/// "), {
    rootPath: "C:\\Work\\App",
    normalizedRootPath: "c:\\work\\app",
  })
})

test("preserves drive roots", () => {
  assert.deepEqual(normalizeWindowsProjectPath("c:/"), {
    rootPath: "C:\\",
    normalizedRootPath: "c:\\",
  })
})

test("normalizes UNC paths without removing the share root separator", () => {
  assert.deepEqual(normalizeWindowsProjectPath("//Server/Share/Folder/"), {
    rootPath: "\\\\Server\\Share\\Folder",
    normalizedRootPath: "\\\\server\\share\\folder",
  })
})

test("rejects relative and root-relative paths", () => {
  assert.throws(() => normalizeWindowsProjectPath("projects/devstation"))
  assert.throws(() => normalizeWindowsProjectPath("\\projects\\devstation"))
})
