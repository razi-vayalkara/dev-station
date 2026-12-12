import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import Database from "better-sqlite3"
import {
  makeSqliteBackup,
  migrateSqliteSchema,
  openActiveSqliteGeneration,
  publishSqliteGeneration,
  restoreSqliteBackup,
  stageSqliteGeneration,
} from "../../../lib/persistence/sqlite-cutover.mjs"
import { exportInstalledSqliteSnapshot } from "../../../lib/persistence/sqlite-legacy-export.mjs"
import {
  INSTALLED_READINESS_QUERY,
  roleNames,
} from "../../../lib/persistence/installed-database.ts"
import { createPrivateFixture, verifyPrivateFixture } from "./fixture.mjs"

const timestamp = "2026-12-01T13:14:15.678Z"

function optionsFor(context, existing) {
  const fixture = createPrivateFixture(context)
  return {
    Database,
    root: fixture.root,
    identity: existing?.identity ?? {
      generation: randomUUID(),
      installation: randomUUID(),
      sourceFingerprint: "a".repeat(64),
    },
    key: existing?.key ?? randomBytes(32).toString("base64"),
    assertMaintenance: () => true,
    verifyPrivateStorage: (root) => {
      assert.equal(root, fixture.root)
      verifyPrivateFixture(fixture.id)
      return true
    },
  }
}

function backupLocations(context, options) {
  const backup = optionsFor(context, options)
  const restored = optionsFor(context, options)
  // Each private root is verified by the same maintenance owner.
  const verifyPrivateStorage = (root) => {
    const owner = [options, backup, restored].find(
      (candidate) => candidate.root === root
    )
    assert.ok(owner)
    return owner.verifyPrivateStorage(root)
  }
  return {
    source: { ...options, verifyPrivateStorage },
    target: { ...restored, verifyPrivateStorage },
    backupRoot: backup.root,
  }
}

