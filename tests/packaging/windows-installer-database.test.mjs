import assert from "node:assert/strict"
import test from "node:test"
import { randomBytes, randomUUID } from "node:crypto"
import { createChildEnvironment } from "../../daemon/src/process/environment.ts"
import {
  encryptEnvironmentValue,
  verifyEnvironmentValue,
} from "../../lib/persistence/environment-crypto.ts"
import {
  databaseEndpoint,
  databaseMarker,
  installedDatabasePoolConfig,
  installerMigrationUrl,
  matchesDatabaseMarker,
  roleNames,
  supportedPostgresVersion,
  validateDatabaseName,
  verifyEndpointIdentity,
} from "../../lib/persistence/installed-database.ts"

const id = "01234567-89ab-4def-9012-3456789abcde"

test("runtime configuration secrets are filtered from managed and terminal environments", () => {
  const keys = [
    "database_url",
    "test_database_url",
    "DAEMON_AUTH_TOKEN",
    "DEVSTATION_ENV_ENCRYPTION_KEY",
    "DEVSTATION_DATABASE_CA_FILE",
    "DEVSTATION_DATABASE_CLUSTER",
    "PGPASSWORD",
    "PGSSLCERT",
    "PGSSLKEY",
    "PGPASSFILE",
    "PRISMA_SCHEMA_ENGINE_BINARY",
    "DIRECT_URL",
  ]
  const inherited = Object.fromEntries(
    keys.map((key) => [key, "stage-c-secret-canary"])
  )
  const child = createChildEnvironment(
    { ...inherited, PATH: "fixture" },
    { name: "DEVSTATION_DATABASE_CA_FILE", value: 1234 },
    "win32",
    { DAEMON_AUTH_TOKEN: "overridden-secret", PORT: "1234" }
  )
  assert.deepEqual(child, { PATH: "fixture", PORT: "1234" })
})

test("key import authenticates the original row identity and rejects a replacement key", () => {
  const key = randomBytes(32).toString("base64")
  const previous = process.env.DEVSTATION_ENV_ENCRYPTION_KEY
  const service = randomUUID(),
    row = randomUUID()
  try {
    process.env.DEVSTATION_ENV_ENCRYPTION_KEY = key
    const payload = encryptEnvironmentValue(
      service,
      "DEVELOPMENT",
      row,
      "FIXTURE_KEY",
      "custom secret"
    )
    assert.doesNotThrow(() =>
      verifyEnvironmentValue(
        service,
        "DEVELOPMENT",
        row,
        "FIXTURE_KEY",
        payload,
        key
      )
    )
    for (const [rowId, supplied] of [
      [row, randomBytes(32).toString("base64")],
      [randomUUID(), key],
    ]) {
      assert.throws(
        () =>
          verifyEnvironmentValue(
            service,
            "DEVELOPMENT",
            rowId,
            "FIXTURE_KEY",
            payload,
            supplied
          ),
        /cannot decrypt/
      )
    }
  } finally {
    if (previous === undefined) delete process.env.DEVSTATION_ENV_ENCRYPTION_KEY
    else process.env.DEVSTATION_ENV_ENCRYPTION_KEY = previous
  }
})

test("installer endpoints default to devstation and keep TLS mandatory for every hostname", () => {
  assert.deepEqual(databaseEndpoint({}), {
    host: "127.0.0.1",
    port: 5432,
    database: "devstation",
    tls: "disable",
  })
  assert.equal(databaseEndpoint({ host: "LOCALHOST" }).tls, "verify-full")
  assert.equal(databaseEndpoint({ host: "::1" }).tls, "disable")
  assert.equal(
    databaseEndpoint({ host: "127.0.0.1", tls: "verify-full" }).tls,
    "verify-full"
  )
  for (const input of [
    { host: "localhost", tls: "disable" },
    { host: "127.1" },
    { host: "/var/run/postgresql" },
    { host: "localhost:1234" },
    { host: "localhost@server" },
    { port: "5432" },
    { port: 65536 },
    { tls: "prefer" },
    { caFile: "relative.pem" },
  ])
    assert.throws(() => databaseEndpoint(input), /endpoint or TLS/)
})

