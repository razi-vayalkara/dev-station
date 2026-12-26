import assert from "node:assert/strict"
import { execFileSync, fork } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import Database from "better-sqlite3"
import { environmentProfileSaveSchema } from "../../../lib/contracts/service-environments.ts"
import {
  newPreCommandsSchema,
  serviceCreateSchema,
  serviceIdSchema,
} from "../../../lib/contracts/services.ts"
import {
  decryptEnvironmentValue,
  encryptEnvironmentValue,
} from "../../../lib/persistence/environment-crypto.ts"
import { normalizeWindowsProjectPath } from "../../../lib/persistence/paths.ts"
import { nodeRelease } from "../../../scripts/windows-package-runtime.mjs"
import {
  createFixture,
  createPrivateFixture,
  openFixture,
  replaceCommands,
  saveEnvironment,
  verifyPrivateFixture,
} from "./fixture.mjs"

const keyName = "DEVSTATION_ENV_ENCRYPTION_KEY"
const testKey = randomBytes(32).toString("base64")
const originalKey = process.env[keyName]

before(() => {
  const lock = JSON.parse(
    readFileSync(new URL("./package-lock.json", import.meta.url), "utf8")
  )
  assert.ok(
    Object.entries(lock.packages).every(
      ([path, entry]) =>
        (path === "" || path.startsWith("node_modules/")) && !entry.link
    ),
    "the fixture lock must exclude linked application packages"
  )
  assert.equal(process.platform, nodeRelease.platform)
  assert.equal(process.arch, nodeRelease.architecture)
  assert.equal(process.version, `v${nodeRelease.version}`)
  assert.equal(
    createHash("sha256").update(readFileSync(process.execPath)).digest("hex"),
    nodeRelease.executableSha256
  )
  process.env[keyName] = testKey
})

after(() => {
  if (originalKey === undefined) delete process.env[keyName]
  else process.env[keyName] = originalKey
})

const name = "Fixture Project"
const projectPath = normalizeWindowsProjectPath(
  "c:/DevStationFixture/app/tmp/../service/"
)
const orderedArguments = ["--label", "café with spaces", 'a"b', "--label"]
const instant = new Date("2026-12-01T13:14:15.678Z")

async function seed(database) {
  const project = await database.project.create({
    data: { name, ...projectPath, updatedAt: instant },
  })
  const input = serviceCreateSchema.parse({
    name: "Fixture service",
    category: "CUSTOM",
    workingDirectory: project.rootPath,
    executable: "node",
    arguments: orderedArguments,
    configuredPort: 47000,
    portStrategy: "COMMAND_ARGUMENT",
    portArguments: ["--port", "{{port}}"],
  })
  const { preCommands, ...fields } = input
  assert.deepEqual(preCommands, [])
  const service = await database.service.create({
    data: { projectId: project.id, ...fields },
  })
  return { project, service }
}

function commandsFor(tag) {
  return newPreCommandsSchema
    .parse([
      { executable: "node", arguments: [`${tag}-first`, ...orderedArguments] },
      { executable: "node", arguments: [`${tag}-second`] },
    ])
    .map((command, position) => ({ ...command, position }))
}

function environmentRows(serviceId, tag) {
  const { rows } = environmentProfileSaveSchema.parse({
    revision: 0,
    rows: [
      { key: "Fixture_Value", value: tag, locked: false, sensitive: true },
      {
        key: "Fixture_Other",
        value: "second",
        locked: false,
        sensitive: false,
      },
    ],
  })
  return rows.map(({ value, key, ...row }, position) => {
    const id = randomUUID()
    const environment = "DEVELOPMENT"
    return {
      ...row,
      id,
      key,
      environment,
      serviceId,
      position,
      normalizedKey: key.toUpperCase(),
      encryptedValue: encryptEnvironmentValue(
        serviceId,
        environment,
        id,
        key,
        value
      ),
    }
  })
}

async function competingWriters(fixture, requests) {
  const script = fileURLToPath(new URL("./writer.mjs", import.meta.url))
  const children = requests.map(() => {
    const child = fork(script, [fixture.id], {
      execArgv: ["--experimental-transform-types"],
      timeout: 15000,
      silent: true,
      windowsHide: true,
    })
    return { child, exit: once(child, "exit") }
  })
  const nextMessage = ({ child, exit }) =>
    Promise.race([
      once(child, "message").then(([message]) => message),
      exit.then(([code]) => {
        throw new Error(`SQLite writer exited before reporting (${code})`)
      }),
    ])
  try {
    assert.deepEqual(await Promise.all(children.map(nextMessage)), [
      "ready",
      "ready",
    ])
    const results = children.map(nextMessage)
    children.forEach(({ child }, index) => child.send(requests[index]))
    return await Promise.all(results)
  } finally {
    try {
      await Promise.all(
        children.map(async ({ exit }) =>
          assert.deepEqual(await exit, [0, null])
        )
      )
    } finally {
      for (const { child } of children)
        if (child.exitCode === null && child.signalCode === null) child.kill()
    }
  }
}

