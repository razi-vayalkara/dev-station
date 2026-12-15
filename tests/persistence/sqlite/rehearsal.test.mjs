import assert from "node:assert/strict"
import { execFileSync, fork } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  existsSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import Database from "better-sqlite3"
import pg from "pg"
import { encryptEnvironmentValue } from "../../../lib/persistence/environment-crypto.ts"
import { normalizeWindowsProjectPath } from "../../../lib/persistence/paths.ts"
import {
  openActiveSqliteGeneration,
  publishSqliteGeneration,
  stageSqliteGeneration,
} from "../../../lib/persistence/sqlite-cutover.mjs"
import {
  createFixture,
  createPrivateFixture,
  openFixture,
  verifyPrivateFixture,
} from "./fixture.mjs"
import {
  exportSnapshot,
  importSnapshot,
  openRehearsal,
  readDestination,
} from "./rehearsal.mjs"

const launcher = fileURLToPath(
  new URL("../../../scripts/ci-postgresql.mjs", import.meta.url)
)
const migrations = new URL("../../../prisma/migrations/", import.meta.url)
const timestamp = "2026-12-01T13:14:15.678Z"
const updated = "2026-12-02T14:15:16.789Z"

function childEnv() {
  return {
    SystemRoot: process.env.SystemRoot,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
  }
}

async function seed(source, key, invalid) {
  for (const migration of readdirSync(migrations, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()) {
    await source.query(
      readFileSync(new URL(migration + "/migration.sql", migrations), "utf8")
    )
  }
  const projectId = randomUUID()
  const root = normalizeWindowsProjectPath("c:/DevStationRehearsal/Café/App/")
  for (const [id, name, base] of [
    [projectId, "Café project", root],
    [
      randomUUID(),
      "Empty project",
      normalizeWindowsProjectPath("D:/DevStationRehearsal/Empty"),
    ],
  ]) {
    await source.query(
      'INSERT INTO "Project" (id, name, description, "rootPath", "normalizedRootPath", "createdAt", "updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [
        id,
        name,
        id === projectId ? "Résumé" : null,
        base.rootPath,
        base.normalizedRootPath,
        timestamp,
        updated,
      ]
    )
  }
  const serviceId = randomUUID()
  for (const [id, name, strategy, port, variable, portArgs, revision] of [
    [
      serviceId,
      "Service A",
      "COMMAND_ARGUMENT",
      47000,
      null,
      ["--port", "{{port}}"],
      7,
    ],
    [
      randomUUID(),
      "Service B",
      "ENVIRONMENT_VARIABLE",
      65535,
      "APP_PORT",
      [],
      2,
    ],
    [randomUUID(), "Service C", "MONITOR_ONLY", null, null, [], 0],
  ]) {
    await source.query(
      `INSERT INTO "Service"
      (id, "projectId", name, category, "workingDirectory", executable, "arguments", "configuredPort", "portStrategy",
       "portEnvironmentVariable", "portArguments", "developmentRevision", "testingRevision", "createdAt", "updatedAt")
      VALUES ($1,$2,$3,'CUSTOM',$4,'node',$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        id,
        projectId,
        name,
        root.rootPath,
        id === serviceId
          ? ["--label", "café with spaces", 'a"b', "--label"]
          : [],
        port,
        strategy,
        variable,
        portArgs,
        revision,
        revision === 7 ? 11 : 0,
        timestamp,
        updated,
      ]
    )
  }
  for (const position of [2, 0]) {
    await source.query(
      'INSERT INTO "ServicePreCommand" (id, "serviceId", position, executable, "arguments") VALUES ($1,$2,$3,$4,$5)',
      [
        randomUUID(),
        serviceId,
        position,
        "node",
        invalid ? ["command", null] : ["command", String(position)],
      ]
    )
  }
  const original = process.env.DEVSTATION_ENV_ENCRYPTION_KEY
  process.env.DEVSTATION_ENV_ENCRYPTION_KEY = key
  try {
    for (const [environment, position, name, value] of [
      ["DEVELOPMENT", 1, "Other_Key", "other"],
      ["DEVELOPMENT", 0, "Fixture_Key", "café 🔒"],
      ["TESTING", 0, "Fixture_Key", "test-only"],
    ]) {
      const id = randomUUID()
      await source.query(
        `INSERT INTO "ServiceEnvironmentVariable"
        (id, "serviceId", environment, key, "normalizedKey", "encryptedValue", locked, sensitive, position, "createdAt", "updatedAt")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          id,
          serviceId,
          environment,
          name,
          name.toUpperCase(),
          encryptEnvironmentValue(serviceId, environment, id, name, value),
          position === 0,
          environment === "DEVELOPMENT",
          position,
          timestamp,
          updated,
        ]
      )
    }
  } finally {
    if (original === undefined) delete process.env.DEVSTATION_ENV_ENCRYPTION_KEY
    else process.env.DEVSTATION_ENV_ENCRYPTION_KEY = original
  }
}

