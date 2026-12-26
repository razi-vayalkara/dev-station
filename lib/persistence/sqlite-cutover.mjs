import assert from "node:assert/strict"
import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs"
import { join, win32 } from "node:path"
import {
  applicationTables,
  importSnapshot,
  readDestination,
} from "./sqlite-snapshot.mjs"

const foundation = () =>
  readFileSync(
    new URL(
      "../../prisma/sqlite/migrations/20261211120000_foundation/migration.sql",
      import.meta.url
    ),
    "utf8"
  )
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const hexDigest = /^[0-9a-f]{64}$/
const digest = (data) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex")
const timestamp = "%Y-%m-%dT%H:%M:%fZ"

export function requireCutoverMaintenance(assertMaintenance) {
  assert.equal(
    assertMaintenance(),
    true,
    "verified maintenance lease and writer shutdown are required"
  )
}

function entry(path) {
  try {
    return lstatSync(path)
  } catch (error) {
    if (error.code === "ENOENT") return undefined
    throw error
  }
}

function checkedPath(path, item, directory) {
  assert.ok(
    item &&
      (directory ? item.isDirectory() : item.isFile() && item.nlink === 1),
    "unexpected SQLite storage object"
  )
  assert.equal(
    realpathSync(path).toLowerCase(),
    path.toLowerCase(),
    "redirected SQLite storage"
  )
}

function storagePath(
  { root, identity, verifyPrivateStorage },
  mode = "existing"
) {
  assert.match(identity.generation, uuid)
  assert.match(identity.installation, uuid)
  assert.match(identity.sourceFingerprint, hexDigest)
  assert.ok(
    process.platform === "win32" &&
      /^[a-z]:\\/i.test(root) &&
      win32.normalize(root) === root &&
      !root.slice(2).includes(":"),
    "expected a canonical local Windows storage directory"
  )
  checkedPath(root, entry(root), true)
  assert.equal(
    verifyPrivateStorage(root),
    true,
    "SQLite storage permissions could not be verified"
  )
  const path = join(root, `${identity.generation}.sqlite`)
  const create = mode === "new" || (mode === "stage" && !entry(path))
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = entry(path + suffix)
    if (sidecar) {
      assert.ok(!create, "destination has an existing SQLite sidecar")
      checkedPath(path + suffix, sidecar, false)
    }
  }
  if (create) closeSync(openSync(path, "wx"))
  checkedPath(path, entry(path), false)
  return path
}

export function configureCutoverSqlite(database) {
  assert.equal(
    database.prepare("SELECT sqlite_version()").pluck().get(),
    "3.53.1",
    "unqualified SQLite engine"
  )
  database.pragma("busy_timeout = 100")
  assert.equal(database.pragma("journal_mode = WAL", { simple: true }), "wal")
  database.pragma("synchronous = FULL")
  database.pragma("foreign_keys = ON")
  assert.equal(database.pragma("synchronous", { simple: true }), 2)
  assert.equal(database.pragma("foreign_keys", { simple: true }), 1)
  assert.equal(database.pragma("busy_timeout", { simple: true }), 100)
}

function open(options, path) {
  const database = new options.Database(path, {
    fileMustExist: true,
    nativeBinding: options.nativeBinding,
    timeout: 100,
  })
  try {
    configureCutoverSqlite(database)
    storagePath(options)
    return database
  } catch (error) {
    database.close()
    throw error
  }
}

function integrity(database) {
  assert.equal(
    database.pragma("integrity_check", { simple: true }),
    "ok",
    "SQLite integrity check failed"
  )
  assert.deepEqual(
    database.pragma("foreign_key_check"),
    [],
    "SQLite foreign-key check failed"
  )
}

function catalog(database) {
  return digest(
    database
      .prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name"
      )
      .all()
  )
}

function mac(key, fields) {
  assert.equal(typeof key, "string", "environment key is required")
  const bytes = Buffer.from(key, "base64")
  try {
    assert.ok(
      bytes.length === 32 && bytes.toString("base64") === key,
      "invalid environment key"
    )
    return createHmac("sha256", bytes)
      .update(JSON.stringify(["DevStation SQLite cutover v1", ...fields]))
      .digest("hex")
  } finally {
    bytes.fill(0)
  }
}

