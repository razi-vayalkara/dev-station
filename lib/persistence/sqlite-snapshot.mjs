import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"
import { verifyEnvironmentValue } from "./environment-crypto.ts"
import { normalizeWindowsProjectPath } from "./paths.ts"

const columns = {
  Project:
    "id name description rootPath normalizedRootPath createdAt updatedAt",
  Service:
    "id projectId name category workingDirectory executable arguments configuredPort portStrategy portEnvironmentVariable portArguments developmentRevision testingRevision createdAt updatedAt",
  ServicePreCommand: "id serviceId position executable arguments",
  ServiceEnvironmentVariable:
    "id serviceId environment key normalizedKey encryptedValue locked sensitive position createdAt updatedAt",
}
const layout = Object.entries(columns).map(([table, list]) => [
  table,
  list.split(" "),
])
const arrays = new Set(["arguments", "portArguments"])
const dates = new Set(["createdAt", "updatedAt"])
const flags = new Set(["locked", "sensitive"])
const quote = (identifier) => '"' + identifier + '"'

function canonicalRow(row, fields, sqlite = false) {
  assert.deepEqual(
    Object.keys(row).sort(),
    [...fields].sort(),
    "unexpected persistence columns"
  )
  return Object.fromEntries(
    fields.map((field) => {
      let value = row[field]
      if (arrays.has(field)) {
        if (sqlite) value = JSON.parse(value)
        assert.ok(
          Array.isArray(value) &&
            value.every((entry) => typeof entry === "string"),
          "invalid argument array"
        )
      }
      if (dates.has(field)) {
        const iso = new Date(value).toISOString()
        assert.ok(
          value instanceof Date ||
            value === iso ||
            (sqlite && value === iso.replace("Z", "+00:00")),
          "invalid timestamp representation"
        )
        value = iso
      }
      if (flags.has(field)) {
        assert.ok(
          sqlite ? value === 0 || value === 1 : typeof value === "boolean",
          "invalid flag"
        )
        if (sqlite) value = value === 1
      }
      return [field, value]
    })
  )
}

export async function exportPostgresSnapshot(source, verifySource) {
  await source.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
  try {
    const {
      rows: [identity],
    } = await source.query(
      "SELECT current_database() AS name, current_setting('transaction_read_only') AS readonly"
    )
    assert.equal(identity.readonly, "on", "legacy snapshot must be read-only")
    await verifySource(source, identity.name)
    const snapshot = {}
    for (const [table, fields] of layout) {
      const { rows } = await source.query(
        `SELECT * FROM ${quote(table)} ORDER BY id`
      )
      snapshot[table] = rows.map((row) => canonicalRow(row, fields))
    }
    await source.query("COMMIT")
    return snapshot
  } catch (error) {
    await source.query("ROLLBACK")
    throw error
  }
}

export const applicationTables = Object.freeze(Object.keys(columns))

export function readDestination(database) {
  return Object.fromEntries(
    layout.map(([table, fields]) => [
      table,
      database
        .prepare(
          `SELECT ${fields.map((field) => (arrays.has(field) ? `json(${quote(field)}) AS ${quote(field)}` : quote(field))).join(", ")} FROM ${quote(table)} ORDER BY id`
        )
        .all()
        .map((row) => canonicalRow(row, fields, true)),
    ])
  )
}

export function importSnapshot(database, snapshot, key, checkpoint = () => {}) {
  assert.deepEqual(
    Object.keys(snapshot).sort(),
    Object.keys(columns).sort(),
    "unexpected snapshot tables"
  )
  database
    .transaction(() => {
      for (const [table] of layout) {
        assert.equal(
          database
            .prepare(`SELECT count(*) FROM ${quote(table)}`)
            .pluck()
            .get(),
          0,
          "destination is not empty"
        )
      }
      for (const [table, fields] of layout) {
        const insert = database.prepare(
          `INSERT INTO ${quote(table)} (${fields.map(quote).join(", ")}) VALUES (${fields.map(() => "?").join(", ")})`
        )
        for (const input of snapshot[table]) {
          const row = canonicalRow(input, fields)
          if (table === "Project") {
            const expected = normalizeWindowsProjectPath(row.rootPath)
            assert.ok(
              row.rootPath === expected.rootPath,
              "noncanonical project path"
            )
            assert.ok(
              row.normalizedRootPath === expected.normalizedRootPath,
              "invalid normalized project path"
            )
          }
          if (table === "ServiceEnvironmentVariable") {
            verifyEnvironmentValue(
              row.serviceId,
              row.environment,
              row.id,
              row.key,
              row.encryptedValue,
              key
            )
          }
          insert.run(
            ...fields.map((field) => {
              const value = row[field]
              if (arrays.has(field)) return JSON.stringify(value)
              if (flags.has(field)) return Number(value)
              return value
            })
          )
        }
        checkpoint(table)
      }
      assert.deepEqual(database.pragma("foreign_key_check"), [])
      assert.equal(database.pragma("integrity_check", { simple: true }), "ok")
      assert.ok(
        isDeepStrictEqual(readDestination(database), snapshot),
        "source-to-destination parity failed"
      )
    })
    .immediate()
}