async function withSource(fixture, key, invalid, run) {
  const file = join(fixture.root, "postgres.env")
  writeFileSync(file, "", { flag: "wx" })
  const env = {
    ...childEnv(),
    PGBIN: process.env.PGBIN,
    CI_POSTGRES_MAJOR: process.env.CI_POSTGRES_MAJOR,
    RUNNER_TEMP: fixture.root,
    GITHUB_ENV: file,
  }
  const command = (action) =>
    execFileSync(process.execPath, [launcher, action], { env, timeout: 45000 })
  let source
  let sourceUrl
  try {
    try {
      command("start")
    } finally {
      const settings = Object.fromEntries(
        readFileSync(file, "utf8")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const equals = line.indexOf("=")
            return [line.slice(0, equals), line.slice(equals + 1)]
          })
      )
      env.CI_POSTGRES_DIR = settings.CI_POSTGRES_DIR
      unlinkSync(file)
      if (settings.TEST_DATABASE_URL) {
        const url = new URL(settings.TEST_DATABASE_URL)
        assert.equal(url.hostname, "127.0.0.1")
        assert.equal(url.pathname, "/devstation_test")
        assert.ok(
          url.port && env.CI_POSTGRES_DIR,
          "missing disposable database identity"
        )
        sourceUrl = url.href
        source = new pg.Client({
          connectionString: sourceUrl,
          connectionTimeoutMillis: 5000,
          statement_timeout: 10000,
        })
      }
    }
    assert.ok(source, "disposable source was not provisioned")
    await source.connect()
    await seed(source, key, invalid)
    await source.end()
    source = undefined
    // Open fresh, independent PostgreSQL sessions only while exporting or auditing.
    const read = async (callback) => {
      const client = new pg.Client({
        connectionString: sourceUrl,
        connectionTimeoutMillis: 5000,
        statement_timeout: 10000,
      })
      try {
        await client.connect()
        return await callback(client)
      } finally {
        await client.end()
      }
    }
    await run(read)
  } finally {
    try {
      if (source) await source.end()
    } finally {
      command("stop")
    }
  }
}

function assertEmpty(database) {
  assert.deepEqual(
    Object.values(readDestination(database)).map((rows) => rows.length),
    [0, 0, 0, 0]
  )
}

async function interrupt(fixture, snapshot, key) {
  verifyPrivateFixture(fixture.id)
  const worker = fileURLToPath(
    new URL("./rehearsal-interrupt.mjs", import.meta.url)
  )
  const child = fork(worker, [], {
    env: childEnv(),
    execArgv: ["--experimental-transform-types"],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    timeout: 15000,
    windowsHide: true,
  })
  const exited = once(child, "exit")
  const checkpoint = join(fixture.root, "interrupt-ready")
  try {
    child.send({ id: fixture.id, snapshot, key })
    const deadline = performance.now() + 14000
    while (!existsSync(checkpoint)) {
      assert.ok(
        child.exitCode === null &&
          child.signalCode === null &&
          performance.now() < deadline,
        "import did not reach the interruption checkpoint"
      )
      await delay(25)
    }
    assert.equal(readFileSync(checkpoint, "utf8"), "Service")
    assert.ok(child.kill(), "could not terminate the owned import")
    assert.deepEqual(await exited, [null, "SIGTERM"])
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
  }
}