function sample() {
  return {
    Project: [
      {
        id: randomUUID(),
        name: "Imported",
        description: "Café",
        rootPath: "C:\\Fixture\\Project",
        normalizedRootPath: "c:\\fixture\\project",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ],
    Service: [],
    ServicePreCommand: [],
    ServiceEnvironmentVariable: [],
  }
}

function firstWrite(database) {
  return database
    .prepare("SELECT firstApplicationWrite FROM CutoverState")
    .pluck()
    .get()
}

test("reopens a verified stage, requires maintenance, and fails closed on startup", (context) => {
  const options = optionsFor(context)
  const data = sample()
  const path = join(options.root, options.identity.generation + ".sqlite")
  const unfenced = { ...options, assertMaintenance: () => false }
  assert.throws(() => stageSqliteGeneration(unfenced, data), /writer shutdown/)
  assert.throws(
    () => openActiveSqliteGeneration(options),
    /unexpected SQLite storage object/
  )
  assert.equal(existsSync(path), false)

  const invalid = structuredClone(data)
  invalid.Project[0].normalizedRootPath = "wrong"
  assert.throws(
    () => stageSqliteGeneration(options, invalid),
    /invalid normalized project path/
  )
  const receipt = stageSqliteGeneration(options, data)
  assert.equal(stageSqliteGeneration(options, data), receipt)
  const different = structuredClone(data)
  different.Project[0].name = "Different snapshot"
  assert.throws(
    () => stageSqliteGeneration(options, different),
    /different snapshot/
  )
  assert.throws(() => openActiveSqliteGeneration(options), /phase mismatch/)
  assert.throws(() => publishSqliteGeneration(unfenced), /writer shutdown/)

  const staged = new Database(path, { fileMustExist: true })
  try {
    assert.throws(
      () => staged.exec("UPDATE \"Project\" SET name = 'Unexpected'"),
      /not active/
    )
    assert.equal(firstWrite(staged), null)
  } finally {
    staged.close()
  }

  publishSqliteGeneration(options)
  publishSqliteGeneration(options)
  const wrongSource = {
    ...options,
    identity: { ...options.identity, sourceFingerprint: "b".repeat(64) },
  }
  assert.throws(
    () => openActiveSqliteGeneration(wrongSource),
    /identity or phase mismatch/
  )
  assert.throws(
    () =>
      openActiveSqliteGeneration({
        ...options,
        key: randomBytes(32).toString("base64"),
      }),
    /key or metadata mismatch/
  )
  const active = openActiveSqliteGeneration(options)
  try {
    assert.equal(firstWrite(active), null)
    assert.equal(
      active.prepare('SELECT name FROM "Project"').pluck().get(),
      "Imported"
    )
  } finally {
    active.close()
  }

  const corrupt = optionsFor(context)
  const corruptFile = join(
    corrupt.root,
    corrupt.identity.generation + ".sqlite"
  )
  writeFileSync(corruptFile, "not a database", { flag: "wx" })
  assert.throws(() => openActiveSqliteGeneration(corrupt), /not a database/i)
  assert.equal(readFileSync(corruptFile, "utf8"), "not a database")
})

test("commits the write marker atomically and restores a verified backup to a separate file", async (context) => {
  const options = optionsFor(context)
  stageSqliteGeneration(options, sample())
  publishSqliteGeneration(options)
  const writer = openActiveSqliteGeneration(options)
  const observer = openActiveSqliteGeneration(options)
  let marker
  try {
    assert.deepEqual(
      ["journal_mode", "synchronous", "foreign_keys", "busy_timeout"].map(
        (pragma) => writer.pragma(pragma, { simple: true })
      ),
      ["wal", 2, 1, 100]
    )
    writer.exec("BEGIN IMMEDIATE; UPDATE \"Project\" SET name = 'Aborted'")
    assert.match(firstWrite(writer), /^\d{4}-\d\d-\d\dT/)
    assert.equal(firstWrite(observer), null)
    const started = performance.now()
    assert.throws(
      () => observer.exec("UPDATE \"Project\" SET name = 'Competing'"),
      { code: "SQLITE_BUSY" }
    )
    assert.ok(
      performance.now() - started < 1500,
      "contention exceeded its bounded budget"
    )
    writer.exec("ROLLBACK")
    assert.equal(firstWrite(writer), null)

    observer
      .transaction(() =>
        observer.exec("UPDATE \"Project\" SET name = 'Committed'")
      )
      .immediate()
    marker = firstWrite(writer)
    assert.equal(new Date(marker).toISOString(), marker)
    assert.throws(
      () => writer.exec("UPDATE CutoverState SET firstApplicationWrite = NULL"),
      /cannot be reset/
    )
  } finally {
    observer.close()
    writer.close()
  }

  const { source, target, backupRoot } = backupLocations(context, options)
  target.verifyPostgresRollbackBlocked = (identity) =>
    identity === options.identity
  const receipt = await makeSqliteBackup(source, backupRoot)
  await assert.rejects(
    restoreSqliteBackup(target, backupRoot, {
      ...receipt,
      snapshot: "0".repeat(64),
    }),
    /key or metadata mismatch/
  )
  const current = openActiveSqliteGeneration(source)
  try {
    current.exec("UPDATE \"Project\" SET name = 'After backup'")
    assert.equal(firstWrite(current), marker)
  } finally {
    current.close()
  }
  await restoreSqliteBackup(target, backupRoot, receipt)
  const recovered = openActiveSqliteGeneration(target)
  try {
    assert.equal(firstWrite(recovered), marker)
    assert.equal(
      recovered.prepare('SELECT name FROM "Project"').pluck().get(),
      "Committed"
    )
  } finally {
    recovered.close()
  }
  await assert.rejects(restoreSqliteBackup(target, backupRoot, receipt), {
    code: "EEXIST",
  })
})

test("restoring a pre-write backup after committed writes requires an independent rollback block", async (context) => {
  const options = optionsFor(context)
  const { source, target, backupRoot } = backupLocations(context, options)
  stageSqliteGeneration(source, sample())
  publishSqliteGeneration(source)
  const receipt = await makeSqliteBackup(source, backupRoot)

  const database = openActiveSqliteGeneration(source)
  try {
    assert.equal(firstWrite(database), null)
    database.exec("UPDATE \"Project\" SET name = 'Committed after backup'")
    assert.match(firstWrite(database), /^\d{4}-\d\d-\d\dT/)
  } finally {
    database.close()
  }

  const restoredPath = join(target.root, target.identity.generation + ".sqlite")
  const error = /protected installation state must block PostgreSQL rollback/
  await assert.rejects(restoreSqliteBackup(target, backupRoot, receipt), error)
  const protectedState = {
    ...options.identity,
    generation: randomUUID(),
    postgresRollbackBlocked: true,
  }
  const fencedTarget = {
    ...target,
    verifyPostgresRollbackBlocked: (identity) =>
      protectedState.postgresRollbackBlocked &&
      protectedState.installation === identity.installation &&
      protectedState.generation === identity.generation &&
      protectedState.sourceFingerprint === identity.sourceFingerprint,
  }
  await assert.rejects(
    restoreSqliteBackup(fencedTarget, backupRoot, receipt),
    error
  )
  assert.equal(existsSync(restoredPath), false)

  protectedState.generation = options.identity.generation
  await restoreSqliteBackup(fencedTarget, backupRoot, receipt)
  const recovered = openActiveSqliteGeneration(target)
  try {
    assert.equal(firstWrite(recovered), null)
    assert.equal(
      recovered.prepare('SELECT name FROM "Project"').pluck().get(),
      "Imported"
    )
    assert.equal(
      fencedTarget.verifyPostgresRollbackBlocked(target.identity),
      true
    )
  } finally {
    recovered.close()
  }
})

test("legacy export verifies the installed identity within a read-only transaction", async () => {
  const installation = randomUUID()
  const role = roleNames(installation).runtime
  const env = {
    DEVSTATION_DATABASE_INSTALLATION_ID: installation,
    DEVSTATION_DATABASE_HOST: "127.0.0.1",
    DEVSTATION_DATABASE_NAME: "devstation",
    DEVSTATION_DATABASE_PORT: "5432",
    DEVSTATION_DATABASE_TLS: "disable",
    DEVSTATION_DATABASE_CLUSTER: "123",
    DEVSTATION_DATABASE_OID: "45",
  }
  const statements = []
  let wrongIdentity = false
  const pg = {
    async query(sql) {
      statements.push(sql)
      if (sql.startsWith("SELECT current_database"))
        return { rows: [{ name: "devstation", readonly: "on" }] }
      if (sql === INSTALLED_READINESS_QUERY)
        return {
          rows: [
            {
              name: "devstation",
              login: role,
              role,
              cluster: "123",
              oid: wrongIdentity ? "46" : "45",
              marker: `DevStation installation v1: ${installation}`,
              version: 180003,
              address: "127.0.0.1",
              port: 5432,
              tls: false,
            },
          ],
        }
      return { rows: [] }
    },
  }
  await assert.rejects(
    exportInstalledSqliteSnapshot(pg, env, () => false),
    /writer shutdown/
  )
  assert.deepEqual(statements, [])
  const result = await exportInstalledSqliteSnapshot(pg, env, () => true)
  assert.match(result.sourceFingerprint, /^[0-9a-f]{64}$/)
  assert.deepEqual(
    Object.values(result.snapshot).map((rows) => rows.length),
    [0, 0, 0, 0]
  )
  assert.equal(statements[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
  assert.equal(statements.at(-1), "COMMIT")

  statements.length = 0
  wrongIdentity = true
  await assert.rejects(
    exportInstalledSqliteSnapshot(pg, env, () => true),
    /identity mismatch/
  )
  assert.deepEqual(statements, [
    "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    "SELECT current_database() AS name, current_setting('transaction_read_only') AS readonly",
    INSTALLED_READINESS_QUERY,
    "ROLLBACK",
  ])
})

test("adopts the SQLite schema version atomically and preserves existing writes", (context) => {
  const options = optionsFor(context)
  stageSqliteGeneration(options, sample())
  publishSqliteGeneration(options)
  const read = () => {
    const database = openActiveSqliteGeneration(options)
    try {
      const version = database.pragma("user_version", { simple: true })
      return { version, write: firstWrite(database), name: database.prepare("SELECT name FROM Project").pluck().get() }
    } finally {
      database.close()
    }
  }
  const initial = openActiveSqliteGeneration(options)
  try {
    initial.prepare("UPDATE Project SET name = ?").run("Retained data")
  } finally {
    initial.close()
  }
  const original = read()
  assert.equal(original.version, 0)
  assert.ok(original.write)
  let checkpoints = 0
  assert.throws(() => migrateSqliteSchema({
    ...options,
    assertMaintenance: () => ++checkpoints < 3,
  }), /writer shutdown/)
  assert.deepEqual(read(), original)
  migrateSqliteSchema(options)
  migrateSqliteSchema(options)
  assert.deepEqual(read(), { ...original, version: 1 })
})
