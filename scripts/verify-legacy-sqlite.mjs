import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { basename, dirname, join, resolve } from "node:path"
import Database from "better-sqlite3"
import pg from "pg"
import { run } from "./windows-package-process.mjs"
import { encryptEnvironmentValue, verifyEnvironmentValue } from "../lib/persistence/environment-crypto.ts"

const repository = realpathSync(process.cwd())
const working = join(repository, "dist")
const [bin, packageRoot] = process.argv.slice(2)
const runtime = realpathSync(resolve(packageRoot))
assert.match(basename(runtime), /^windows-x64(?:-fixture-[\d.]+)?$/)
const scratch = mkdtempSync(join(working, "disposable-"))
const dotnet = process.env.DEVSTATION_DOTNET_EXE ?? "dotnet"
const probeOutput = join(scratch, "probe")
const probe = join(probeOutput, "SqliteCutover.dll")
const pgBin = realpathSync(bin)
const data = join(scratch, "postgres")
const profile = join(scratch, "profile")
const log = join(scratch, "postgres.log")
const admin = "ds_acceptance_admin"
const password = randomBytes(32).toString("hex")
const runtimePassword = randomBytes(32).toString("hex")
const key = randomBytes(32).toString("base64")
const installation = randomUUID()
const generation = randomUUID()
const role = "ds_r_" + installation.replaceAll("-", "")
const database = "ds_acceptance"
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PG|DEVSTATION_|DAEMON_|DATABASE_URL$|TEST_DATABASE_URL$)/i.test(key)))
const server = async () => {
  const socket = createServer()
  await new Promise((done, fail) => { socket.on("error", fail); socket.listen(0, "127.0.0.1", done) })
  return socket
}
const listeners = await Promise.all(Array.from({length:3}, server))
const [port, webPort, daemonPort] = listeners.map((socket) => socket.address().port)
await Promise.all(listeners.map((socket) => new Promise((resolve) => socket.close(resolve))))
assert.equal(new Set([port, webPort, daemonPort]).size, 3)
const pgRun = (name, args) =>
  run(join(pgBin, name + ".exe"), args, {
    cwd: repository, env, exitCodeOnly: true, timeout: 65_000,
  })