test("Prisma schema preserves persistence contracts and SQL constraints", async (context) => {
  const fixture = createFixture(context, "delete")
  const database = openFixture(fixture.id)
  const raw = new Database(fixture.path, { fileMustExist: true })
  try {
    assert.equal(
      Number((await database.$queryRaw`PRAGMA foreign_keys`)[0].foreign_keys),
      1
    )
    const { project, service } = await seed(database)
    serviceIdSchema.parse(project.id)
    serviceIdSchema.parse(service.id)
    assert.equal(project.updatedAt.toISOString(), instant.toISOString())
    const created = raw.prepare('SELECT createdAt FROM "Project"').pluck().get()
    assert.match(created, /\.\d{3}(?:Z|\+00:00)$/)
    assert.equal(
      new Date(created).toISOString(),
      project.createdAt.toISOString()
    )
    assert.deepEqual(
      (await database.service.findUniqueOrThrow({ where: { id: service.id } }))
        .arguments,
      orderedArguments
    )
    assert.deepEqual(service.portArguments, ["--port", "{{port}}"])
    assert.equal(
      project.normalizedRootPath,
      normalizeWindowsProjectPath(project.rootPath.toUpperCase())
        .normalizedRootPath
    )
    await assert.rejects(
      database.project.create({ data: { name, ...projectPath } }),
      { code: "P2002" }
    )
    assert.throws(
      () => raw.prepare('UPDATE "Service" SET projectId = ?').run(randomUUID()),
      { code: "SQLITE_CONSTRAINT_FOREIGNKEY" }
    )
    for (const statement of [
      "UPDATE \"Project\" SET id = 'not-a-uuid'",
      'UPDATE "Project" SET name = char(9, 10)',
      'UPDATE "Service" SET "arguments" = \'{}\'',
      'UPDATE "Service" SET "configuredPort" = 0',
      'UPDATE "Service" SET "configuredPort" = 12.5',
      'UPDATE "Service" SET "portStrategy" = \'MONITOR_ONLY\'',
      'UPDATE "Service" SET "category" = \'UNKNOWN\'',
    ])
      assert.throws(() => raw.exec(statement), {
        code: "SQLITE_CONSTRAINT_CHECK",
      })
    assert.throws(
      () => raw.exec('UPDATE "Service" SET "arguments" = \'[42]\''),
      { code: "SQLITE_CONSTRAINT_TRIGGER" }
    )

    await replaceCommands(database, service.id, commandsFor("original"))
    const rows = environmentRows(service.id, "original")
    assert.equal(await saveEnvironment(database, service.id, 0, rows), true)
    const stored = await database.serviceEnvironmentVariable.findMany({
      orderBy: { position: "asc" },
    })
    assert.deepEqual(
      stored.map(({ id, encryptedValue }) => ({ id, encryptedValue })),
      rows.map(({ id, encryptedValue }) => ({ id, encryptedValue }))
    )
    assert.equal(
      decryptEnvironmentValue(
        service.id,
        "DEVELOPMENT",
        rows[0].id,
        rows[0].key,
        stored[0].encryptedValue
      ),
      "original"
    )
    assert.throws(() =>
      decryptEnvironmentValue(
        service.id,
        "TESTING",
        rows[0].id,
        rows[0].key,
        stored[0].encryptedValue
      )
    )
    assert.throws(
      () =>
        raw.exec(
          "UPDATE \"ServiceEnvironmentVariable\" SET normalizedKey = 'wrong'"
        ),
      { code: "SQLITE_CONSTRAINT_CHECK" }
    )
    assert.throws(
      () => raw.exec('UPDATE "ServicePreCommand" SET position = 12'),
      { code: "SQLITE_CONSTRAINT_CHECK" }
    )

    await database.project.delete({ where: { id: project.id } })
    for (const model of [
      database.service,
      database.servicePreCommand,
      database.serviceEnvironmentVariable,
    ])
      assert.equal(await model.count(), 0)
    assert.deepEqual(raw.pragma("foreign_key_check"), [])
  } finally {
    raw.close()
    await database.$disconnect()
  }
})