export const sqliteSchemaVersion = 3
export function addWorkspaceImport(database) {
  database.exec(readFileSync(new URL("../../prisma/sqlite/migrations/20261222120000_workspace_import/migration.sql", import.meta.url), "utf8"))
}

function stateTag(key, identity, phase, schema, snapshot, version = 0) {
  return mac(key, [
    identity.installation,
    identity.generation,
    identity.sourceFingerprint,
    phase,
    schema,
    snapshot,
    ...(version === 0 ? [] : ["schema-version", version]),
  ])
}

function validateTag(stored, expected) {
  assert.ok(
    typeof stored === "string" && hexDigest.test(stored),
    "invalid SQLite authentication tag"
  )
  assert.ok(
    timingSafeEqual(Buffer.from(stored, "hex"), Buffer.from(expected, "hex")),
    "SQLite generation key or metadata mismatch"
  )
}

function state(database, { identity, key }, phase) {
  integrity(database)
  const version = database.pragma("user_version", { simple: true })
  assert.ok([0, 1, 2, sqliteSchemaVersion].includes(version), "unsupported SQLite schema version")
  const row = database
    .prepare("SELECT * FROM CutoverState WHERE slot = 1")
    .get()
  assert.ok(
    row &&
      row.phase === phase &&
      row.generation === identity.generation &&
      row.installation === identity.installation &&
      row.sourceFingerprint === identity.sourceFingerprint,
    "SQLite generation identity or phase mismatch"
  )
  assert.equal(row.schemaDigest, catalog(database), "SQLite schema mismatch")
  assert.match(row.snapshotDigest, hexDigest)
  if (row.firstApplicationWrite !== null) {
    assert.equal(
      new Date(row.firstApplicationWrite).toISOString(),
      row.firstApplicationWrite,
      "invalid first-write marker"
    )
  }
  validateTag(
    row.tag,
    stateTag(key, identity, phase, row.schemaDigest, row.snapshotDigest, version)
  )
  if (row.firstApplicationWrite === null) {
    assert.equal(
      digest(readDestination(database)),
      row.snapshotDigest,
      "SQLite generation changed before its first application write"
    )
  }
  return row
}

function createState(database) {
  database.exec(`
    CREATE TABLE CutoverState (
      slot INTEGER PRIMARY KEY CHECK (slot = 1),
      installation TEXT NOT NULL,
      generation TEXT NOT NULL,
      sourceFingerprint TEXT NOT NULL,
      phase TEXT NOT NULL CHECK (phase IN ('staged','active')),
      schemaDigest TEXT NOT NULL,
      snapshotDigest TEXT NOT NULL,
      tag TEXT NOT NULL,
      firstApplicationWrite TEXT CHECK (firstApplicationWrite IS NULL OR phase = 'active')
    );
    CREATE TRIGGER cutover_state_no_delete BEFORE DELETE ON CutoverState
    BEGIN SELECT RAISE(ABORT, 'Cutover state cannot be deleted'); END;
    CREATE TRIGGER cutover_identity_no_change BEFORE UPDATE OF
      slot, installation, generation, sourceFingerprint, schemaDigest, snapshotDigest ON CutoverState
    BEGIN SELECT RAISE(ABORT, 'Cutover identity cannot be changed'); END;
    CREATE TRIGGER cutover_active_no_republish BEFORE UPDATE OF phase, tag ON CutoverState
      WHEN OLD.phase = 'active'
    BEGIN SELECT RAISE(ABORT, 'An active generation cannot be republished'); END;
    CREATE TRIGGER cutover_first_write_no_reset BEFORE UPDATE OF firstApplicationWrite ON CutoverState
      WHEN OLD.firstApplicationWrite IS NOT NULL AND NEW.firstApplicationWrite IS NOT OLD.firstApplicationWrite
    BEGIN SELECT RAISE(ABORT, 'First application write cannot be reset'); END;
  `)
  trackWrites(database, applicationTables)
}

function trackWrites(database, tables) {
  for (const table of tables) {
    for (const event of ["insert", "update", "delete"]) {
      database.exec(`
        CREATE TRIGGER "cutover_${table}_${event}" AFTER ${event} ON "${table}"
        BEGIN
          SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM CutoverState WHERE slot = 1 AND phase = 'active')
            THEN RAISE(ABORT, 'SQLite generation is not active') END;
          UPDATE CutoverState SET firstApplicationWrite = strftime('${timestamp}','now')
            WHERE slot = 1 AND firstApplicationWrite IS NULL;
        END;
      `)
    }
  }
}

