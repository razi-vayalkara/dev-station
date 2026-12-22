import assert from "node:assert/strict"
import { createInterface } from "node:readline"
import Database from "better-sqlite3"
import {
  databaseEndpoint,
  installedDatabasePoolConfig,
  INSTALLED_READINESS_QUERY,
  postgresClientConfig,
  verifyInstalledDatabaseIdentity,
} from "../lib/persistence/installed-database.ts"
import {
  initializeSqliteGeneration,
  makeSqliteBackup,
  migrateSqliteSchema,
  openActiveSqliteGeneration,
  publishSqliteGeneration,
  restoreSqliteBackup,
  stageSqliteGeneration,
  verifyStagedOrUnwrittenSqlite,
} from "../lib/persistence/sqlite-cutover.mjs"
import { verifyEnvironmentValue } from "../lib/persistence/environment-crypto.ts"
import { nativeBinding } from "../lib/persistence/sqlite-runtime.mjs"
import { exportInstalledSqliteSnapshot } from "../lib/persistence/sqlite-legacy-export.mjs"

class MaintenanceFailure extends Error {}

async function verifyLegacyKey(source, key) {
  const { rows } = await source.query(
    'SELECT "serviceId", environment, id, key, "encryptedValue" FROM "ServiceEnvironmentVariable"'
  )
  for (const row of rows) {
    try {
      verifyEnvironmentValue(row.serviceId, row.environment, row.id, row.key, row.encryptedValue, key)
    } catch {
      throw new MaintenanceFailure("SQLITE_LEGACY_KEY_MISMATCH")
    }
  }
}

async function migrate(input, options, checkpoint) {
  const { default: pg } = await import("pg")
  const { environment, username, password } = input
  const endpoint = databaseEndpoint({
    host: environment.DEVSTATION_DATABASE_HOST,
    port: Number(environment.DEVSTATION_DATABASE_PORT),
    database: environment.DEVSTATION_DATABASE_NAME,
    tls: environment.DEVSTATION_DATABASE_TLS,
    caFile: environment.DEVSTATION_DATABASE_CA_FILE,
  })
  const registered = installedDatabasePoolConfig(environment)
  assert.ok(registered)
  const admin = new pg.Client(
    postgresClientConfig(endpoint, username, password, "postgres")
  )
  const source = new pg.Client(registered)
  try {
    await admin.connect()
    await admin.query("SET synchronous_commit = on")
    const {
      rows: [cluster],
    } = await admin.query(
      "SELECT (pg_catalog.pg_control_system()).system_identifier::text AS id"
    )
    assert.equal(cluster.id, environment.DEVSTATION_DATABASE_CLUSTER)
    const oid = environment.DEVSTATION_DATABASE_OID
    const {
      rows: [lock],
    } = await admin.query(
      "SELECT pg_catalog.pg_try_advisory_lock(17195047, hashtext($1)) AS held",
      [oid]
    )
    if (!lock.held) throw new MaintenanceFailure("SQLITE_SOURCE_BUSY")

    const sourceStatus = async (allowedPid = null) => {
      const {
        rows: [status],
      } = await admin.query(
        `
        SELECT datallowconn,
          EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity
            WHERE datid = d.oid AND pid IS DISTINCT FROM $3::integer) AS occupied,
          EXISTS (SELECT 1 FROM pg_catalog.pg_prepared_xacts WHERE database = d.datname) AS prepared
        FROM pg_catalog.pg_database d WHERE oid = $1::oid AND datname = $2
      `,
        [oid, endpoint.database, allowedPid]
      )
      assert.ok(status)
      if (status.occupied || status.prepared)
        throw new MaintenanceFailure("SQLITE_EXTERNAL_WRITERS")
      return status.datallowconn
    }
    await checkpoint("fence")
    if (await sourceStatus()) {
      await source.connect()
      const {
        rows: [actual],
      } = await source.query(INSTALLED_READINESS_QUERY)
      verifyInstalledDatabaseIdentity(environment, actual)
      const {
        rows: [backend],
      } = await source.query("SELECT pg_backend_pid() AS pid")
      await sourceStatus(backend.pid)
      await verifyLegacyKey(source, options.key)
      // The guarded database name comes from the verified installed registration.
      // Closing connection admission leaves the owned export session available.
      await admin.query(
        'ALTER DATABASE "' + endpoint.database + '" ALLOW_CONNECTIONS false'
      )
      assert.equal(await sourceStatus(backend.pid), false)
      const { sourceFingerprint, snapshot } =
        await exportInstalledSqliteSnapshot(
          source,
          environment,
          options.assertMaintenance
        )
      assert.equal(sourceFingerprint, options.identity.sourceFingerprint)
      assert.equal(await sourceStatus(backend.pid), false)
      stageSqliteGeneration(options, snapshot)
    } else {
      // A repeat after retirement can finish a verified on-disk stage. A stage
      // interrupted before commit requires DBA recovery of the source.
      try {
        verifyStagedOrUnwrittenSqlite(options)
      } catch {
        throw new MaintenanceFailure("SQLITE_SOURCE_RETIRED_WITHOUT_STAGE")
      }
    }
    await source.end()
    assert.equal(await sourceStatus(), false)
    await checkpoint("close-rollback")
    publishSqliteGeneration(options)
    migrateSqliteSchema(options)
    assert.equal(await sourceStatus(), false)
    await checkpoint("verify-rollback")
    return { ok: true }
  } finally {
    await Promise.allSettled([source.end(), admin.end()])
  }
}

