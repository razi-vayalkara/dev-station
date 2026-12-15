import assert from "node:assert/strict"
import { existsSync, lstatSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defineConfig } from "prisma/config"

// No ambient database URL is used. Only the test harness's disposable folder
// can select a file. Generation can run without creating any database.
let url = "file::memory:"
const id = process.env.DEVSTATION_SQLITE_PROOF_ID
if (id !== undefined) {
  assert.match(id, /^[0-9a-f]{32}$/)
  const root = join(tmpdir(), `DevStation.SQLite.${id}`)
  assert.ok(lstatSync(root).isDirectory())
  assert.equal(realpathSync(root).toLowerCase(), root.toLowerCase())
  const file = join(root, "migrated.sqlite")
  if (existsSync(file)) {
    assert.ok(lstatSync(file).isFile())
    assert.equal(realpathSync(file).toLowerCase(), file.toLowerCase())
  }
  url = `file:${file.replaceAll("\\", "/")}`
}

export default defineConfig({
  schema: "schema.prisma",
  migrations: { path: "../../../prisma/sqlite/migrations" },
  datasource: { url },
})