const start = () => pgRun("pg_ctl", ["start", "-D", data, "-l", log, "-w", "-t", "60", "-o", "-h 127.0.0.1 -p " + port])
const stop = () => pgRun("pg_ctl", ["stop", "-D", data, "-m", "fast", "-w", "-t", "60"])
const connect = async (database) => {
  const client = new pg.Client({ host: "127.0.0.1", port, database, user: admin, password, connectionTimeoutMillis: 4000 })
  await client.connect()
  return client
}
let adminClient
let running = false
try {
  execFileSync(dotnet, [
    "build", "tests/launcher/sqlite-cutover/SqliteCutover.csproj", "--configuration", "Release",
    "--output", probeOutput, "--artifacts-path", join(scratch, "artifacts"),
    "--disable-build-servers", "-p:RestoreConfigFile=" + join(repository, "tests/launcher/feasibility/NuGet.Config"),
  ], { cwd: repository, env, stdio: "inherit", timeout: 120_000, windowsHide: true })
  const file = join(scratch, "password")
  writeFileSync(file, password + "\n", { flag: "wx" })
  try {
    await pgRun("initdb", ["-D", data, "--username", admin, "--pwfile", file, "--auth=scram-sha-256", "--encoding=UTF8", "--no-locale"])
  } finally { rmSync(file) }
  await start()
  running = true
  adminClient = await connect("postgres")
  const { rows: [registered] } = await adminClient.query("SHOW data_directory")
  assert.equal(realpathSync(registered.data_directory), realpathSync(data))
  await adminClient.query("CREATE DATABASE " + database)
  await adminClient.query(`CREATE ROLE ${role} LOGIN PASSWORD '${runtimePassword}'`)
  await adminClient.query(`COMMENT ON DATABASE ${database} IS 'DevStation installation v1: ${installation}'`)
  const { rows: [binding] } = await adminClient.query("SELECT oid::text, (pg_catalog.pg_control_system()).system_identifier::text AS cluster FROM pg_database WHERE datname=$1", [database])
  const source = await connect(database)
  try {
    const migrations = join(repository, "prisma", "migrations")
    for (const name of readdirSync(migrations, {withFileTypes:true}).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()) {
      await source.query(readFileSync(join(migrations, name, "migration.sql"), "utf8"))
    }
    await source.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role}; GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO ${role}`)
    const project = randomUUID()
    const service = randomUUID()
    const row = randomUUID()
    await source.query('INSERT INTO "Project" (id, name, "rootPath", "normalizedRootPath", "updatedAt") VALUES ($1,$2,$3,$4,now())',
      [project, "Acceptance data", "C:\\Acceptance\\Project", "c:\\acceptance\\project"])
    await source.query('INSERT INTO "Service" (id, "projectId", name, category, "workingDirectory", executable, "updatedAt") VALUES ($1,$2,$3,$4,$5,$6,now())',
      [service, project, "Acceptance service", "CUSTOM", "C:\\Acceptance\\Project", "unused"])
    const oldKey = process.env.DEVSTATION_ENV_ENCRYPTION_KEY
    try {
      process.env.DEVSTATION_ENV_ENCRYPTION_KEY = key
      await source.query(
        'INSERT INTO "ServiceEnvironmentVariable" (id, "serviceId", environment, key, "normalizedKey", "encryptedValue", position, "updatedAt") VALUES ($1,$2,$3,$4,$4,$5,0,now())',
        [row, service, "DEVELOPMENT", "FIXTURE_SECRET",
          encryptEnvironmentValue(service, "DEVELOPMENT", row, "FIXTURE_SECRET", "legacy fixture secret")]
      )
    } finally {
      if (oldKey === undefined) delete process.env.DEVSTATION_ENV_ENCRYPTION_KEY
      else process.env.DEVSTATION_ENV_ENCRYPTION_KEY = oldKey
    }
  } finally { await source.end() }
  const input = { installation, generation, webPort, daemonPort, dbPort: port, ...binding, runtimePassword, key, username: admin, password }
  const step = (name) => {
    const output = execFileSync(dotnet, [probe, name, profile, runtime], {
      cwd: repository, env, input: JSON.stringify(input) + "\n", timeout: 55000, windowsHide: true,
    })
    process.stdout.write(output)
  }
  const sqlite = join(profile, "State", "SQLite", generation.replaceAll("-", ""), generation + ".sqlite")
  const phase = (expected) => {
    const db = new Database(sqlite, { readonly: true, fileMustExist: true })
    try {
      assert.equal(db.pragma("user_version", { simple: true }), expected === "staged" ? 0 : 1)
      const state = db.prepare("SELECT phase, firstApplicationWrite FROM CutoverState").get()
      assert.deepEqual(state, { phase: expected, firstApplicationWrite: null })
      assert.equal(db.prepare('SELECT name FROM "Project"').pluck().get(), "Acceptance data")
      const row = db.prepare('SELECT * FROM "ServiceEnvironmentVariable"').get()
      verifyEnvironmentValue(row.serviceId, row.environment, row.id, row.key, row.encryptedValue, key)
    } finally { db.close() }
  }
  const sourceAllowsConnections = async () => {
    const { rows: [state] } = await adminClient.query("SELECT datallowconn FROM pg_database WHERE datname=$1", [database])
    return state.datallowconn
  }
  step("intent")
  assert.equal(await sourceAllowsConnections(), true)
  step("wrong-key")
  assert.equal(await sourceAllowsConnections(), true)
  const external = await connect(database)
  try {
    step("external-writer")
    assert.equal(await sourceAllowsConnections(), true)
  } finally { await external.end() }
  await adminClient.query("ALTER DATABASE " + database + " ALLOW_CONNECTIONS false")
  step("retired")
  assert.equal(existsSync(sqlite), false)
  assert.equal(await sourceAllowsConnections(), false)
  // This exclusive disposable fixture reached only intent and source retirement.
  await adminClient.query("ALTER DATABASE " + database + " ALLOW_CONNECTIONS true")
  step("staged")
  phase("staged")
  assert.equal(await sourceAllowsConnections(), false)
  step("rollback")
  phase("staged")
  await adminClient.end()
  adminClient = undefined
  await stop()
  running = false
  await start()
  running = true
  adminClient = await connect("postgres")
  assert.equal(await sourceAllowsConnections(), false)
  step("active")
  phase("active")
  step("selection")
  phase("active")
  step("seal")
  step("runtime")
  step("missing-rollback")
  assert.equal(await sourceAllowsConnections(), false)
} finally {
  await adminClient?.end()
  if (running) await stop()
  assert.equal(dirname(realpathSync(scratch)), realpathSync(working))
  assert.match(basename(scratch), /^disposable-[a-z0-9]+$/i)
  rmSync(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
}