async function run(operation, input, checkpoint) {
  await checkpoint("fence")
  const options = {
    Database,
    nativeBinding,
    root: input.root,
    identity: input.identity,
    key: input.key,
    // The parent holds the maintenance and ownership handles through the
    // entire subprocess lifetime and pins and verifies the private directories.
    assertMaintenance: () => true,
    verifyPrivateStorage: (path) =>
      path === input.root || path === input.backupRoot,
  }
  switch (operation) {
    case "sqlite-init":
      initializeSqliteGeneration(options)
      await checkpoint("fence")
      return { ok: true }
    case "sqlite-legacy-check": {
      const { default: pg } = await import("pg")
      const config = installedDatabasePoolConfig(input.environment)
      assert.ok(config)
      const source = new pg.Client(config)
      try {
        await source.connect()
        const { rows: [identity] } = await source.query(INSTALLED_READINESS_QUERY)
        verifyInstalledDatabaseIdentity(input.environment, identity)
        await verifyLegacyKey(source, input.key)
      } finally {
        await source.end()
      }
      return { ok: true }
    }
    case "sqlite-migrate":
      return migrate(input, options, checkpoint)
    case "sqlite-upgrade":
      await checkpoint("verify-rollback")
      migrateSqliteSchema(options)
      await checkpoint("verify-rollback")
      return { ok: true }
    case "sqlite-verify":
      await checkpoint("verify-rollback")
      openActiveSqliteGeneration(options).close()
      return { ok: true }
    case "sqlite-backup": {
      await checkpoint("verify-rollback")
      const receipt = await makeSqliteBackup(options, input.backupRoot)
      await checkpoint("verify-rollback")
      return { ok: true, receipt }
    }
    case "sqlite-restore":
      await checkpoint("verify-rollback")
      await restoreSqliteBackup(
        {
          ...options,
          verifyPostgresRollbackBlocked: (binding) =>
            binding === options.identity,
        },
        input.backupRoot,
        input.receipt
      )
      migrateSqliteSchema(options)
      await checkpoint("verify-rollback")
      return { ok: true }
    default:
      throw new MaintenanceFailure("INVALID_OPERATION")
  }
}

const protocol = createInterface({ input: process.stdin, crlfDelay: Infinity })
const lines = protocol[Symbol.asyncIterator]()
const read = async () => {
  const { value, done } = await lines.next()
  assert.ok(!done && value.length < 64_000)
  return JSON.parse(value)
}
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n")
let sequence = 0
const checkpoint = async (action) => {
  const id = ++sequence
  send({ type: "checkpoint", id, state: { action } })
  assert.deepEqual(await read(), { type: "ack", id })
}
try {
  const { operation, input } = await read()
  const result = await run(operation, input, checkpoint)
  send({ type: "result", result })
} catch (error) {
  send({
    type: "result",
    result: {
      ok: false,
      code:
        error instanceof MaintenanceFailure
          ? error.message
          : "SQLITE_MAINTENANCE_FAILED",
    },
  })
} finally {
  protocol.close()
  process.stdin.pause()
}
