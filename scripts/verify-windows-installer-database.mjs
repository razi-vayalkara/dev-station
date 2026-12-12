import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import {
  createCipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto"
import {
  cp,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:net"
import { isAbsolute, join, relative } from "node:path"
import { parseArgs } from "node:util"
import { createInterface } from "node:readline"
import { fileURLToPath, pathToFileURL } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import { verifySecureConfiguration } from "./verify-windows-installer-config.mjs"
import { verifyInstallerLifecycle } from "./verify-windows-installer-lifecycle.mjs"
import { withSmokeCleanup } from "./windows-launcher-fixtures.mjs"
import {
  installerFixtureEnvironment,
  installerOpenSslCa,
  installerOpenSslRequest,
  postgresToolVersion,
} from "./windows-installer-fixtures.mjs"
import { run } from "./windows-package-process.mjs"
import {
  createManifest,
  readJson,
  verifyManifest,
  writeJson,
} from "./windows-package-runtime.mjs"
import pg from "pg"
import { verifyEnvironmentValue } from "../lib/persistence/environment-crypto.ts"
import {
  catalogPath,
  migrationInventory,
  schemaFingerprint,
} from "./windows-installer-migrations.mjs"
import {
  databaseMarker,
  installedDatabasePoolConfig,
  installerMigrationUrl,
  roleNames,
} from "../lib/persistence/installed-database.ts"

const { values } = parseArgs({
  options: {
    bin: { type: "string" },
    major: { type: "string" },
    openssl: { type: "string" },
    runtime: { type: "string" },
    "secure-config": { type: "string" },
    "write-fingerprints": { type: "boolean" },
    regressions: { type: "boolean" },
    "installer-smoke": { type: "boolean" },
    "installer-smoke-only": { type: "boolean" },
    "installer-fresh-only": { type: "boolean" },
    "installer-interruption-only": { type: "boolean" },
    "installer-maintenance": { type: "boolean" },
    "retention-only": { type: "boolean" },
    "rollback-only": { type: "boolean" },
    "compatible-only": { type: "boolean" },
    "download-compiler": { type: "boolean" },
    "upgrade-runtime": { type: "string" },
    "backup-regression": { type: "boolean" },
    "schema-upgrade-regression": { type: "boolean" },
    "interrupt-migration-regression": { type: "boolean" },
    "compiled-schema-upgrade": { type: "boolean" },
    "schema-only": { type: "boolean" },
    "expired-consent": { type: "boolean" },
    "consent-only": { type: "boolean" },
    "launcher-smoke": { type: "boolean" },
  },
})
assert.equal(process.platform, "win32")
assert(values.bin && isAbsolute(values.bin))
assert(["17", "18"].includes(values.major))
assert(values.openssl && isAbsolute(values.openssl))
assert(
  !values["retention-only"] ||
    (values["installer-maintenance"] && !values["upgrade-runtime"])
)
assert(
  !values["compiled-schema-upgrade"] ||
    (values["installer-maintenance"] && values["upgrade-runtime"])
)
assert(!values["expired-consent"] || values["installer-maintenance"])
assert(!values["schema-only"] || values["compiled-schema-upgrade"])
assert(
  !values["compatible-only"] ||
    (values["installer-maintenance"] &&
      values["upgrade-runtime"] &&
      !values["compiled-schema-upgrade"])
)
assert(
  !values["consent-only"] ||
    (values["installer-maintenance"] && !values["upgrade-runtime"])
)
assert(
  !values["rollback-only"] ||
    (values["installer-maintenance"] &&
      values["upgrade-runtime"] &&
      !values["compiled-schema-upgrade"])
)
const root = fileURLToPath(new URL("../", import.meta.url))
const runtimeRoot = values.runtime ? await realpath(values.runtime) : root
const helperPath = join(
  runtimeRoot,
  "scripts",
  "windows-installer-database.mjs"
)
const { previewDatabase, provisionDatabase } = await import(
  pathToFileURL(helperPath).href
)
const runtimeNode = values.runtime
  ? join(runtimeRoot, "node", "node.exe")
  : process.execPath
const bin = await realpath(values.bin)
const tools = (name) => join(bin, `${name}.exe`)
console.log(
  (await postgresToolVersion(tools("postgres"), values.major)).version
)

const baseEnvironment = installerFixtureEnvironment()
async function command(
  executable,
  args,
  { timeout = 60_000, env = baseEnvironment, code = 0 } = {}
) {
  await run(executable, args, {
    timeout,
    env,
    cwd: root,
    exitCodeOnly: true,
    allowedExitCodes: [code],
  })
}
const secret = () => randomBytes(36).toString("base64url")
const server = createServer()
await new Promise((resolve, reject) => {
  server.once("error", reject)
  server.listen(0, "127.0.0.1", resolve)
})
const port = server.address().port
assert(port >= 1024 && port !== 5432)
await new Promise((resolve) => server.close(resolve))
const scratch = await mkdtemp(join(root, "dist", "stage-b-db-"))
const data = join(scratch, "data")
const adminPassword = secret()
const adminRole = "stage_b_admin"
const caFile = join(data, "server.crt")
const wrongCa = join(data, "wrong.crt")
const autoConfig = join(data, "postgresql.auto.conf")
const socket = { host: "127.0.0.1", port }
const primary = {
  ...socket,
  user: adminRole,
  password: adminPassword,
  database: "postgres",
}
const request = (database = "devstation", endpoint = {}) => ({
  endpoint: { ...socket, database, ...endpoint },
  installationId: randomUUID(),
  username: adminRole,
  password: adminPassword,
  runtimePassword: secret(),
})
async function client(options = {}) {
  const result = new pg.Client({
    ...primary,
    ...options,
    ssl: false,
    connectionTimeoutMillis: 4_000,
    query_timeout: 5_000,
  })
  await result.connect()
  return result
}
const database = (name) =>
  client({ database: name, options: "-c search_path=pg_catalog,public" })
const checked = (result) =>
  assert(
    result.ok,
    `Provisioning failed: ${result.code ?? "unknown"} (${result.phase ?? "unknown phase"}, ${result.stage ?? "no checkpoint"})`
  )

const fixtureMigration = "20261205120000_stage_e_fixture"
const fixtureSql =
  'ALTER TABLE public."Project" ADD COLUMN "installerFixtureNote" text;\n'

async function schemaFixtureCatalog() {
  const references = await database("snapshot_basis")
  let evolved
  try {
    await references.query("BEGIN")
    await references.query(fixtureSql)
    evolved = await schemaFingerprint(references)
    await references.query("ROLLBACK")
  } finally {
    await references.end()
  }
  const catalog = await readJson(catalogPath)
  catalog.migrations.push(createHash("sha256").update(fixtureSql).digest("hex"))
  for (const value of Object.values(catalog.catalog))
    value.history.push(evolved)
  return catalog
}

async function compiledSchemaFixture(upgradeRuntime) {
  const original = await verifyManifest(upgradeRuntime)
  const runtime = join(scratch, "compiled-schema-runtime")
  await cp(upgradeRuntime, runtime, {
    recursive: true,
    errorOnExist: true,
    force: false,
  })
  const migration = `prisma/migrations/${fixtureMigration}/migration.sql`
  await mkdir(join(runtime, "prisma", "migrations", fixtureMigration))
  await writeFile(join(runtime, migration), fixtureSql, { flag: "wx" })
  await writeJson(
    join(runtime, "scripts", "windows-installer-schema.json"),
    await schemaFixtureCatalog()
  )
  const build = {
    ...original.build,
    migrations: [...original.build.migrations, migration],
  }
  await writeJson(join(runtime, "build-info.json"), build)
  const { dependencies } = await readJson(join(runtime, original.inventory))
  await rm(join(runtime, "runtime-manifest.json"))
  await writeJson(
    join(runtime, "runtime-manifest.json"),
    await createManifest(runtime, build, original.node, dependencies)
  )
  await verifyManifest(runtime)

  async function backup({ binding, nextManifest, keyBackupId }) {
    const archive = join(scratch, "compiled-schema.dump")
    const receipt = join(scratch, "compiled-restore.json")
    const restored = "devstation_restore_" + randomUUID().replaceAll("-", "")
    const source = await database(binding.database.selection.database)
    try {
      const { rows } = await source.query(
        "SELECT oid::text AS oid FROM pg_database WHERE datname=current_database()"
      )
      assert.equal(rows[0].oid, binding.database.oid)
      const id = randomUUID()
      await source.query(
        `INSERT INTO public."Project" (id,name,"rootPath","normalizedRootPath","updatedAt")
        VALUES ($1,'Compiled schema fixture','C:/stage-e-compiled','C:/stage-e-compiled',now())`,
        [id]
      )
    } finally {
      await source.end()
    }
    const env = {
      ...baseEnvironment,
      PGPASSWORD: adminPassword,
      PGSSLMODE: "verify-full",
      PGSSLROOTCERT: caFile,
    }
    const access = [
      "--host=localhost",
      `--port=${port}`,
      `--username=${adminRole}`,
      "--no-password",
    ]
    await command(
      tools("pg_dump"),
      [
        ...access,
        "--format=custom",
        "--file=" + archive,
        "--dbname=" + binding.database.selection.database,
      ],
      { env }
    )
    await admin.query(
      `CREATE DATABASE ${pg.escapeIdentifier(restored)} TEMPLATE template0`
    )
    await command(
      tools("pg_restore"),
      [
        ...access,
        "--single-transaction",
        "--exit-on-error",
        "--no-owner",
        "--no-acl",
        "--dbname=" + restored,
        archive,
      ],
      { env }
    )
    const { rows } = await admin.query(
      "SELECT oid::text AS oid FROM pg_database WHERE datname=$1",
      [restored]
    )
    await writeJson(receipt, {
      installationId: binding.installationId,
      cluster: binding.database.cluster,
      oid: binding.database.oid,
      oldManifest: binding.manifestSha256,
      newManifest: nextManifest,
      archiveSha256: createHash("sha256")
        .update(await readFile(archive))
        .digest("hex"),
      database: restored,
      restoreOid: rows[0].oid,
      verifiedAt: Date.now(),
      keyBackupId,
    })
    const ps = join(
      process.env.SystemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe"
    )
    const protect = `
      $ErrorActionPreference='Stop'
      $owner=[Security.Principal.WindowsIdentity]::GetCurrent().User
      $system=[Security.Principal.SecurityIdentifier]::new([Security.Principal.WellKnownSidType]::LocalSystemSid,$null)
      foreach($file in $env:DEVSTATION_SCHEMA_ARCHIVE,$env:DEVSTATION_SCHEMA_RECEIPT) {
        $acl=[IO.File]::GetAccessControl($file)
        if (-not $owner.Equals($acl.GetOwner([Security.Principal.SecurityIdentifier]))) { throw 'Unexpected fixture backup owner.' }
        $acl.SetAccessRuleProtection($true,$false)
        foreach($rule in $acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier])) {
          $acl.RemoveAccessRuleSpecific($rule)
        }
        foreach($sid in $owner,$system) {
          $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow'))
        }
        [IO.File]::SetAccessControl($file,$acl)
        if (-not [IO.File]::GetAccessControl($file).AreAccessRulesProtected) { throw 'Fixture backup ACL was not protected.' }
      }`
    await command(
      ps,
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(protect, "utf16le").toString("base64"),
      ],
      {
        env: {
          ...baseEnvironment,
          DEVSTATION_SCHEMA_ARCHIVE: archive,
          DEVSTATION_SCHEMA_RECEIPT: receipt,
        },
      }
    )
    return { archive, receipt }
  }
  async function verify(binding) {
    const changed = await database(binding.database.selection.database)
    try {
      const { rows } = await changed.query(
        `SELECT "installerFixtureNote" FROM public."Project" WHERE name='Compiled schema fixture'`
      )
      assert.deepEqual(rows, [{ installerFixtureNote: null }])
      assert.equal(
        (
          await changed.query(
            "SELECT 1 FROM public._prisma_migrations WHERE migration_name=$1 AND finished_at IS NOT NULL",
            [fixtureMigration]
          )
        ).rowCount,
        1
      )
    } finally {
      await changed.end()
    }
  }
  return { runtime, backup, verify }
}

async function snapshotBasis(admin, inventory, name = "snapshot_basis") {
  await admin.query(
    `CREATE DATABASE ${pg.escapeIdentifier(name)} TEMPLATE template0`
  )
  const ref = await database(name)
  try {
    const catalog = { empty: await schemaFingerprint(ref), history: [] }
    await ref.query(`
      CREATE TABLE public._prisma_migrations (
        id VARCHAR(36) PRIMARY KEY NOT NULL,
        checksum VARCHAR(64) NOT NULL,
        finished_at TIMESTAMPTZ,
        migration_name VARCHAR(255) NOT NULL,
        logs TEXT,
        rolled_back_at TIMESTAMPTZ,
        started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        applied_steps_count INTEGER NOT NULL DEFAULT 0
      )`)
    catalog.history.push(await schemaFingerprint(ref))
    for (const { name, historyHashes } of inventory) {
      await ref.query("SET search_path=public")
      await ref.query(
        await readFile(
          join(root, "prisma", "migrations", name, "migration.sql"),
          "utf8"
        )
      )
      await ref.query("SET search_path=pg_catalog,public")
      await ref.query(
        `
        INSERT INTO public._prisma_migrations (id,checksum,migration_name,finished_at,applied_steps_count)
        VALUES($1,$2,$3,clock_timestamp(),1)
      `,
        [randomUUID(), historyHashes[0], name]
      )
      catalog.history.push(await schemaFingerprint(ref))
    }
    return catalog
  } finally {
    await ref.end()
  }
}

async function verifySchemaUpgrade(admin, inventory, baseline) {
  const start = performance.now()
  const input = {
    ...request("devstation_schema_fixture", {
      host: "localhost",
      tls: "verify-full",
      caFile,
    }),
    environmentEncryptionKey: randomBytes(32).toString("base64"),
    allowKeyImport: true,
  }
  let journal
  const save = (state) => {
    journal = state
  }
  const provisioned = await provisionDatabase(
    input,
    await previewDatabase(input),
    { checkpoint: save }
  )
  checked(provisioned)
  const recoveredDatabase = {
    cluster: provisioned.cluster,
    oid: provisioned.oid,
  }
  const inspected = await pipePreview(
    { ...input, recoveredDatabase },
    "inspect-recovered-roles"
  )
  checked(inspected)
  assert.deepEqual(inspected.journal.roles, journal.roles)
  assert.equal(
    (
      await pipePreview(
        { ...input, recoveredDatabase: { ...recoveredDatabase, oid: "1" } },
        "inspect-recovered-roles"
      )
    ).code,
    "database-identity-mismatch"
  )
  let source = await database(input.endpoint.database)
  const restoreName = "devstation_restore_" + randomUUID().replaceAll("-", "")
  const archive = join(scratch, "schema-fixture.dump")
  const id = randomUUID()
  const serviceId = randomUUID()
  const rowId = randomUUID()
  const nonce = randomBytes(12)
  const cipher = createCipheriv(
    "aes-256-gcm",
    Buffer.from(input.environmentEncryptionKey, "base64"),
    nonce
  )
  cipher.setAAD(
    Buffer.from(
      JSON.stringify([serviceId, "DEVELOPMENT", rowId, "FIXTURE_KEY"])
    )
  )
  const ciphertext = Buffer.concat([
    cipher.update("stage-e-schema-secret"),
    cipher.final(),
  ])
  const storedValue = `v1:${nonce.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${ciphertext.toString("base64")}`
  try {
    await source.query(
      `INSERT INTO public."Project" (id,name,"rootPath","normalizedRootPath","updatedAt")
      VALUES ($1,'Schema fixture','C:/schema-fixture','C:/schema-fixture',now())`,
      [id]
    )
    await source.query(
      `INSERT INTO public."Service" (id,"projectId",name,category,"workingDirectory",executable,"updatedAt")
      VALUES ($1,$2,'Schema fixture','CUSTOM','C:/schema-fixture','fixture.exe',now())`,
      [serviceId, id]
    )
    await source.query(
      `INSERT INTO public."ServiceEnvironmentVariable" (id,"serviceId",environment,key,"normalizedKey","encryptedValue",position,"updatedAt")
      VALUES ($1,$2,'DEVELOPMENT','FIXTURE_KEY','FIXTURE_KEY',$3,0,now())`,
      [rowId, serviceId, storedValue]
    )
    const backupStarted = performance.now()
    const env = {
      ...baseEnvironment,
      PGPASSWORD: adminPassword,
      PGSSLMODE: "verify-full",
      PGSSLROOTCERT: caFile,
    }
    const connection = [
      "--host=localhost",
      `--port=${port}`,
      `--username=${adminRole}`,
      "--no-password",
    ]
    await command(
      tools("pg_dump"),
      [
        ...connection,
        "--format=custom",
        "--file=" + archive,
        "--dbname=" + input.endpoint.database,
      ],
      { env }
    )
    await admin.query(
      `CREATE DATABASE ${pg.escapeIdentifier(restoreName)} TEMPLATE template0`
    )
    await command(
      tools("pg_restore"),
      [
        ...connection,
        "--single-transaction",
        "--exit-on-error",
        "--no-owner",
        "--no-acl",
        "--dbname=" + restoreName,
        archive,
      ],
      { env }
    )
    const data = await readFile(archive)
    assert.equal(data.subarray(0, 5).toString(), "PGDMP")
    await source.end()
    source = undefined
    const backupMilliseconds = Math.round(performance.now() - backupStarted)
    const migrationName = fixtureMigration
    const sql = values["interrupt-migration-regression"]
      ? `BEGIN;\nSELECT pg_sleep(45);\n${fixtureSql}COMMIT;\n`
      : fixtureSql
    const staged = join(scratch, "synthetic-package")
    await mkdir(join(staged, "scripts"), { recursive: true })
    await mkdir(join(staged, "lib"), { recursive: true })
    for (const name of [
      "prisma",
      "lib/persistence",
      "prisma7.installer.config.ts",
      "scripts/windows-installer-database.mjs",
      "scripts/windows-installer-migrations.mjs",
    ])
      await cp(join(root, name), join(staged, name), { recursive: true })
    await symlink(
      join(root, "node_modules"),
      join(staged, "node_modules"),
      "junction"
    )
    const migration = join(staged, "prisma/migrations", migrationName)
    await mkdir(migration)
    await writeFile(join(migration, "migration.sql"), sql)
    const catalog = await schemaFixtureCatalog()
    const migrationHash = createHash("sha256").update(sql).digest("hex")
    catalog.migrations[catalog.migrations.length - 1] = migrationHash
    await writeFile(
      join(staged, "scripts/windows-installer-schema.json"),
      JSON.stringify(catalog)
    )
    const implementation = await import(
      pathToFileURL(join(staged, "scripts/windows-installer-database.mjs")).href
    )
    const preview = () => implementation.previewDatabase(input, journal)
    const restore = await database(restoreName)
    let restoreOid
    try {
      const { rows } = await restore.query(
        "SELECT oid::text AS oid FROM pg_database WHERE datname=current_database()"
      )
      restoreOid = rows[0].oid
    } finally {
      await restore.end()
    }
    const upgrade = {
      cluster: provisioned.cluster,
      oid: provisioned.oid,
      sourceCount: inventory.length,
      sourceFingerprints: { [values.major]: baseline.history.at(-1) },
      backup: {
        database: restoreName,
        oid: restoreOid,
        archiveSha256: createHash("sha256").update(data).digest("hex"),
        verifiedAt: Date.now(),
      },
    }
    const deploy = async (plan, checkpoint) =>
      implementation.provisionDatabase(input, await preview(), {
        journal,
        upgrade: plan,
        checkpoint,
      })
    if (values["interrupt-migration-regression"]) {
      const migrationStarted = performance.now()
      const migrating = deploy(upgrade, save)
      const migrationRole = roleNames(input.installationId).migration
      let stopped = false
      for (
        const deadline = performance.now() + 30_000;
        performance.now() < deadline && !stopped;
      ) {
        const { rows } = await admin.query(
          `SELECT pg_terminate_backend(pid) AS stopped FROM pg_stat_activity
          WHERE datname=$1 AND usename=$2 AND backend_type='client backend' AND state='active' AND query LIKE '%pg_sleep(45)%'`,
          [input.endpoint.database, migrationRole]
        )
        assert(rows.length <= 1)
        stopped = rows[0]?.stopped === true
        if (!stopped) await delay(150)
      }
      const result = await migrating
      assert(
        stopped,
        "The disposable migration never reached the interrupted SQL statement"
      )
      assert.equal(result.code, "prisma-deploy-failed")
      assert.equal(journal.stage, "migrating")
      assert.equal((await preview()).code, "incomplete-or-interrupted")
      const role = await admin.query(
        "SELECT rolcanlogin FROM pg_roles WHERE rolname=$1",
        [migrationRole]
      )
      assert.deepEqual(role.rows, [{ rolcanlogin: false }])
      source = await database(input.endpoint.database)
      assert.equal(await schemaFingerprint(source), baseline.history.at(-1))
      const encrypted = await source.query(
        'SELECT "encryptedValue" AS value FROM public."ServiceEnvironmentVariable" WHERE id=$1',
        [rowId]
      )
      assert.equal(encrypted.rows[0].value, storedValue)
      console.log(
        JSON.stringify({
          schemaInterruptionMajor: values.major,
          backupMilliseconds,
          interruptedMigrationMilliseconds: Math.round(
            performance.now() - migrationStarted
          ),
          totalMilliseconds: Math.round(performance.now() - start),
        })
      )
      return
    }
    const refused = () =>
      assert.fail("Rejected upgrade reached a write checkpoint")
    assert.equal(
      (
        await deploy(
          {
            ...upgrade,
            backup: { ...upgrade.backup, verifiedAt: Date.now() - 31 * 60_000 },
          },
          refused
        )
      ).code,
      "verified-backup-required"
    )
    assert.equal(
      (
        await deploy(
          { ...upgrade, backup: { ...upgrade.backup, oid: provisioned.oid } },
          refused
        )
      ).code,
      "backup-restore-identity-mismatch"
    )
    assert.equal(
      (await deploy({ ...upgrade, sourceCount: 1 }, refused)).code,
      "invalid-upgrade-history"
    )
    assert.equal(
      (await deploy({ ...upgrade, interrupted: true }, refused)).code,
      "schema-recovery-required"
    )
    const mismatch = await database(restoreName)
    await mismatch.query(
      "UPDATE public.\"Project\" SET name='different data' WHERE id=$1",
      [id]
    )
    await mismatch.end()
    assert.equal(
      (await deploy(upgrade, refused)).code,
      "backup-restore-content-mismatch"
    )
    const repaired = await database(restoreName)
    await repaired.query(
      "UPDATE public.\"Project\" SET name='Schema fixture' WHERE id=$1",
      [id]
    )
    await repaired.end()
    assert.equal(
      (
        await deploy(upgrade, () => {
          throw new Error("fixture interruption before acknowledgement")
        })
      ).code,
      "journal-checkpoint-failed"
    )
    const blocked = await deploy(upgrade, (state, transition) => {
      if (transition === "migration-start")
        throw new Error("fixture stopped before Prisma launch")
      save(state)
    })
    assert.equal(blocked.code, "journal-checkpoint-failed")
    assert.equal(journal.stage, "migrating")
    const uncertain = await database(input.endpoint.database)
    const failedMigration = randomUUID()
    try {
      await uncertain.query(
        `INSERT INTO public._prisma_migrations (id,checksum,migration_name) VALUES ($1,$2,$3)`,
        [failedMigration, migrationHash, migrationName]
      )
      assert.equal((await preview()).code, "incomplete-or-interrupted")
    } finally {
      await uncertain.query(
        "DELETE FROM public._prisma_migrations WHERE id=$1",
        [failedMigration]
      )
      await uncertain.end()
    }
    const migrationStarted = performance.now()
    const result = await deploy(
      { ...upgrade, priorAuthorization: true },
      (state) => {
        if (state.stage === "complete")
          throw new Error("fixture interruption before publication")
        save(state)
      }
    )
    assert.equal(result.code, "journal-checkpoint-failed")
    assert.equal(journal.stage, "migrating")
    const migrationMilliseconds = Math.round(
      performance.now() - migrationStarted
    )
    const recoveryStarted = performance.now()
    const resumed = await deploy({ ...upgrade, interrupted: true }, save)
    checked(resumed)
    assert.equal(journal.stage, "complete")
    assert.equal(resumed.migrations, inventory.length + 1)
    source = await database(input.endpoint.database)
    const rows = await source.query(
      'SELECT name, "installerFixtureNote" FROM public."Project" WHERE id=$1',
      [id]
    )
    assert.deepEqual(rows.rows, [
      { name: "Schema fixture", installerFixtureNote: null },
    ])
    const encrypted = await source.query(
      'SELECT "encryptedValue" AS value FROM public."ServiceEnvironmentVariable" WHERE id=$1',
      [rowId]
    )
    assert.equal(encrypted.rows[0].value, storedValue)
    verifyEnvironmentValue(
      serviceId,
      "DEVELOPMENT",
      rowId,
      "FIXTURE_KEY",
      encrypted.rows[0].value,
      input.environmentEncryptionKey
    )
    const roles = await admin.query(
      "SELECT rolcanlogin FROM pg_roles WHERE rolname=$1",
      [roleNames(input.installationId).migration]
    )
    assert.deepEqual(roles.rows, [{ rolcanlogin: false }])
    console.log(
      JSON.stringify({
        schemaUpgradeMajor: values.major,
        backupMilliseconds,
        migrationMilliseconds,
        schemaRecoveryMilliseconds: Math.round(
          performance.now() - recoveryStarted
        ),
        totalMilliseconds: Math.round(performance.now() - start),
      })
    )
  } finally {
    await source?.end()
  }
}

async function migrationTlsProbe(endpoint, id, password) {
  const { migration } = roleNames(id)
  const env = {
    ...baseEnvironment,
    NODE_ENV: "production",
    NO_COLOR: "1",
    JITI_FS_CACHE: "false",
    DATABASE_URL: installerMigrationUrl(endpoint, migration, password),
    DEVSTATION_MIGRATION_TARGET: JSON.stringify({
      endpoint,
      installationId: id,
    }),
  }
  const result = await run(
    runtimeNode,
    [
      join(runtimeRoot, "node_modules", "prisma", "build", "index.js"),
      "migrate",
      "status",
      "--config",
      join(runtimeRoot, "prisma7.installer.config.ts"),
    ],
    {
      cwd: runtimeRoot,
      env,
      captureDiagnostic: true,
      allowedExitCodes: [0, 1],
      timeout: 30_000,
    }
  )
  if (result.code === 0) return "connected"
  const codes = [...result.stderr.matchAll(/^Error:\s+(P\d{4})\b/gm)].map(
    ([, code]) => code
  )
  if (codes.length === 1 && codes[0] === "P1011") return "tls-rejected"
  assert.fail(
    `Migration probe failed without a TLS classification (${codes.join(", ") || "no Prisma error code"})`
  )
}

async function verifyTlsFailures(admin, input, migrationPassword) {
  const { endpoint, installationId } = input
  assert.equal(
    (
      await previewDatabase({
        ...input,
        endpoint: { ...endpoint, caFile: undefined },
      })
    ).classification,
    "unavailable"
  )
  assert.equal(
    await migrationTlsProbe(
      { ...endpoint, caFile: undefined },
      installationId,
      migrationPassword
    ),
    "tls-rejected"
  )
  const original = await readFile(autoConfig, "utf8")
  async function reload(contents, setting, expected) {
    await writeFile(autoConfig, contents)
    assert(
      (await admin.query("SELECT pg_reload_conf() AS reloaded")).rows[0]
        .reloaded
    )
    for (let attempt = 0; attempt < 40; attempt++) {
      const {
        rows: [row],
      } = await admin.query("SELECT current_setting($1) AS value", [setting])
      if (row.value === expected) return
      await delay(100)
    }
    assert.fail(
      "The disposable cluster did not reload its expected TLS setting."
    )
  }
  try {
    await reload(
      original + "\nssl_cert_file='expired.crt'\nssl_key_file='expired.key'\n",
      "ssl_cert_file",
      "expired.crt"
    )
    assert.equal((await previewDatabase(input)).code, "tls-verification-failed")
    assert.equal(
      await migrationTlsProbe(endpoint, installationId, migrationPassword),
      "tls-rejected"
    )
    await reload(original + "\nssl=off\n", "ssl", "off")
    assert.equal((await previewDatabase(input)).classification, "unavailable")
    assert.equal(
      await migrationTlsProbe(endpoint, installationId, migrationPassword),
      "tls-rejected"
    )
  } finally {
    await reload(original, "ssl", "on")
  }
  assert.equal(
    await migrationTlsProbe(endpoint, installationId, migrationPassword),
    "connected"
  )
}

function pipePreview(input, operation = "preview") {
  return new Promise((resolve, reject) => {
    const child = spawn(runtimeNode, [helperPath], {
      env: baseEnvironment,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    })
    let output = ""
    child.stdout.setEncoding("utf8").on("data", (data) => {
      output += data
    })
    child.once("error", reject)
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error("Helper preview timed out"))
    }, 20_000)
    child.once("close", (code) => {
      clearTimeout(timer)
      try {
        assert.equal(code, 0)
        assert(!output.includes(input.password))
        resolve(JSON.parse(output).result)
      } catch (error) {
        reject(error)
      }
    })
    child.stdin.end(JSON.stringify({ operation, input }) + "\n")
  })
}