export function initializeSqliteGeneration(options) {
  requireCutoverMaintenance(options.assertMaintenance)
  const file = storagePath(options, "stage")
  const probe = new options.Database(file, { fileMustExist: true, readonly: true, nativeBinding: options.nativeBinding })
  let initialized
  try {
    initialized = probe.prepare("SELECT count(*) FROM sqlite_schema").pluck().get() !== 0
  } finally {
    probe.close()
  }
  if (initialized) verifyStagedOrUnwrittenSqlite(options)
  else stageSqliteGeneration(options, { Project: [], Service: [], ServicePreCommand: [], ServiceEnvironmentVariable: [] })
  publishSqliteGeneration(options)
  migrateSqliteSchema(options)
}

export function stageSqliteGeneration(options, snapshot) {
  requireCutoverMaintenance(options.assertMaintenance)
  const { identity, key } = options
  const database = open(options, storagePath(options, "stage"))
  try {
    return database
      .transaction(() => {
        requireCutoverMaintenance(options.assertMaintenance)
        const content = digest(snapshot)
        if (
          database
            .prepare(
              "SELECT name FROM sqlite_schema WHERE name = 'CutoverState'"
            )
            .get()
        ) {
          const existing = state(database, options, "staged")
          assert.equal(
            existing.snapshotDigest,
            content,
            "different snapshot already staged"
          )
        } else {
          assert.equal(
            database
              .prepare("SELECT count(*) FROM sqlite_schema")
              .pluck()
              .get(),
            0,
            "refusing to initialize a populated SQLite file"
          )
          database.exec(foundation())
          importSnapshot(database, snapshot, key)
          createState(database)
          const schema = catalog(database)
          database
            .prepare(
              `
          INSERT INTO CutoverState VALUES (1, ?, ?, ?, 'staged', ?, ?, ?, NULL)
        `
            )
            .run(
              identity.installation,
              identity.generation,
              identity.sourceFingerprint,
              schema,
              content,
              stateTag(key, identity, "staged", schema, content)
            )
        }
        assert.equal(
          digest(readDestination(database)),
          content,
          "staged SQLite content mismatch"
        )
        integrity(database)
        return content
      })
      .immediate()
  } finally {
    database.close()
  }
}

export function publishSqliteGeneration(options) {
  requireCutoverMaintenance(options.assertMaintenance)
  const database = open(options, storagePath(options))
  try {
    database
      .transaction(() => {
        requireCutoverMaintenance(options.assertMaintenance)
        const phase = database
          .prepare("SELECT phase FROM CutoverState WHERE slot = 1")
          .pluck()
          .get()
        if (phase === "active") {
          state(database, options, "active")
          return
        }
        const row = state(database, options, "staged")
        const tag = stateTag(
          options.key,
          options.identity,
          "active",
          row.schemaDigest,
          row.snapshotDigest
        )
        database
          .prepare(
            "UPDATE CutoverState SET phase = 'active', tag = ? WHERE slot = 1"
          )
          .run(tag)
      })
      .immediate()
  } finally {
    database.close()
  }
}

function probeGeneration(options, path, read) {
  // Reject a foreign or damaged file before requesting a writable connection.
  const probe = new options.Database(path, {
    readonly: true,
    fileMustExist: true,
    nativeBinding: options.nativeBinding,
    timeout: 100,
  })
  try {
    return read(probe)
  } finally {
    probe.close()
  }
}

export function verifyStagedOrUnwrittenSqlite(options) {
  return probeGeneration(options, storagePath(options), (probe) => {
    const phase = probe
      .prepare("SELECT phase FROM CutoverState WHERE slot = 1")
      .pluck()
      .get()
    assert.ok(phase === "staged" || phase === "active")
    assert.equal(state(probe, options, phase).firstApplicationWrite, null)
  })
}

export function openActiveSqliteGeneration(options) {
  const path = storagePath(options)
  probeGeneration(options, path, (probe) => state(probe, options, "active"))
  const database = open(options, path)
  try {
    state(database, options, "active")
    return database
  } catch (error) {
    database.close()
    throw error
  }
}

