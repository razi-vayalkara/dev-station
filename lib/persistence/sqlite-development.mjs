import assert from "node:assert/strict"
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"
import { isAbsolute, join, normalize } from "node:path"
import Database from "better-sqlite3"
import { configureCutoverSqlite } from "./sqlite-cutover.mjs"

const migration = "prisma/sqlite/migrations/20261211120000_foundation/migration.sql"

export function initializeDevelopmentSqlite(file, nativeBinding) {
  assert.ok(isAbsolute(file) && normalize(file) === file)
  if (existsSync(file)) {
    assert.ok(lstatSync(file).isFile() && realpathSync(file) === file)
  }
  const database = new Database(file, { nativeBinding, timeout: 100 })
  try {
    configureCutoverSqlite(database)
    database.transaction(() => {
      const version = database.pragma("user_version", { simple: true })
      if (version === 1) return
      assert.equal(version, 0)
      assert.equal(database.prepare("SELECT count(*) FROM sqlite_schema").pluck().get(), 0)
      database.exec(readFileSync(join(process.cwd(), migration), "utf8"))
      database.pragma("user_version = 1")
    }).immediate()
  } finally {
    database.close()
  }
  return file
}