async function pipeProvision(input, authorization) {
  const child = spawn(runtimeNode, [helperPath], {
    env: baseEnvironment,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  })
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("close", resolve)
  })
  const timer = setTimeout(() => child.kill(), 90_000)
  const destination = join(scratch, "fixture-journal.json")
  const pending = destination + ".next"
  let result
  let sequence = 0
  try {
    child.stdin.write(
      JSON.stringify({ operation: "provision", input, authorization }) + "\n"
    )
    for await (const line of createInterface({ input: child.stdout })) {
      assert(
        !line.includes(input.password) && !line.includes(input.runtimePassword)
      )
      const message = JSON.parse(line)
      if (message.type === "checkpoint") {
        assert.equal(message.id, ++sequence)
        const file = await open(pending, "wx", 0o600)
        try {
          await file.writeFile(JSON.stringify(message.state))
          await file.sync()
        } finally {
          await file.close()
        }
        await rename(pending, destination)
        child.stdin.write(JSON.stringify({ type: "ack", id: sequence }) + "\n")
      } else {
        assert.equal(message.type, "result")
        result = message.result
      }
    }
    assert.equal(await exited, 0)
    checked(result)
    assert.equal(
      JSON.parse(await readFile(destination, "utf8")).stage,
      "complete"
    )
    return result
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null) child.kill()
    await exited.catch(() => {})
  }
}

