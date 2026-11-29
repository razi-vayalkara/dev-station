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

test("rejects network, device namespace, and drive-relative paths", () => {
  for (const input of ["//Server/Share/Folder/", "\\\\?\\C:\\work", "\\\\.\\C:\\work", "C:work"]) {
    assert.throws(() => normalizeWindowsProjectPath(input))
  }
})

test("preserves spaces and Unicode while normalizing comparison casing", () => {
  assert.deepEqual(normalizeWindowsProjectPath("d:/Work Space/日本語/"), {
    rootPath: "D:\\Work Space\\日本語",
    normalizedRootPath: "d:\\work space\\日本語",
  })
})

test("rejects relative and root-relative paths", () => {
  assert.throws(() => normalizeWindowsProjectPath("projects/devstation"))
  assert.throws(() => normalizeWindowsProjectPath("\\projects\\devstation"))
})