for (const mode of ["delete", "wal"]) {
  test(`${mode}: concurrent replacement, stale revision and rollback`, async (context) => {
    const fixture = createFixture(context, mode)
    const database = openFixture(fixture.id)
    try {
      const { service } = await seed(database)
      const serviceId = service.id
      assert.deepEqual(
        await competingWriters(fixture, [
          { serviceId, commands: commandsFor("left") },
          { serviceId, commands: commandsFor("right") },
        ]),
        [{ applied: true }, { applied: true }]
      )
      const snapshot = () =>
        database.servicePreCommand.findMany({
          where: { serviceId },
          orderBy: { position: "asc" },
        })
      const before = await snapshot()
      const winner = before[0].arguments[0].split("-")[0]
      assert.deepEqual(
        before.map(({ arguments: args }) => args[0]),
        [`${winner}-first`, `${winner}-second`]
      )
      await assert.rejects(
        replaceCommands(database, serviceId, [
          commandsFor("rollback")[0],
          commandsFor("rollback")[0],
        ]),
        { code: "P2002" }
      )
      assert.deepEqual(await snapshot(), before)
      const retained = before[1]
      await replaceCommands(database, serviceId, [
        { ...commandsFor("retained")[0], id: retained.id },
      ])
      assert.equal((await snapshot())[0].id, retained.id)
      const unrelated = await database.service.create({
        data: {
          projectId: service.projectId,
          name: "Other",
          category: "CUSTOM",
          workingDirectory: ".",
          executable: "node",
        },
      })
      await assert.rejects(
        replaceCommands(database, unrelated.id, [
          { ...commandsFor("foreign")[0], id: retained.id },
        ]),
        /another service/
      )
      assert.equal((await snapshot())[0].id, retained.id)

      const candidates = [
        environmentRows(serviceId, "left"),
        environmentRows(serviceId, "right"),
      ]
      const results = await competingWriters(
        fixture,
        candidates.map((rows) => ({ serviceId, rows }))
      )
      assert.deepEqual(results.map(({ applied }) => applied).sort(), [
        false,
        true,
      ])
      const winningRows =
        candidates[results.findIndex(({ applied }) => applied)]
      const stored = await database.serviceEnvironmentVariable.findMany({
        where: { serviceId },
        orderBy: { position: "asc" },
      })
      assert.deepEqual(
        stored.map(({ encryptedValue }) => encryptedValue),
        winningRows.map(({ encryptedValue }) => encryptedValue)
      )
      assert.equal(await saveEnvironment(database, serviceId, 0, []), false)
      await assert.rejects(
        saveEnvironment(database, serviceId, 1, [
          winningRows[0],
          winningRows[0],
        ]),
        { code: "P2002" }
      )
      const after = await database.service.findUniqueOrThrow({
        where: { id: serviceId },
      })
      assert.equal(after.developmentRevision, 1)
      assert.equal(after.testingRevision, 0)
      assert.deepEqual(
        await database.serviceEnvironmentVariable.findMany({
          where: { serviceId },
          orderBy: { position: "asc" },
        }),
        stored
      )
    } finally {
      await database.$disconnect()
    }
  })

  test(`${mode}: bounded contention, snapshot behavior, ACL and online restore`, async (context) => {
    const fixture = createFixture(context, mode)
    const database = openFixture(fixture.id)
    const writer = new Database(fixture.path, {
      timeout: 80,
      fileMustExist: true,
    })
    const reader = new Database(fixture.path, {
      timeout: 80,
      fileMustExist: true,
    })
    const contender = new Database(fixture.path, {
      timeout: 80,
      fileMustExist: true,
    })
    try {
      const { service } = await seed(database)
      const rows = environmentRows(service.id, "backup-value")
      await saveEnvironment(database, service.id, 0, rows)
      const readName = () =>
        reader.prepare('SELECT name FROM "Project"').pluck().get()
      reader.exec("BEGIN")
      assert.equal(readName(), name)
      writer.exec("BEGIN IMMEDIATE; UPDATE \"Project\" SET name = 'Committed'")
      assert.equal(readName(), name)
      const sidecars = mode === "wal" ? ["-wal", "-shm"] : ["-journal"]
      for (const suffix of sidecars)
        assert.ok(existsSync(fixture.path + suffix), `expected ${suffix}`)
      verifyPrivateFixture(fixture.id)

      const start = performance.now()
      assert.throws(() => contender.exec("BEGIN IMMEDIATE"), {
        code: "SQLITE_BUSY",
      })
      const busyMs = Math.round(performance.now() - start)
      assert.ok(busyMs <= 1500, `writer lock timeout was ${busyMs} ms`)
      const adapterStart = performance.now()
      await assert.rejects(
        database.$executeRaw`UPDATE "Project" SET name = name`,
        { code: "P2010", message: /SQLITE_BUSY/ }
      )
      assert.ok(
        performance.now() - adapterStart <= 1500,
        "Prisma writer timeout was unbounded"
      )
      if (mode === "delete") {
        assert.throws(() => writer.exec("COMMIT"), { code: "SQLITE_BUSY" })
        reader.exec("COMMIT")
        writer.exec("COMMIT")
      } else {
        writer.exec("COMMIT")
        assert.equal(readName(), name)
        reader.exec("COMMIT")
      }
      assert.equal(readName(), "Committed")
      contender.exec("BEGIN IMMEDIATE; ROLLBACK")
      assert.equal(
        await database.$executeRaw`UPDATE "Project" SET name = name`,
        1
      )

      const backupPath = join(fixture.root, "backup.sqlite")
      await writer.backup(backupPath)
      verifyPrivateFixture(fixture.id)
      writer.exec("UPDATE \"Project\" SET name = 'After backup'")
      const restored = openFixture(fixture.id, "backup.sqlite")
      const audit = new Database(backupPath, {
        readonly: true,
        fileMustExist: true,
      })
      try {
        assert.equal(audit.pragma("integrity_check", { simple: true }), "ok")
        assert.deepEqual(audit.pragma("foreign_key_check"), [])
        assert.equal(
          (await restored.project.findFirstOrThrow()).name,
          "Committed"
        )
        const values = await restored.serviceEnvironmentVariable.findMany({
          orderBy: { position: "asc" },
        })
        assert.deepEqual(
          values.map(({ encryptedValue }) => encryptedValue),
          rows.map(({ encryptedValue }) => encryptedValue)
        )
        assert.equal(
          decryptEnvironmentValue(
            service.id,
            "DEVELOPMENT",
            rows[0].id,
            rows[0].key,
            values[0].encryptedValue
          ),
          "backup-value"
        )
      } finally {
        audit.close()
        await restored.$disconnect()
      }
      context.diagnostic(
        `${mode}: competing writer blocked for ${busyMs} ms; online backup restored with integrity and foreign keys`
      )
    } finally {
      for (const connection of [contender, reader, writer]) connection.close()
      await database.$disconnect()
    }
  })
}