async function verify(admin, inventory) {
  const started = performance.now()
  await admin.query("CREATE ROLE unrelated NOLOGIN")
  await admin.query("CREATE DATABASE unrelated")
  const unrelated = await database("unrelated")
  await unrelated.query(
    "CREATE TABLE public.unrelated (value text NOT NULL); INSERT INTO public.unrelated VALUES ('untouched')"
  )
  await unrelated.end()
  assert.equal(
    (await previewDatabase(request("unrelated"))).classification,
    "incompatible"
  )
  assert.equal(
    (await previewDatabase(request("devstation_test"))).code,
    "invalid-connection"
  )
  const input = request()
  assert.equal(
    (await pipePreview({ ...input, password: "credential-redaction-canary" }))
      .code,
    "authentication-failed"
  )
  assert.equal(
    (
      await previewDatabase({
        ...input,
        endpoint: { ...input.endpoint, port: 1 },
      })
    ).classification,
    "unavailable"
  )
  const first = await pipePreview(input)
  assert.equal(first.classification, "absent")
  assert(first.canProvision)
  assert.equal(
    (await provisionDatabase(input, {}, { checkpoint() {} })).code,
    "authorization-required"
  )
  assert.equal(
    (
      await admin.query(
        "SELECT datname FROM pg_database WHERE datname='devstation'"
      )
    ).rowCount,
    0
  )
  let journal
  const checkpoint = async (state) => {
    assert(!JSON.stringify(state).includes(input.runtimePassword))
    journal = state
    if (state.stage === "roles-intent") {
      const competing = await provisionDatabase(input, first, {
        checkpoint: async () =>
          assert.fail("A second installer acquired the same lock"),
      })
      assert.equal(competing.code, "concurrent-provisioning")
      const readonly = await previewDatabase(input)
      assert.equal(readonly.classification, "absent")
    }
    if (state.stage === "bound") throw new Error("fixture-stop")
  }
  const interrupted = await provisionDatabase(input, first, { checkpoint })
  assert.equal(interrupted.code, "journal-checkpoint-failed")
  assert(interrupted.recoveryRequired)
  assert.equal(journal.stage, "bound")
  const resume = await previewDatabase(input, journal)
  assert.equal(resume.classification, "interrupted")
  const result = await provisionDatabase(input, resume, {
    journal,
    checkpoint: async (state) => {
      journal = state
    },
  })
  checked(result)
  assert.equal(result.migrations, inventory.length)
  assert.equal(journal.stage, "complete")

  const restricted = await client({
    database: result.database,
    user: result.runtimeUsername,
    password: input.runtimePassword,
  })
  try {
    for (const sql of [
      "CREATE TABLE public.denied (id integer)",
      "CREATE TEMP TABLE denied (id integer)",
      "CREATE DATABASE denied",
      "CREATE ROLE denied",
      "ALTER ROLE unrelated LOGIN",
      "SELECT * FROM public._prisma_migrations",
      'TRUNCATE public."Project"',
    ])
      await assert.rejects(
        restricted.query(sql),
        (error) => error.code === "42501"
      )
  } finally {
    await restricted.end()
  }

  const { migration, owner } = roleNames(input.installationId)
  const roles = await admin.query(
    "SELECT rolcanlogin FROM pg_roles WHERE rolname = ANY($1)",
    [[migration, owner]]
  )
  assert.equal(roles.rows.length, 2)
  assert(roles.rows.every((row) => !row.rolcanlogin))
  await admin.query(
    `ALTER ROLE ${pg.escapeIdentifier(result.runtimeUsername)} CREATEDB`
  )
  assert.equal(
    (await previewDatabase(input, journal)).code,
    "unsafe-or-unowned-role"
  )
  await admin.query(
    `ALTER ROLE ${pg.escapeIdentifier(result.runtimeUsername)} NOCREATEDB`
  )
  await admin.query(
    `GRANT unrelated TO ${pg.escapeIdentifier(result.runtimeUsername)} WITH INHERIT FALSE`
  )
  assert.equal(
    (await previewDatabase(input, journal)).code,
    "unsafe-or-unowned-role"
  )
  await admin.query(
    `REVOKE unrelated FROM ${pg.escapeIdentifier(result.runtimeUsername)}`
  )

  const tlsInput = request("devstation_tls", {
    host: "localhost",
    tls: "verify-full",
    caFile,
  })
  const tlsPreview = await previewDatabase(tlsInput)
  assert.equal(tlsPreview.classification, "absent", JSON.stringify(tlsPreview))
  assert.equal(
    (
      await previewDatabase({
        ...tlsInput,
        endpoint: { ...tlsInput.endpoint, caFile: wrongCa },
      })
    ).classification,
    "unavailable"
  )
  assert.equal(
    (
      await previewDatabase({
        ...tlsInput,
        endpoint: { ...tlsInput.endpoint, host: "127.0.0.1" },
      })
    ).classification,
    "unavailable"
  )
  assert.equal(
    (
      await previewDatabase({
        ...tlsInput,
        endpoint: { ...tlsInput.endpoint, tls: "disable" },
      })
    ).code,
    "invalid-connection"
  )
  const tlsResult = await provisionDatabase(tlsInput, tlsPreview, {
    checkpoint: async () => {},
  })
  checked(tlsResult)
  const { migration: temporary, owner: tlsOwner } = roleNames(
    tlsInput.installationId
  )
  const migrationPassword = secret()
  // Challenge the exact engine with the same otherwise valid credentials and endpoint.
  await admin.query(
    `GRANT ${pg.escapeIdentifier(tlsOwner)} TO ${pg.escapeIdentifier(temporary)} WITH INHERIT FALSE, SET TRUE`
  )
  await admin.query(
    `GRANT CONNECT ON DATABASE devstation_tls TO ${pg.escapeIdentifier(temporary)}`
  )
  await admin.query(
    `ALTER ROLE ${pg.escapeIdentifier(temporary)} IN DATABASE devstation_tls SET role TO ${pg.escapeIdentifier(tlsOwner)}`
  )
  await admin.query(
    `ALTER ROLE ${pg.escapeIdentifier(temporary)} LOGIN PASSWORD ${pg.escapeLiteral(migrationPassword)}`
  )
  try {
    assert.equal(
      await migrationTlsProbe(
        tlsInput.endpoint,
        tlsInput.installationId,
        migrationPassword
      ),
      "connected"
    )
    await assert.rejects(
      migrationTlsProbe(tlsInput.endpoint, tlsInput.installationId, secret()),
      /without a TLS classification \(P1000\)$/
    )
    assert.equal(
      await migrationTlsProbe(
        { ...tlsInput.endpoint, caFile: wrongCa },
        tlsInput.installationId,
        migrationPassword
      ),
      "tls-rejected"
    )
    await verifyTlsFailures(admin, tlsInput, migrationPassword)
    assert.equal(
      await migrationTlsProbe(
        { ...tlsInput.endpoint, host: "127.0.0.1" },
        tlsInput.installationId,
        migrationPassword
      ),
      "tls-rejected"
    )
  } finally {
    await admin.query(
      `ALTER ROLE ${pg.escapeIdentifier(temporary)} NOLOGIN PASSWORD NULL`
    )
  }
  const installed = {
    NODE_ENV: "production",
    DEVSTATION_DATABASE_MODE: "installed",
    DEVSTATION_DATABASE_INSTALLATION_ID: tlsInput.installationId,
    DEVSTATION_DATABASE_NAME: tlsResult.database,
    DEVSTATION_DATABASE_OID: tlsResult.oid,
    DEVSTATION_DATABASE_CLUSTER: tlsResult.cluster,
    DEVSTATION_DATABASE_PORT: String(tlsResult.port),
    DEVSTATION_DATABASE_HOST: tlsResult.host,
    DEVSTATION_DATABASE_TLS: tlsResult.tls,
    DEVSTATION_DATABASE_CA_FILE: caFile,
    DEVSTATION_DATABASE_CA_SHA256: createHash("sha256")
      .update(await readFile(caFile))
      .digest("hex"),
    DATABASE_URL: `postgresql://${tlsResult.runtimeUsername}:${tlsInput.runtimePassword}@localhost:${port}/${tlsResult.database}`,
  }
  const pool = new pg.Pool(installedDatabasePoolConfig(installed))
  try {
    assert.equal(
      (await pool.query("SELECT current_database() AS name")).rows[0].name,
      tlsResult.database
    )
  } finally {
    await pool.end()
  }
  if (values.runtime) {
    const readiness = pathToFileURL(
      join(runtimeRoot, "dist", "daemon", "src", "services", "readiness.js")
    ).href
    const persistence = pathToFileURL(
      join(runtimeRoot, "dist", "lib", "persistence", "client.js")
    ).href
    const check = `const { probeDatabase } = await import(${JSON.stringify(readiness)});
      const { disconnectDatabaseClient } = await import(${JSON.stringify(persistence)});
      try { await probeDatabase() } catch { process.exitCode = 7 } finally { await disconnectDatabaseClient() }`
    for (const [change, code] of [
      [{}, 0],
      [{ DEVSTATION_DATABASE_CLUSTER: "1" }, 7],
    ]) {
      await command(runtimeNode, ["--input-type=module", "-e", check], {
        env: { ...baseEnvironment, ...installed, ...change },
        code,
        timeout: 20_000,
      })
    }
  }
  for (const bad of [
    { DEVSTATION_DATABASE_OID: "1" },
    { DEVSTATION_DATABASE_CLUSTER: "1" },
  ]) {
    const rejected = new pg.Pool(
      installedDatabasePoolConfig({ ...installed, ...bad })
    )
    try {
      await assert.rejects(rejected.query("SELECT 1"))
    } finally {
      await rejected.end()
    }
  }
  assert.throws(
    () =>
      installedDatabasePoolConfig({
        ...installed,
        DEVSTATION_DATABASE_CA_FILE: wrongCa,
      }),
    /certificate/
  )
  assert.equal(
    installedDatabasePoolConfig({ ...installed, NODE_ENV: "test" }),
    undefined
  )
  console.log(
    `fresh, interrupted/retry, least privileges, runtime identity and TLS passed in ${Math.round(performance.now() - started)} ms`
  )

  await admin.query("CREATE DATABASE empty_target TEMPLATE template0")
  const emptyInput = request("empty_target")
  const empty = await previewDatabase(emptyInput)
  assert.equal(empty.classification, "empty")
  const occupiedSession = await database("empty_target")
  try {
    const blocked = await provisionDatabase(emptyInput, empty, {
      checkpoint: async () => assert.fail("In-use target mutated"),
    })
    assert.equal(blocked.code, "target-in-use")
  } finally {
    await occupiedSession.end()
  }
  await pipeProvision(emptyInput, empty)
  const adoptedInput = request("snapshot_basis")
  const existing = await previewDatabase(adoptedInput)
  assert.equal(existing.classification, "compatible", JSON.stringify(existing))
  checked(
    await provisionDatabase(adoptedInput, existing, {
      checkpoint: async () => {},
    })
  )
  const old = await database("snapshot_basis")
  assert.equal(
    (
      await old.query(
        "SELECT shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname=current_database()"
      )
    ).rows[0].marker,
    databaseMarker(adoptedInput.installationId)
  )
  await old.end()

  await admin.query("CREATE DATABASE drifted_target TEMPLATE snapshot_basis")
  const drifted = await database("drifted_target")
  try {
    await drifted.query(
      'ALTER TABLE public."Project" ADD COLUMN unexpected text'
    )
    assert.equal(
      (await previewDatabase(request("drifted_target"))).classification,
      "incompatible"
    )
    await drifted.query('ALTER TABLE public."Project" DROP COLUMN unexpected')
    await drifted.query(
      "UPDATE public._prisma_migrations SET finished_at=NULL WHERE migration_name=$1",
      [inventory.at(-1).name]
    )
    assert.equal(
      (await previewDatabase(request("drifted_target"))).code,
      "incompatible-migration-history"
    )
  } finally {
    await drifted.end()
  }

  await snapshotBasis(admin, inventory.slice(0, 1), "backup_target")
  const populated = await database("backup_target")
  try {
    await populated.query(
      `INSERT INTO public."Project"
      (id,name,"rootPath","normalizedRootPath","updatedAt")
      VALUES ($1,'fixture','fixture','fixture',now())`,
      [randomUUID()]
    )
  } finally {
    await populated.end()
  }
  const backupInput = request("backup_target")
  const backup = await previewDatabase(backupInput)
  assert.equal(backup.classification, "compatible")
  assert(backup.needsVerifiedBackup)
  const refusal = await provisionDatabase(backupInput, backup, {
    checkpoint: async () => assert.fail("Unbacked target mutated"),
  })
  assert.equal(refusal.code, "verified-backup-required")

  await admin.query("CREATE DATABASE stale_target TEMPLATE template0")
  const staleInput = request("stale_target")
  const stale = await previewDatabase(staleInput)
  await admin.query(
    "COMMENT ON DATABASE stale_target IS 'fixture-owned comment changed after preview'"
  )
  assert.equal(
    (
      await provisionDatabase(staleInput, stale, {
        checkpoint: async () =>
          assert.fail("A stale preview authorized a mutation"),
      })
    ).code,
    "preview-changed"
  )

  const uncertainInput = request("uncertain_target")
  const uncertain = await previewDatabase(uncertainInput)
  let acknowledged
  const uncertainResult = await provisionDatabase(uncertainInput, uncertain, {
    checkpoint: async (state) => {
      if (state.stage === "database-known") throw new Error("lost-create-ack")
      acknowledged = state
    },
  })
  assert.equal(uncertainResult.code, "journal-checkpoint-failed")
  assert.equal(uncertainResult.stage, "database-intent")
  assert.equal(
    (await previewDatabase(uncertainInput, acknowledged)).code,
    "ambiguous-database-creation"
  )
  assert.equal(
    (
      await admin.query(
        "SELECT FROM pg_database WHERE datname='uncertain_target'"
      )
    ).rowCount,
    1
  )
  const check = await database("unrelated")
  assert.equal(
    (await check.query("SELECT value FROM public.unrelated")).rows[0].value,
    "untouched"
  )
  await check.end()
  assert.equal(
    (
      await admin.query(
        "SELECT rolcanlogin FROM pg_roles WHERE rolname='unrelated'"
      )
    ).rows[0].rolcanlogin,
    false
  )
  console.log(
    "empty and existing adoption, drift, history, ambiguous creation, and unrelated resource preservation passed"
  )
}

