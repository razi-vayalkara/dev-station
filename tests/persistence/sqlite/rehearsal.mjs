import assert from "node:assert/strict"
import { lstatSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import Database from "better-sqlite3"
import { configureCutoverSqlite } from "../../../lib/persistence/sqlite-cutover.mjs"
import {
  exportPostgresSnapshot,
  importSnapshot,
  readDestination,
} from "../../../lib/persistence/sqlite-snapshot.mjs"
import { fixturePath, verifyPrivateFixture } from "./fixture.mjs"

export { importSnapshot, readDestination }

export function exportSnapshot(source) {
  return exportPostgresSnapshot(source, (_, name) =>
    assert.equal(name, "devstation_test")
  )
}

export function openRehearsal(id, file = "fixture.sqlite") {
  verifyPrivateFixture(id)
  return openOwnedFile(id, file)
}

function openOwnedFile(id, file) {
  assert.ok(file === "fixture.sqlite" || file === "backup.sqlite")
  const path = join(fixturePath(id), file)
  const item = lstatSync(path)
  assert.ok(
    item.isFile() && !item.isSymbolicLink(),
    "expected owned disposable SQLite file"
  )
  assert.equal(
    realpathSync(path).toLowerCase(),
    path.toLowerCase(),
    "redirected SQLite file"
  )
  const database = new Database(path, { timeout: 100, fileMustExist: true })
  try {
    configureCutoverSqlite(database)
    return database
  } catch (error) {
    database.close()
    throw error
  }
}

export function importUntilInterrupted(id, snapshot, key) {
  // The parent verifies the private fixture immediately before launch. Keep
  // this worker free of other child processes so its exit owns the entire import.
  const database = openOwnedFile(id, "fixture.sqlite")
  try {
    database.pragma("cache_size = 1")
    importSnapshot(database, snapshot, key, (table) => {
      if (table !== "Service") return
      const ready = join(fixturePath(id), "interrupt-ready")
      writeFileSync(ready + ".pending", "Service", { flag: "wx" })
      renameSync(ready + ".pending", ready)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000)
      throw new Error("Parent did not terminate the interrupted import")
    })
  } finally {
    database.close()
  }
}