// Both the initial cutover and version 1 have the foundation catalog.
export function migrateSqliteSchema(options) {
  requireCutoverMaintenance(options.assertMaintenance)
  const database = openActiveSqliteGeneration(options)
  try {
    return database.transaction(() => {
      requireCutoverMaintenance(options.assertMaintenance)
      const row = state(database, options, "active")
      const version = database.pragma("user_version", { simple: true })
      if (version === sqliteSchemaVersion) return
      if (version < 2) {
        addWorkspaceImport(database)
        trackWrites(database, ["WorkspaceImport"])
      }
      database.exec(readFileSync(new URL("../../prisma/sqlite/migrations/20261222170000_run_profiles/migration.sql", import.meta.url), "utf8"))
      trackWrites(database, ["RunProfile"])
      const schema = catalog(database)
      const triggers = database.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name IN ('cutover_active_no_republish','cutover_identity_no_change')").pluck().all()
      assert.equal(triggers.length, 2)
      database.exec("DROP TRIGGER cutover_active_no_republish; DROP TRIGGER cutover_identity_no_change")
      database.pragma("user_version = 3")
      database.prepare("UPDATE CutoverState SET schemaDigest = ?, tag = ? WHERE slot = 1").run(
        schema, stateTag(options.key, options.identity, "active", schema, row.snapshotDigest, sqliteSchemaVersion)
      )
      for (const trigger of triggers) database.exec(trigger)
      state(database, options, "active")
      requireCutoverMaintenance(options.assertMaintenance)
    }).immediate()
  } finally {
    database.close()
  }
}

function image(database, options) {
  const row = state(database, options, "active")
  const contents = [row, readDestination(database)]
  const version = database.pragma("user_version", { simple: true })
  if (version >= 2)
    contents.push(database.prepare("SELECT * FROM WorkspaceImport ORDER BY projectId").all())
  if (version >= 3)
    contents.push(database.prepare("SELECT * FROM RunProfile ORDER BY id").all())
  return digest(contents)
}

export async function makeSqliteBackup(options, backupRoot) {
  requireCutoverMaintenance(options.assertMaintenance)
  const source = openActiveSqliteGeneration(options)
  try {
    const snapshot = image(source, options)
    const destination = { ...options, root: backupRoot }
    const outputPath = storagePath(destination, "new")
    await source.backup(outputPath)
    requireCutoverMaintenance(options.assertMaintenance)
    assert.equal(
      image(source, options),
      snapshot,
      "SQLite source changed during backup"
    )
    const copy = openActiveSqliteGeneration(destination)
    try {
      assert.equal(
        image(copy, options),
        snapshot,
        "SQLite backup parity failed"
      )
    } finally {
      copy.close()
    }
    return {
      snapshot,
      tag: mac(options.key, ["backup", options.identity.generation, snapshot]),
    }
  } finally {
    source.close()
  }
}

export async function restoreSqliteBackup(options, backupRoot, receipt) {
  requireCutoverMaintenance(options.assertMaintenance)
  assertPostgresRollbackBlocked(options)
  assert.match(receipt.snapshot, hexDigest)
  validateTag(
    receipt.tag,
    mac(options.key, ["backup", options.identity.generation, receipt.snapshot])
  )
  const source = openActiveSqliteGeneration({ ...options, root: backupRoot })
  try {
    assert.equal(
      image(source, options),
      receipt.snapshot,
      "SQLite backup does not match receipt"
    )
    const destination = storagePath(options, "new")
    await source.backup(destination)
    requireCutoverMaintenance(options.assertMaintenance)
    assertPostgresRollbackBlocked(options)
    const restored = openActiveSqliteGeneration(options)
    try {
      assert.equal(
        image(restored, options),
        receipt.snapshot,
        "restored SQLite parity failed"
      )
    } finally {
      restored.close()
    }
  } finally {
    source.close()
  }
}

function assertPostgresRollbackBlocked({
  identity,
  verifyPostgresRollbackBlocked,
}) {
  // The maintenance owner must verify a durable, generation-bound prohibition
  // in protected installation state outside the SQLite file and its backups.
  assert.equal(
    verifyPostgresRollbackBlocked?.(identity),
    true,
    "protected installation state must block PostgreSQL rollback before restore"
  )
}