test(
  "offline rehearsal imports all records, recovers a backup, and leaves the source unchanged",
  { timeout: 90000 },
  async (context) => {
    const fixture = createFixture(context, "wal")
    const key = randomBytes(32).toString("base64")
    await withSource(fixture, key, false, async (read) => {
      const snapshot = JSON.parse(JSON.stringify(await read(exportSnapshot)))
      assert.deepEqual(
        Object.values(snapshot).map((rows) => rows.length),
        [2, 3, 2, 3]
      )

      await interrupt(fixture, snapshot, key)
      const destination = openRehearsal(fixture.id)
      try {
        assertEmpty(destination)
        assert.equal(
          destination.pragma("integrity_check", { simple: true }),
          "ok"
        )

        const invalid = structuredClone(snapshot)
        invalid.ServicePreCommand[0].serviceId = randomUUID()
        assert.throws(() => importSnapshot(destination, invalid, key), {
          code: "SQLITE_CONSTRAINT_FOREIGNKEY",
        })
        assertEmpty(destination)
        assert.throws(
          () =>
            importSnapshot(
              destination,
              snapshot,
              randomBytes(32).toString("base64")
            ),
          /cannot decrypt/
        )
        assertEmpty(destination)

        const blocker = openRehearsal(fixture.id)
        try {
          blocker.exec("BEGIN IMMEDIATE")
          const started = performance.now()
          assert.throws(() => importSnapshot(destination, snapshot, key), {
            code: "SQLITE_BUSY",
          })
          assert.ok(performance.now() - started <= 1500, "unbounded busy wait")
          assertEmpty(destination)
          blocker.exec("ROLLBACK")
        } finally {
          blocker.close()
        }

        importSnapshot(destination, snapshot, key)
        assert.deepEqual(readDestination(destination), snapshot)
        const client = openFixture(fixture.id)
        try {
          await client.$executeRaw`PRAGMA synchronous = FULL`
          for (const [pragma, expected] of [
            [client.$queryRaw`PRAGMA journal_mode`, "wal"],
            [client.$queryRaw`PRAGMA synchronous`, "2"],
            [client.$queryRaw`PRAGMA foreign_keys`, "1"],
            [client.$queryRaw`PRAGMA busy_timeout`, "100"],
          ]) {
            const [row] = await pragma
            assert.equal(String(Object.values(row)[0]), expected)
          }
          const orderBy = { id: "asc" }
          const viaPrisma = {
            Project: await client.project.findMany({ orderBy }),
            Service: await client.service.findMany({ orderBy }),
            ServicePreCommand: await client.servicePreCommand.findMany({
              orderBy,
            }),
            ServiceEnvironmentVariable:
              await client.serviceEnvironmentVariable.findMany({ orderBy }),
          }
          assert.deepEqual(JSON.parse(JSON.stringify(viaPrisma)), snapshot)
        } finally {
          await client.$disconnect()
        }
        assert.throws(
          () => importSnapshot(destination, snapshot, key),
          /destination is not empty/
        )
        assert.deepEqual(readDestination(destination), snapshot)

        await destination.backup(join(fixture.root, "backup.sqlite"))
        destination
          .prepare('UPDATE "Project" SET name = ?')
          .run("Simulated post-cutover write")
        assert.notDeepEqual(readDestination(destination), snapshot)
        const backup = openRehearsal(fixture.id, "backup.sqlite")
        const restored = createFixture(context, "wal")
        try {
          await backup.backup(restored.path)
        } finally {
          backup.close()
        }
        const restoredDatabase = openRehearsal(restored.id)
        try {
          assert.equal(
            restoredDatabase.pragma("integrity_check", { simple: true }),
            "ok"
          )
          assert.deepEqual(restoredDatabase.pragma("foreign_key_check"), [])
          assert.deepEqual(readDestination(restoredDatabase), snapshot)
        } finally {
          restoredDatabase.close()
        }
      } finally {
        destination.close()
      }
      assert.deepEqual(await read(exportSnapshot), snapshot)

      const cutover = createPrivateFixture(context)
      const options = {
        Database,
        root: cutover.root,
        identity: {
          installation: randomUUID(),
          generation: randomUUID(),
          sourceFingerprint: "a".repeat(64),
        },
        key,
        assertMaintenance: () => true,
        verifyPrivateStorage: (root) => {
          assert.equal(root, cutover.root)
          verifyPrivateFixture(cutover.id)
          return true
        },
      }
      stageSqliteGeneration(options, snapshot)
      publishSqliteGeneration(options)
      const active = openActiveSqliteGeneration(options)
      try {
        assert.deepEqual(readDestination(active), snapshot)
        assert.equal(
          active
            .prepare("SELECT firstApplicationWrite FROM CutoverState")
            .pluck()
            .get(),
          null
        )
      } finally {
        active.close()
      }
    })
  }
)

test(
  "export rejects PostgreSQL arrays with null elements without altering source or destination",
  { timeout: 90000 },
  async (context) => {
    const fixture = createFixture(context, "wal")
    await withSource(
      fixture,
      randomBytes(32).toString("base64"),
      true,
      async (read) => {
        const rows = async (source) =>
          (
            await source.query(
              'SELECT id, "arguments" FROM "ServicePreCommand" ORDER BY id'
            )
          ).rows
        const before = await read(rows)
        assert.equal(before.length, 2)
        assert.deepEqual(before[0].arguments, ["command", null])
        await assert.rejects(read(exportSnapshot), /invalid argument array/)
        assert.deepEqual(await read(rows), before)
        const destination = openRehearsal(fixture.id)
        try {
          assertEmpty(destination)
        } finally {
          destination.close()
        }
      }
    )
  }
)