test("Prisma deploys and records the separate SQLite migration on a disposable file", (context) => {
  const fixture = createFixture(context, "delete")
  const cli = fileURLToPath(
    new URL("../../../node_modules/prisma/build/index.js", import.meta.url)
  )
  const config = fileURLToPath(new URL("./prisma7.config.mjs", import.meta.url))
  const env = {
    ...process.env,
    DEVSTATION_SQLITE_PROOF_ID: fixture.id,
    CHECKPOINT_DISABLE: "1",
    PRISMA_HIDE_UPDATE_MESSAGE: "true",
  }
  const prisma = (...args) => {
    try {
      return execFileSync(
        process.execPath,
        [cli, "migrate", ...args, "--config", config],
        { env, timeout: 25000, encoding: "utf8" }
      )
    } catch (error) {
      throw new Error(
        `Prisma fixture migration check failed\n${error.stdout ?? ""}`,
        { cause: error }
      )
    }
  }
  const file = join(fixture.root, "migrated.sqlite")
  new Database(file).close()
  prisma("deploy")
  prisma("deploy")
  const schema = fileURLToPath(new URL("./schema.prisma", import.meta.url))
  prisma(
    "diff",
    "--from-config-datasource",
    "--to-schema",
    schema,
    "--exit-code"
  )
  const deployed = new Database(file, { readonly: true, fileMustExist: true })
  try {
    const migrations = deployed
      .prepare(
        "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL"
      )
      .pluck()
      .all()
    assert.deepEqual(migrations, ["20261211120000_foundation", "20261222120000_workspace_import", "20261222170000_run_profiles"])
    assert.equal(deployed.pragma("integrity_check", { simple: true }), "ok")
  } finally {
    deployed.close()
  }
})

