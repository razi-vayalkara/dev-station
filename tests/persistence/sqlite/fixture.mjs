import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { lstatSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3"
import Database from "better-sqlite3"
import { PrismaClient } from "../../../dist/sqlite-foundation/generated/client.ts"

const aclScript = fileURLToPath(
  new URL("./private-fixture.ps1", import.meta.url)
)
const migration = readFileSync(
  new URL(
    "../../../prisma/sqlite/migrations/20261211120000_foundation/migration.sql",
    import.meta.url
  ),
  "utf8"
)

export function fixturePath(id) {
  assert.match(id, /^[0-9a-f]{32}$/)
  return join(tmpdir(), `DevStation.SQLite.${id}`)
}

export function verifyPrivateFixture(id, action = "Verify") {
  const powershell = join(
    process.env.SystemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  )
  execFileSync(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      aclScript,
      action,
      id,
    ],
    { timeout: 15000 }
  )
}

export function openFixture(id, file = "fixture.sqlite", timeout = 100) {
  assert.match(file, /^(?:fixture|backup)\.sqlite$/)
  const path = join(fixturePath(id), file)
  assert.ok(lstatSync(path).isFile(), "expected a disposable database file")
  assert.equal(
    realpathSync(path).toLowerCase(),
    path.toLowerCase(),
    "redirected disposable database"
  )
  return new PrismaClient({
    adapter: new PrismaBetterSqlite3({
      url: path,
      fileMustExist: true,
      timeout,
    }),
  })
}

export function createPrivateFixture(context) {
  const id = randomUUID().replaceAll("-", "")
  const root = fixturePath(id)
  verifyPrivateFixture(id, "Create")
  context.after(() => {
    verifyPrivateFixture(id)
    assert.equal(realpathSync(root).toLowerCase(), root.toLowerCase())
    rmSync(root, { recursive: true, force: false })
  })
  return { id, root }
}

export function createFixture(context, mode) {
  assert.ok(["delete", "wal"].includes(mode))
  const { id, root } = createPrivateFixture(context)
  const path = join(root, "fixture.sqlite")
  const db = new Database(path, { timeout: 100 })
  try {
    assert.equal(db.pragma(`journal_mode = ${mode}`, { simple: true }), mode)
    assert.equal(db.pragma("foreign_keys", { simple: true }), 1)
    db.transaction(() => db.exec(migration))()
  } finally {
    db.close()
  }
  return { id, root, path }
}

// Claim the SQLite writer before reading or replacing children. The entire
// transaction either replaces the ordered collection or leaves it unchanged.
export async function replaceCommands(database, serviceId, commands) {
  return database.$transaction(async (tx) => {
    const count =
      await tx.$executeRaw`UPDATE "Service" SET id = id WHERE id = ${serviceId}`
    assert.equal(count, 1)
    const retainedIds = [
      ...new Set(
        commands.flatMap((command) => (command.id ? [command.id] : []))
      ),
    ]
    const owned = await tx.servicePreCommand.count({
      where: { serviceId, id: { in: retainedIds } },
    })
    assert.equal(
      owned,
      retainedIds.length,
      "pre-command identity belongs to another service or is missing"
    )
    await tx.servicePreCommand.deleteMany({ where: { serviceId } })
    await tx.servicePreCommand.createMany({
      data: commands.map((command) => ({ ...command, serviceId })),
    })
  })
}

export async function saveEnvironment(database, serviceId, revision, rows) {
  return database.$transaction(async (tx) => {
    const { count } = await tx.service.updateMany({
      where: { id: serviceId, developmentRevision: revision },
      data: { developmentRevision: { increment: 1 } },
    })
    if (count === 0) return false
    await tx.serviceEnvironmentVariable.deleteMany({
      where: { serviceId, environment: "DEVELOPMENT" },
    })
    await tx.serviceEnvironmentVariable.createMany({ data: rows })
    return true
  })
}