test("only validated, custom database names are allowed and the actual transport is checked", () => {
  for (const version of [170012, 180003])
    assert(supportedPostgresVersion(version))
  for (const version of [160010, 190000, "180003", null])
    assert(!supportedPostgresVersion(version))
  assert.equal(validateDatabaseName("devstation_custom"), "devstation_custom")
  for (const value of [
    "devstation_test",
    "postgres",
    "pg_tools",
    "DevStation",
    "a%b",
    "a/b",
    "a".repeat(64),
  ]) {
    assert.throws(() => validateDatabaseName(value), /database name/)
  }
  const endpoint = databaseEndpoint({})
  assert.doesNotThrow(() =>
    verifyEndpointIdentity(endpoint, {
      port: 5432,
      tls: false,
      address: "127.0.0.1/32",
    })
  )
  assert.throws(
    () =>
      verifyEndpointIdentity(endpoint, {
        port: 5432,
        tls: false,
        address: "192.0.2.1",
      }),
    /identity/
  )
  assert.throws(
    () =>
      verifyEndpointIdentity(databaseEndpoint({ host: "db.example" }), {
        port: 5432,
        tls: false,
        address: "192.0.2.1",
      }),
    /identity/
  )
})

test("migration URL uses one percent-encoding pass and an explicit strict TLS policy", () => {
  const url = new URL(
    installerMigrationUrl(
      databaseEndpoint({
        host: "2001:db8::1",
        database: "custom",
      }),
      "a%user",
      "a@/%#=password"
    )
  )
  assert.equal(decodeURIComponent(url.username), "a%user")
  assert.equal(decodeURIComponent(url.password), "a@/%#=password")
  assert.equal(url.hostname, "[2001:db8::1]")
  assert.equal(url.searchParams.get("sslmode"), "require")
  assert.equal(url.searchParams.get("sslaccept"), "strict")
})

test("runtime installed identity is separately pinned and test mode stays on its old guard", async () => {
  const runtime = roleNames(id).runtime
  const env = {
    NODE_ENV: "production",
    DEVSTATION_DATABASE_MODE: "installed",
    DEVSTATION_DATABASE_INSTALLATION_ID: id,
    DEVSTATION_DATABASE_HOST: "127.0.0.1",
    DEVSTATION_DATABASE_PORT: "5432",
    DEVSTATION_DATABASE_NAME: "custom",
    DEVSTATION_DATABASE_OID: "99",
    DEVSTATION_DATABASE_CLUSTER: "123",
    DEVSTATION_DATABASE_TLS: "disable",
    DATABASE_URL: `postgresql://${runtime}:${"p".repeat(32)}@127.0.0.1:5432/custom`,
  }
  const options = installedDatabasePoolConfig(env)
  const row = {
    name: "custom",
    oid: "99",
    port: 5432,
    login: runtime,
    role: runtime,
    address: "127.0.0.1",
    version: 170012,
    tls: false,
    marker: `DBA comment\n${databaseMarker(id)}`,
  }
  assert(matchesDatabaseMarker(row.marker, id))
  assert(!matchesDatabaseMarker(`${row.marker}\n${databaseMarker(id)}`, id))
  const query = (id, identity) => async () => ({
    rows: [{ ...identity, cluster: id }],
  })
  await options.onConnect({ query: query("123", row) })
  await assert.rejects(
    options.onConnect({ query: query("999", row) }),
    /identity mismatch/
  )
  for (const change of [
    { oid: "100" },
    { version: 160003 },
    { role: "postgres" },
    { marker: null },
  ]) {
    await assert.rejects(
      options.onConnect({
        query: query("123", { ...row, ...change }),
      }),
      /identity mismatch/
    )
  }
  assert.throws(
    () =>
      installedDatabasePoolConfig({
        ...env,
        DATABASE_URL: `${env.DATABASE_URL}?host=elsewhere`,
      }),
    /registration/
  )
  assert.throws(
    () =>
      installedDatabasePoolConfig({
        ...env,
        DEVSTATION_DATABASE_NAME: "devstation_test",
      }),
    /registration/
  )
  assert.equal(
    installedDatabasePoolConfig({ ...env, NODE_ENV: "test" }),
    undefined
  )
})