test("relocated Windows runtime loads the native addon, generated client, and cutover store", async (context) => {
  const fixture = createFixture(context, "delete")
  const cutover = createPrivateFixture(context)
  const database = openFixture(fixture.id)
  let project
  try {
    project = (await seed(database)).project
  } finally {
    await database.$disconnect()
  }
  const stage = join(fixture.root, "relocated runtime")
  mkdirSync(stage)
  const executable = join(stage, "node.exe")
  const probe = join(stage, "probe.mjs")
  copyFileSync(process.execPath, executable)
  copyFileSync(
    new URL("./package.json", import.meta.url),
    join(stage, "package.json")
  )
  for (const dependency of ["@prisma", "bindings", "file-uri-to-path"]) {
    cpSync(
      new URL(`./node_modules/${dependency}`, import.meta.url),
      join(stage, "node_modules", dependency),
      { recursive: true }
    )
  }
  const addon = join(stage, "node_modules", "better-sqlite3")
  const sourceAddon = new URL("./node_modules/better-sqlite3/", import.meta.url)
  cpSync(new URL("lib", sourceAddon), join(addon, "lib"), { recursive: true })
  for (const filename of ["package.json", "LICENSE"])
    copyFileSync(new URL(filename, sourceAddon), join(addon, filename))
  cpSync(
    new URL("../../../dist/sqlite-foundation/generated", import.meta.url),
    join(stage, "generated"),
    { recursive: true }
  )
  for (const file of [
    "lib/persistence/sqlite-cutover.mjs",
    "lib/persistence/sqlite-snapshot.mjs",
    "lib/persistence/environment-crypto.ts",
    "lib/persistence/paths.ts",
    "prisma/sqlite/migrations/20261211120000_foundation/migration.sql", "prisma/sqlite/migrations/20261222120000_workspace_import/migration.sql",
  "prisma/sqlite/migrations/20261222170000_run_profiles/migration.sql",
  ]) {
    const target = join(stage, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(new URL(`../../../${file}`, import.meta.url), target)
  }
  const native = "build/Release/better_sqlite3.node"
  mkdirSync(join(addon, "build", "Release"), { recursive: true })
  const binding = join(addon, native)
  copyFileSync(new URL(native, sourceAddon), binding)
  const binary = readFileSync(binding)
  assert.equal(
    createHash("sha256").update(binary).digest("hex"),
    "b936c55e4d59433fce3e84b6e98ccdc8af0e7eb9243d0c12f1570045da972b9f"
  )
  assert.equal(binary.readUInt16LE(0), 0x5a4d)
  const pe = binary.readUInt32LE(0x3c)
  assert.equal(binary.readUInt32LE(pe), 0x4550)
  assert.equal(binary.readUInt16LE(pe + 4), 0x8664)
  writeFileSync(
    probe,
    `import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3'
import { PrismaClient } from './generated/client.ts'
import { openActiveSqliteGeneration, publishSqliteGeneration, stageSqliteGeneration } from './lib/persistence/sqlite-cutover.mjs'
const db = new PrismaClient({adapter: new PrismaBetterSqlite3({url: process.argv[2], readonly: true, fileMustExist: true})})
try {
  const [engine] = await db.$queryRawUnsafe('SELECT sqlite_version() AS version')
  const project = await db.project.findFirstOrThrow()
  const root = process.argv[3]
  const options = {Database, root,
    identity: {installation: randomUUID(), generation: randomUUID(), sourceFingerprint: 'a'.repeat(64)},
    key: randomBytes(32).toString('base64'), assertMaintenance: () => true, verifyPrivateStorage: path => path === root}
  const snapshot = JSON.parse(JSON.stringify({Project: [project], Service: [], ServicePreCommand: [], ServiceEnvironmentVariable: []}))
  stageSqliteGeneration(options, snapshot)
  publishSqliteGeneration(options)
  const active = openActiveSqliteGeneration(options)
  try {
    assert.equal(active.prepare('SELECT id FROM Project').pluck().get(), project.id)
    active.exec("UPDATE Project SET name = 'Relocated'")
    assert.ok(active.prepare('SELECT firstApplicationWrite FROM CutoverState').pluck().get())
  } finally { active.close() }
  console.log(JSON.stringify({id: project.id, sqlite: engine.version, node: process.version, abi: process.versions.modules}))
} finally { await db.$disconnect() }
`
  )
  const systemRoot = process.env.SystemRoot
  const output = execFileSync(
    executable,
    ["--experimental-transform-types", probe, fixture.path, cutover.root],
    {
      cwd: stage,
      env: {
        SystemRoot: systemRoot,
        PATH: join(systemRoot, "System32"),
        TEMP: fixture.root,
        TMP: fixture.root,
        NODE_NO_WARNINGS: "1",
      },
      timeout: 15000,
      encoding: "utf8",
    }
  )
  verifyPrivateFixture(cutover.id)
  assert.deepEqual(JSON.parse(output), {
    id: project.id,
    sqlite: "3.53.1",
    node: `v${nodeRelease.version}`,
    abi: "127",
  })
  context.diagnostic(
    `Windows x64 ABI 127, SQLite 3.53.1, binding bytes=${binary.length}, SHA-256=${createHash("sha256").update(binary).digest("hex")}`
  )
})