let started = false
let admin
await withSmokeCleanup(
  async () => {
    const passwordFile = join(scratch, "init-password")
    await writeFile(passwordFile, `${adminPassword}\n`, {
      flag: "wx",
      mode: 0o600,
    })
    try {
      await command(tools("initdb"), [
        "-D",
        data,
        "--username",
        adminRole,
        "--pwfile",
        passwordFile,
        "--auth=scram-sha-256",
        "--encoding=UTF8",
        "--no-locale",
      ])
    } finally {
      await rm(passwordFile, { force: true })
    }
    for (const [name, crt] of [
      ["server", caFile],
      ["wrong", wrongCa],
    ]) {
      await command(values.openssl, [
        ...installerOpenSslRequest,
        ...installerOpenSslCa,
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "2",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost",
        "-out",
        crt,
        "-keyout",
        join(data, `${name}.key`),
      ])
    }
    const caConfig = join(scratch, "fixture-ca.conf")
    await writeFile(join(scratch, "index.txt"), "")
    await writeFile(join(scratch, "serial"), "1000\n")
    await writeFile(
      caConfig,
      `[ca]
default_ca=fixture
[fixture]
database=${join(scratch, "index.txt").replaceAll("\\", "/")}
serial=${join(scratch, "serial").replaceAll("\\", "/")}
new_certs_dir=${scratch.replaceAll("\\", "/")}
default_md=sha256
policy=fixture_policy
x509_extensions=fixture_leaf
[fixture_policy]
commonName=supplied
[fixture_leaf]
subjectAltName=DNS:localhost
basicConstraints=critical,CA:FALSE
extendedKeyUsage=serverAuth
`
    )
    const expiredRequest = join(scratch, "expired.csr")
    await command(values.openssl, [
      ...installerOpenSslRequest,
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=localhost",
      "-keyout",
      join(data, "expired.key"),
      "-out",
      expiredRequest,
    ])
    await command(values.openssl, [
      "ca",
      "-batch",
      "-config",
      caConfig,
      "-cert",
      caFile,
      "-keyfile",
      join(data, "server.key"),
      "-in",
      expiredRequest,
      "-out",
      join(data, "expired.crt"),
      "-startdate",
      "20200101000000Z",
      "-enddate",
      "20200102000000Z",
      "-notext",
    ])
    const configPath = join(data, "postgresql.conf")
    await writeFile(
      configPath,
      "\nssl=on\nssl_min_protocol_version='TLSv1.2'\n",
      { flag: "a" }
    )
    started = true
    await command(tools("pg_ctl"), [
      "start",
      "-D",
      data,
      "-l",
      join(scratch, "postgres.log"),
      "-w",
      "-t",
      "30",
      "-o",
      `-h 127.0.0.1,::1 -p ${port} -c log_statement=none`,
    ])
    admin = await client()
    const actual = await admin.query("SHOW data_directory")
    assert.equal(
      relative(
        await realpath(data),
        await realpath(actual.rows[0].data_directory)
      ),
      ""
    )
    const inventory = await migrationInventory()
    const baseline = await snapshotBasis(admin, inventory)
    if (values["write-fingerprints"]) {
      const content = await readFile(catalogPath, "utf8").then(
        JSON.parse,
        (error) => {
          if (error.code === "ENOENT") return { migrations: [], catalog: {} }
          throw error
        }
      )
      content.migrations = inventory.map(({ contentHash }) => contentHash)
      content.catalog[values.major] = baseline
      await writeFile(catalogPath, JSON.stringify(content, null, 2) + "\n")
    } else {
      const committed = JSON.parse(await readFile(catalogPath, "utf8"))
      assert.deepEqual(committed.catalog[values.major], baseline)
    }
    if (
      !values["installer-smoke-only"] &&
      !values["installer-fresh-only"] &&
      !values["installer-interruption-only"] &&
      !values["installer-maintenance"] &&
      !values["schema-upgrade-regression"] &&
      !values["interrupt-migration-regression"]
    )
      await verify(admin, inventory)
    if (
      values["schema-upgrade-regression"] ||
      values["interrupt-migration-regression"]
    )
      await verifySchemaUpgrade(admin, inventory, baseline)
    if (
      values["installer-smoke"] ||
      values["installer-smoke-only"] ||
      values["installer-fresh-only"] ||
      values["installer-interruption-only"] ||
      values["installer-maintenance"]
    ) {
      assert(values.runtime && isAbsolute(values.runtime))
      const compatibleRuntime = values["upgrade-runtime"]
        ? await realpath(values["upgrade-runtime"])
        : undefined
      const schemaUpgrade = values["compiled-schema-upgrade"]
        ? await compiledSchemaFixture(compatibleRuntime)
        : undefined
      await verifyInstallerLifecycle({
        admin,
        primary,
        caFile,
        wrongCa,
        runtimeRoot,
        major: values.major,
        freshOnly:
          values["installer-fresh-only"] || values["installer-maintenance"],
        sqliteCutover: values["installer-fresh-only"] && values.major === "18",
        interruptionOnly: values["installer-interruption-only"],
        maintenance: values["installer-maintenance"],
        retentionOnly: values["retention-only"],
        rollbackOnly: values["rollback-only"],
        compatibleOnly: values["compatible-only"],
        downloadCompiler: values["download-compiler"],
        upgradeRuntime: schemaUpgrade?.runtime ?? compatibleRuntime,
        schemaUpgrade,
        schemaOnly: values["schema-only"],
        verifyExpiredConsent:
          values["expired-consent"] || values["consent-only"],
        consentOnly: values["consent-only"],
      })
    }
    if (values["secure-config"]) {
      assert(values.runtime && isAbsolute(values["secure-config"]))
      await verifySecureConfiguration({
        admin,
        database,
        snapshotBasis,
        inventory,
        primary,
        caFile,
        runtimeRoot,
        helper: values["secure-config"],
        inheritedEnv: baseEnvironment,
      })
    }
    if (values["backup-regression"]) {
      assert(
        !values["installer-smoke-only"] &&
          !values["installer-fresh-only"] &&
          !values["installer-interruption-only"] &&
          !values["installer-maintenance"]
      )
      const began = performance.now()
      const archive = join(scratch, "devstation.dump")
      const restoreName = "stage_e_restore_" + randomUUID().replaceAll("-", "")
      const dumpTool = tools("pg_dump")
      const restoreTool = tools("pg_restore")
      for (const tool of [dumpTool, restoreTool]) {
        assert.equal(await realpath(tool), tool)
        await postgresToolVersion(tool, values.major)
      }
      const source = await database("devstation")
      const target = await database("postgres")
      const projectId = randomUUID()
      const serviceId = randomUUID()
      const rowId = randomUUID()
      const key = randomBytes(32)
      const nonce = randomBytes(12)
      const encryptor = createCipheriv("aes-256-gcm", key, nonce)
      encryptor.setAAD(
        Buffer.from(
          JSON.stringify([serviceId, "DEVELOPMENT", rowId, "FIXTURE_KEY"])
        )
      )
      const encrypted = Buffer.concat([
        encryptor.update("stage-e-disposable-value"),
        encryptor.final(),
      ])
      const value = `v1:${nonce.toString("base64")}:${encryptor.getAuthTag().toString("base64")}:${encrypted.toString("base64")}`
      const compare = async (connection) => {
        const fields =
          await connection.query(`SELECT (SELECT count(*)::text FROM public."Project") AS project,
        (SELECT count(*)::text FROM public."Service") AS service,
        (SELECT count(*)::text FROM public."ServicePreCommand") AS pre_command,
        (SELECT count(*)::text FROM public."ServiceEnvironmentVariable") AS environment,
        (SELECT json_agg(json_build_array(migration_name, checksum) ORDER BY started_at, migration_name)
         FROM public._prisma_migrations) AS history`)
        return {
          fingerprint: await schemaFingerprint(connection, {
            logicalColumns: true,
          }),
          rows: fields.rows,
        }
      }
      try {
        await source.query(
          `INSERT INTO public."Project" (id,name,"rootPath","normalizedRootPath","updatedAt")
        VALUES ($1,'Stage E restore fixture',$2,$2,now())`,
          [projectId, "C:/fixture/" + projectId]
        )
        await source.query(
          `INSERT INTO public."Service" (id,"projectId",name,category,"workingDirectory",executable,"updatedAt")
        VALUES ($1,$2,'Restore fixture','CUSTOM','C:/fixture','fixture.exe',now())`,
          [serviceId, projectId]
        )
        await source.query(
          `INSERT INTO public."ServicePreCommand" (id,"serviceId",position,executable)
        VALUES ($1,$2,0,'fixture.exe')`,
          [randomUUID(), serviceId]
        )
        await source.query(
          `INSERT INTO public."ServiceEnvironmentVariable" (id,"serviceId",environment,key,"normalizedKey","encryptedValue",position,"updatedAt")
        VALUES ($1,$2,'DEVELOPMENT','FIXTURE_KEY','FIXTURE_KEY',$3,0,now())`,
          [rowId, serviceId, value]
        )
        const before = await compare(source)
        const clientEnvironment = {
          ...baseEnvironment,
          PGPASSWORD: adminPassword,
          PGSSLMODE: "disable",
        }
        const access = [
          "--host=127.0.0.1",
          `--port=${port}`,
          `--username=${adminRole}`,
          "--no-password",
        ]
        await command(
          dumpTool,
          [
            ...access,
            "--format=custom",
            "--file=" + archive,
            "--dbname=devstation",
          ],
          { env: clientEnvironment }
        )
        const backupMilliseconds = Math.round(performance.now() - began)
        const backup = await readFile(archive)
        assert.equal(backup.subarray(0, 5).toString(), "PGDMP")
        const digest = createHash("sha256").update(backup).digest("hex")
        const restoreStarted = performance.now()
        await target.query(
          "CREATE DATABASE " +
            pg.escapeIdentifier(restoreName) +
            " TEMPLATE template0"
        )
        await command(
          restoreTool,
          [
            ...access,
            "--single-transaction",
            "--exit-on-error",
            "--no-owner",
            "--no-acl",
            "--dbname=" + restoreName,
            archive,
          ],
          { env: clientEnvironment }
        )
        const restored = await database(restoreName)
        try {
          const identity = await restored.query(
            "SELECT current_database() AS name, (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid"
          )
          const original = await source.query(
            "SELECT oid::text FROM pg_database WHERE datname=current_database()"
          )
          assert.equal(identity.rows[0].name, restoreName)
          assert.notEqual(identity.rows[0].oid, original.rows[0].oid)
          assert.deepEqual(await compare(restored), before)
          const recovered = await restored.query(
            `SELECT "encryptedValue" AS value FROM public."ServiceEnvironmentVariable" WHERE id=$1 AND "serviceId"=$2`,
            [rowId, serviceId]
          )
          assert.equal(recovered.rows[0]?.value, value)
          verifyEnvironmentValue(
            serviceId,
            "DEVELOPMENT",
            rowId,
            "FIXTURE_KEY",
            recovered.rows[0].value,
            key.toString("base64")
          )
        } finally {
          await restored.end()
        }
        assert.equal(
          createHash("sha256")
            .update(await readFile(archive))
            .digest("hex"),
          digest
        )
        console.log(
          JSON.stringify({
            backupMilliseconds,
            restoreMilliseconds: Math.round(performance.now() - restoreStarted),
            archiveBytes: backup.length,
            major: values.major,
          })
        )
      } finally {
        key.fill(0)
        await source.end()
        await target.end()
      }
    }
    if (values.regressions) {
      await admin.query("CREATE DATABASE devstation_test TEMPLATE template0")
      const test = await database("devstation_test")
      try {
        await test.query("SET search_path=public")
        for (const { name } of inventory)
          await test.query(
            await readFile(
              join(root, "prisma", "migrations", name, "migration.sql"),
              "utf8"
            )
          )
      } finally {
        await test.end()
      }
      const env = {
        ...baseEnvironment,
        TEST_DATABASE_URL: `postgresql://${adminRole}:${adminPassword}@127.0.0.1:${port}/devstation_test`,
        DATABASE_URL: `postgresql://${adminRole}:${adminPassword}@127.0.0.1:${port}/devstation`,
        DAEMON_AUTH_TOKEN: secret(),
        DEVSTATION_ENV_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      }
      // Report only TAP summaries from the fixture child and omit its diagnostics and environment.
      const cli = join(root, "node_modules", "tsx", "dist", "cli.mjs")
      for (const [name, path] of [
        [
          "PostgreSQL integration",
          "tests/persistence/postgresql.integration.ts",
        ],
        ["persistence", "tests/persistence/*.test.ts"],
        ["daemon", "tests/daemon/*.test.ts"],
      ]) {
        const suite = spawnSync(
          process.execPath,
          [cli, "--test", "--test-concurrency=2", path],
          {
            env,
            cwd: root,
            timeout: 240_000,
            maxBuffer: 4_000_000,
            stdio: ["ignore", "pipe", "ignore"],
            windowsHide: true,
            encoding: "utf8",
          }
        )
        const totals = (suite.stdout ?? "")
          .split(/\r?\n/)
          .filter((line) => /^# (tests|pass|fail|skipped) \d+$/.test(line))
        console.log(`${name}: ${totals.join(", ")}`)
        if (suite.status !== 0) {
          console.error(
            (suite.stdout ?? "")
              .split(/\r?\n/)
              .filter((line) => /^not ok \d+ - /.test(line))
              .join("\n")
          )
          process.exitCode = 1
        }
      }
    }
    if (values["launcher-smoke"]) {
      assert(values.runtime && !values["installer-smoke-only"])
      const suite = spawnSync(
        process.execPath,
        [join(root, "scripts", "verify-windows-launcher.mjs"), runtimeRoot],
        {
          cwd: root,
          timeout: 240_000,
          encoding: "utf8",
          windowsHide: true,
          env: {
            ...baseEnvironment,
            ProgramFiles: process.env.ProgramFiles,
            DEVSTATION_ENV_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
            DEVSTATION_PACKAGE_DATABASE_URL: `postgresql://${adminRole}:${adminPassword}@127.0.0.1:${port}/devstation`,
          },
        }
      )
      console.log(
        (suite.stdout ?? "")
          .split(/\r?\n/)
          .filter((line) => line.startsWith("PASS "))
          .join("\n")
      )
      if (suite.status !== 0) {
        const redacted = (suite.stderr ?? "").replaceAll(
          adminPassword,
          "[redacted]"
        )
        console.error(redacted.split(/\r?\n/).slice(-18).join("\n"))
      }
      assert.equal(
        suite.status,
        0,
        "Packaged launcher smoke failed against the disposable cluster"
      )
    }
  },
  async () => {
    await admin?.end()
    if (started) {
      const status = await run(tools("pg_ctl"), ["status", "-D", data], {
        exitCodeOnly: true,
        allowedExitCodes: [0, 3, 4],
        timeout: 8_000,
      })
      if (status === 0)
        await command(tools("pg_ctl"), [
          "stop",
          "-D",
          data,
          "-m",
          "fast",
          "-w",
          "-t",
          "20",
        ])
      await command(tools("pg_ctl"), ["status", "-D", data], { code: 3 })
    }
    assert.equal(await realpath(scratch), scratch)
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
    console.log("owned disposable PostgreSQL cluster stopped and removed")
  },
  "Installer PostgreSQL verification"
)
