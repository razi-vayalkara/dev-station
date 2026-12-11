import {
  createHash,
  createHmac,
  pbkdf2Sync,
  randomBytes,
  randomUUID,
} from "node:crypto"
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import pg from "pg"
import {
  DATABASE_IDENTITY_QUERY,
  CLUSTER_IDENTITY_QUERY,
  databaseEndpoint,
  databaseMarker,
  matchesDatabaseMarker,
  postgresClientConfig,
  roleNames,
  supportedPostgresVersion,
  verifyEndpointIdentity,
} from "../lib/persistence/installed-database.ts"
import { verifyEnvironmentValue } from "../lib/persistence/environment-crypto.ts"
import {
  catalogPath,
  migrationInventory,
  runInstallerMigration,
  schemaFingerprint,
} from "./windows-installer-migrations.mjs"

const tables = [
  "Project",
  "Service",
  "ServiceEnvironmentVariable",
  "ServicePreCommand",
]
const stages = [
  "roles-intent",
  "database-intent",
  "database-known",
  "bound",
  "migrating",
  "complete",
]
const lockNamespace = "devstation.installer.database.v1:"
const quote = (name) => pg.escapeIdentifier(name)
const digest = (input) =>
  createHash("sha256").update(JSON.stringify(input)).digest("hex")
const secretPattern = /^[a-zA-Z0-9_-]{32,128}$/

class ProvisioningError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}
const refuse = (code) => {
  throw new ProvisioningError(code)
}

function safeError(error, fallback = "database-operation-failed") {
  if (error instanceof ProvisioningError) return error.code
  if (["28P01", "28000"].includes(error?.code)) return "authentication-failed"
  if (error?.code === "42501") return "database-permission-denied"
  if (error?.code === "3D000") return "database-unavailable"
  if (
    [
      "ECONNREFUSED",
      "ETIMEDOUT",
      "ENOTFOUND",
      "EHOSTUNREACH",
      "ECONNRESET",
    ].includes(error?.code)
  ) {
    return "server-unavailable"
  }
  if (
    /^(?:ERR_TLS|ERR_SSL|CERT_|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO)/.test(
      error?.code ?? ""
    )
  ) {
    return "tls-verification-failed"
  }
  return fallback
}

function settings(input) {
  try {
    const endpoint = databaseEndpoint(input.endpoint ?? {})
    const roles = roleNames(input.installationId)
    const { username, password } = input
    if (
      typeof username !== "string" ||
      !username ||
      Buffer.byteLength(username) > 63 ||
      /[\x00-\x1f\x7f]/.test(username) ||
      typeof password !== "string" ||
      !password ||
      password.length > 4096 ||
      password.includes("\0") ||
      Object.values(roles).includes(username)
    ) {
      refuse("invalid-connection")
    }
    return {
      endpoint,
      roles,
      username,
      password,
      installationId: input.installationId,
    }
  } catch {
    refuse("invalid-connection")
  }
}

async function connect(
  config,
  database,
  user = config.username,
  password = config.password,
  signal
) {
  let client
  try {
    signal?.throwIfAborted()
    client = new pg.Client(
      postgresClientConfig(config.endpoint, user, password, database)
    )
    const abort = () => {
      client.end().catch(() => {})
    }
    signal?.addEventListener("abort", abort, { once: true })
    client.once("end", () => signal?.removeEventListener("abort", abort))
    client.on("error", () => {
      // The bound lock heartbeat and queries handle a stopped connection.
    })
    await client.connect()
    const {
      rows: [identity],
    } = await client.query(DATABASE_IDENTITY_QUERY)
    // A SET ROLE migration session can lack visibility into the login's pg_stat_ssl
    // row. Verify the driver's own socket in addition to the server-side identity.
    const stream = client.connection.stream
    const authenticatedTls =
      stream.encrypted === true && stream.authorized === true
    if (stream.encrypted && !authenticatedTls) refuse("tls-verification-failed")
    if (identity) identity.tls = authenticatedTls
    try {
      verifyEndpointIdentity(config.endpoint, identity)
    } catch {
      refuse("transport-identity-mismatch")
    }
    if (identity.name !== database || identity.login !== user)
      refuse("database-identity-mismatch")
    if (!supportedPostgresVersion(identity.version))
      refuse("unsupported-postgresql")
    signal?.throwIfAborted()
    return { client, identity }
  } catch (error) {
    await client?.end().catch(() => {})
    refuse(
      safeError(
        error,
        config.endpoint.tls === "verify-full"
          ? "tls-or-connection-failed"
          : "connection-failed"
      )
    )
  }
}

async function serverIdentity(client) {
  const {
    rows: [result],
  } = await client
    .query(
      `
    SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster,
      r.rolsuper AS superuser,
      NOT pg_catalog.pg_is_in_recovery() AND
        pg_catalog.current_setting('default_transaction_read_only') = 'off' AS writable
    FROM pg_catalog.pg_roles r WHERE r.rolname = session_user
  `
    )
    .catch(() => refuse("server-identity-capability-missing"))
  return result
}

const markerForRole = (id, key) => `${databaseMarker(id)} (${key})`

async function caFingerprint(config) {
  if (!config.endpoint.caFile) return null
  const bytes = await readFile(config.endpoint.caFile).catch(() =>
    refuse("tls-ca-unavailable")
  )
  return createHash("sha256").update(bytes).digest("hex")
}

async function inspectRoles(client, config, journal, activeMigration = false) {
  const all = Object.values(config.roles)
  const { rows } = await client.query(
    `
    SELECT r.oid::text AS oid, rolname AS name, rolsuper, rolcreatedb, rolcreaterole, rolreplication,
      rolbypassrls, rolcanlogin, rolinherit, rolconnlimit,
      pg_catalog.shobj_description(r.oid,'pg_authid') AS marker,
      EXISTS (SELECT FROM pg_catalog.pg_auth_members m
        WHERE (m.member=r.oid OR m.roleid=r.oid)
          AND NOT ($2 AND m.member=(SELECT oid FROM pg_roles WHERE rolname=$3)
            AND m.roleid=(SELECT oid FROM pg_roles WHERE rolname=$4)
            AND NOT m.admin_option AND NOT m.inherit_option AND m.set_option)) AS membership,
      EXISTS (SELECT FROM pg_catalog.pg_db_role_setting s WHERE s.setrole=r.oid
        AND NOT ($2 AND r.rolname=$3 AND s.setdatabase=(SELECT oid FROM pg_database WHERE datname=$5)
          AND s.setconfig=ARRAY['role=' || $4])) AS unsafe_settings
    FROM pg_catalog.pg_roles r WHERE rolname = ANY($1) ORDER BY rolname
  `,
    [
      all,
      activeMigration,
      config.roles.migration,
      config.roles.owner,
      config.endpoint.database,
    ]
  )
  for (const row of rows) {
    const key = Object.keys(config.roles).find(
      (key) => config.roles[key] === row.name
    )
    if (
      !journal ||
      row.marker !== markerForRole(config.installationId, key) ||
      (journal.roles?.[key] && journal.roles[key] !== row.oid) ||
      row.rolsuper ||
      row.rolcreatedb ||
      row.rolcreaterole ||
      row.rolreplication ||
      row.rolbypassrls ||
      row.rolinherit ||
      row.membership ||
      row.unsafe_settings ||
      row.rolconnlimit !== (key === "runtime" ? 16 : 4) ||
      (key !== "runtime" &&
        row.rolcanlogin &&
        !(activeMigration && key === "migration"))
    ) {
      refuse("unsafe-or-unowned-role")
    }
  }
  if (journal?.roles && rows.length !== all.length)
    refuse("installer-role-missing")
  return rows
}

function checkedJournal(journal, config, cluster) {
  if (!journal) return null
  if (
    journal.version !== 1 ||
    journal.installationId !== config.installationId ||
    journal.cluster !== cluster ||
    journal.database !== config.endpoint.database ||
    journal.host !== config.endpoint.host ||
    journal.port !== config.endpoint.port ||
    !stages.includes(journal.stage) ||
    !["created", "adopted"].includes(journal.origin) ||
    (journal.oid !== null &&
      (typeof journal.oid !== "string" || !/^[1-9]\d{0,9}$/.test(journal.oid)))
  ) {
    refuse("journal-identity-mismatch")
  }
  const roles =
    journal.roles &&
    Object.fromEntries(
      Object.keys(config.roles).map((key) => {
        const oid = journal.roles[key]
        if (typeof oid !== "string" || !/^[1-9]\d{0,9}$/.test(oid))
          refuse("journal-identity-mismatch")
        return [key, oid]
      })
    )
  return {
    version: 1,
    installationId: config.installationId,
    cluster,
    database: config.endpoint.database,
    host: config.endpoint.host,
    port: config.endpoint.port,
    stage: journal.stage,
    origin: journal.origin,
    oid: journal.oid,
    ...(roles ? { roles } : {}),
  }
}

async function targetMetadata(client, config, journal) {
  const {
    rows: [target],
  } = await client.query(
    `
    SELECT d.oid::text AS oid, d.datallowconn AS connectable, d.datistemplate AS template,
      pg_catalog.pg_encoding_to_char(d.encoding) AS encoding, r.rolname AS owner,
      pg_catalog.shobj_description(d.oid,'pg_database') AS marker
    FROM pg_catalog.pg_database d JOIN pg_catalog.pg_roles r ON r.oid=d.datdba WHERE d.datname=$1
  `,
    [config.endpoint.database]
  )
  if (!target) {
    if (journal?.oid || journal?.origin === "adopted")
      refuse("expected-database-missing")
    return null
  }
  if (
    !target.connectable ||
    target.template ||
    target.encoding !== "UTF8" ||
    (target.marker?.length ?? 0) > 4096
  ) {
    refuse("incompatible-database")
  }
  if (journal?.oid && journal.oid !== target.oid)
    refuse("database-identity-mismatch")
  const owned = matchesDatabaseMarker(target.marker, config.installationId)
  if (
    target.marker
      ?.split("\n")
      .some((line) => line.startsWith("DevStation installation ")) &&
    (!owned || !journal || target.owner !== config.roles.owner)
  )
    refuse("database-binding-conflict")
  if (
    journal?.origin === "created" &&
    !owned &&
    (!journal.oid || target.owner !== config.roles.owner)
  ) {
    refuse("ambiguous-database-creation")
  }
  if (
    journal &&
    stages.indexOf(journal.stage) >= stages.indexOf("bound") &&
    !owned
  ) {
    refuse("database-binding-conflict")
  }
  return target
}

async function accessInventory(
  client,
  config,
  legacyOwner,
  interruptedMigration = false
) {
  const { rows } = await client.query(`
    WITH objects AS (
      SELECT 'database' AS kind, datname AS name, datdba AS owner,
        COALESCE(datacl, acldefault('d',datdba)) AS acl FROM pg_database WHERE datname=current_database()
      UNION ALL SELECT 'schema', nspname, nspowner, COALESCE(nspacl,acldefault('n',nspowner))
        FROM pg_namespace WHERE nspname='public'
      UNION ALL SELECT 'table', c.relname, c.relowner, COALESCE(c.relacl,acldefault('r',c.relowner))
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r'
      UNION ALL SELECT 'type', t.typname, t.typowner, COALESCE(t.typacl,acldefault('T',t.typowner))
        FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public' AND t.typtype='e'
    )
    SELECT kind, name, pg_get_userbyid(owner) AS owner, pg_get_userbyid(grantee) AS grantee,
      a.grantee=0 AS public, a.privilege_type AS privilege, a.is_grantable AS grantable
    FROM objects LEFT JOIN LATERAL aclexplode(acl) a ON true
    ORDER BY kind, name, grantee, privilege
  `)
  const principals = new Set([
    legacyOwner,
    config.roles.owner,
    "pg_database_owner",
  ])
  if (
    rows.some(
      (row) =>
        !principals.has(row.owner) ||
        (row.privilege &&
          !row.public &&
          row.grantee !== row.owner &&
          !(
            interruptedMigration &&
            row.grantee === config.roles.migration &&
            row.kind === "database" &&
            row.privilege === "CONNECT" &&
            !row.grantable
          ) &&
          (row.grantee !== config.roles.runtime ||
            row.grantable ||
            !(
              (row.kind === "database" && row.privilege === "CONNECT") ||
              (row.kind === "schema" && row.privilege === "USAGE") ||
              (row.kind === "type" && row.privilege === "USAGE") ||
              (row.kind === "table" &&
                tables.includes(row.name) &&
                ["SELECT", "INSERT", "UPDATE", "DELETE"].includes(
                  row.privilege
                ))
            )))
    )
  )
    refuse("unsafe-target-grants")
  const {
    rows: [extra],
  } = await client.query(
    `
    SELECT EXISTS (SELECT FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND a.attacl IS NOT NULL) AS column_acl,
      EXISTS (SELECT FROM pg_db_role_setting WHERE setdatabase=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND NOT ($1 AND setrole=(SELECT oid FROM pg_roles WHERE rolname=$2) AND setconfig=ARRAY['role=' || $3]))
        AS database_settings
  `,
    [interruptedMigration, config.roles.migration, config.roles.owner]
  )
  if (extra.column_acl || extra.database_settings)
    refuse("unsafe-target-grants")
  return digest(rows)
}

async function inspectSchema(client, expected, version, journal) {
  const fingerprints = expected.catalog[String(Math.floor(version / 10000))]
  const fingerprint = await schemaFingerprint(client)
  const {
    rows: [state],
  } = await client.query(`
    SELECT EXISTS(SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname='_prisma_migrations' AND c.relkind='r') AS history
  `)
  let completed = 0
  if (state.history) {
    if (!fingerprints?.history.includes(fingerprint)) {
      refuse(journal ? "incomplete-or-interrupted" : "incompatible-database")
    }
    const { rows } = await client.query(`
      SELECT migration_name, checksum, finished_at IS NOT NULL AS finished,
        rolled_back_at IS NOT NULL AS rolled_back, applied_steps_count
      FROM public._prisma_migrations ORDER BY started_at, migration_name
    `)
    completed = rows.length
    if (
      rows.some(
        (row, index) =>
          !row.finished ||
          row.rolled_back ||
          row.applied_steps_count !== 1 ||
          row.migration_name !== expected.migrations[index]?.name ||
          !expected.migrations[index].historyHashes.includes(row.checksum)
      )
    ) {
      refuse(
        journal ? "incomplete-or-interrupted" : "incompatible-migration-history"
      )
    }
    if (fingerprint !== fingerprints.history[completed])
      refuse(journal ? "incomplete-or-interrupted" : "schema-drift")
  } else if (fingerprint !== fingerprints?.empty) {
    refuse(journal ? "incomplete-or-interrupted" : "incompatible-database")
  }
  let populated = false
  if (completed) {
    const {
      rows: [row],
    } = await client.query(
      'SELECT EXISTS (SELECT FROM public."Project") AS populated'
    )
    populated = row.populated
  }
  return { fingerprint, completed, populated }
}

async function expectations() {
  const saved = JSON.parse(await readFile(catalogPath, "utf8"))
  const migrations = await migrationInventory()
  if (
    JSON.stringify(saved.migrations) !==
      JSON.stringify(migrations.map(({ contentHash }) => contentHash)) ||
    ["17", "18"].some((major) => {
      const catalog = saved.catalog?.[major]
      return (
        !/^[a-f0-9]{64}$/.test(catalog?.empty ?? "") ||
        !Array.isArray(catalog?.history) ||
        catalog.history.length !== migrations.length + 1 ||
        catalog.history.some((hash) => !/^[a-f0-9]{64}$/.test(hash))
      )
    })
  ) {
    refuse("migration-inventory-mismatch")
  }
  return { migrations, catalog: saved.catalog }
}

async function transaction(client, mode, callback) {
  await client.query(`BEGIN ${mode}`)
  try {
    const result = await callback()
    await client.query("COMMIT")
    return result
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  }
}

async function inspectTarget(
  config,
  targetClient,
  metadata,
  expected,
  server,
  journal,
  signal
) {
  if (!metadata) return null
  const connected =
    targetClient ??
    (
      await connect(
        config,
        config.endpoint.database,
        undefined,
        undefined,
        signal
      )
    ).client
  try {
    return await transaction(
      connected,
      "ISOLATION LEVEL REPEATABLE READ READ ONLY",
      async () => {
        const [identity, targetServer] = await Promise.all([
          connected.query(DATABASE_IDENTITY_QUERY).then(({ rows }) => rows[0]),
          serverIdentity(connected),
        ])
        if (
          identity.oid !== metadata.oid ||
          identity.role !== config.username ||
          identity.marker !== metadata.marker ||
          targetServer.cluster !== server.cluster
        )
          refuse("database-identity-mismatch")
        return {
          ...metadata,
          ...(await inspectSchema(
            connected,
            expected,
            identity.version,
            journal
          )),
          access: await accessInventory(
            connected,
            config,
            metadata.owner,
            journal?.stage === "migrating"
          ),
        }
      }
    )
  } finally {
    if (!targetClient) await connected.end()
  }
}

async function preview(
  config,
  connection,
  expected,
  saved,
  targetClient,
  signal
) {
  const { client, identity } = connection
  const trustFingerprint = await caFingerprint(config)
  const observation = await transaction(
    client,
    "ISOLATION LEVEL REPEATABLE READ READ ONLY",
    async () => {
      const server = await serverIdentity(client)
      const journal = checkedJournal(saved, config, server.cluster)
      const roles = await inspectRoles(
        client,
        config,
        journal,
        journal?.stage === "migrating"
      )
      const metadata = await targetMetadata(client, config, journal)
      return { server, journal, roles, metadata }
    }
  )
  const { server, journal, roles, metadata } = observation
  const target = await inspectTarget(
    config,
    targetClient,
    metadata,
    expected,
    server,
    journal,
    signal
  )
  const classification =
    journal && journal.stage !== "complete"
      ? "interrupted"
      : !target
        ? "absent"
        : !target.completed
          ? "empty"
          : "compatible"
  const pending = expected.migrations
    .slice(target?.completed ?? 0)
    .map(({ name }) => name)
  const operations = [
    ...(!target
      ? ["create-database"]
      : !journal
        ? ["adopt-database"]
        : ["reconcile-installation"]),
    ...(roles.length ? ["verify-scoped-roles"] : ["create-scoped-roles"]),
    ...(pending.length ? ["deploy-reviewed-migrations"] : []),
    "verify-runtime-grants-and-identity",
  ]
  return {
    server,
    journal,
    target,
    roles,
    classification,
    pending,
    operations,
    trustFingerprint,
    confirmation: digest([
      config.installationId,
      config.endpoint,
      identity.version,
      config.username,
      observation,
      target,
      operations,
      trustFingerprint,
    ]),
  }
}

export async function previewDatabase(input, journal) {
  let connection
  try {
    const config = settings(input)
    const signal = AbortSignal.timeout(15_000)
    connection = await connect(config, "postgres", undefined, undefined, signal)
    const result = await preview(
      config,
      connection,
      await expectations(),
      journal,
      undefined,
      signal
    )
    signal.throwIfAborted()
    return {
      classification: result.classification,
      confirmation: result.confirmation,
      database: config.endpoint.database,
      cluster: result.server.cluster,
      serverVersion: connection.identity.version,
      operations: result.operations,
      migrations: result.pending,
      canProvision: result.server.superuser && result.server.writable,
      needsVerifiedBackup: Boolean(
        result.target?.populated && result.pending.length
      ),
    }
  } catch (error) {
    const code = safeError(error)
    if (
      [
        "incompatible-database",
        "incompatible-migration-history",
        "schema-drift",
        "unsafe-target-grants",
        "database-binding-conflict",
        "incomplete-or-interrupted",
        "ambiguous-database-creation",
      ].includes(code)
    ) {
      return {
        classification: [
          "incomplete-or-interrupted",
          "ambiguous-database-creation",
        ].includes(code)
          ? "interrupted"
          : "incompatible",
        canProvision: false,
        code,
      }
    }
    return { classification: "unavailable", canProvision: false, code }
  } finally {
    await connection?.client.end().catch(() => {})
  }
}

function scramVerifier(password) {
  const salt = randomBytes(16)
  const salted = pbkdf2Sync(password, salt, 4096, 32, "sha256")
  try {
    const clientKey = createHmac("sha256", salted).update("Client Key").digest()
    const stored = createHash("sha256").update(clientKey).digest("base64")
    clientKey.fill(0)
    const server = createHmac("sha256", salted)
      .update("Server Key")
      .digest("base64")
    return `SCRAM-SHA-256$4096:${salt.toString("base64")}$${stored}:${server}`
  } finally {
    salted.fill(0)
  }
}

async function createRoles(client, config, password) {
  await transaction(client, "", async () => {
    for (const [key, name] of Object.entries(config.roles)) {
      const verifier =
        key === "runtime"
          ? ` PASSWORD ${pg.escapeLiteral(scramVerifier(password))}`
          : ""
      await client.query(
        `CREATE ROLE ${quote(name)} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT ${key === "runtime" ? 16 : 4}${verifier}`
      )
      await client.query(
        `COMMENT ON ROLE ${quote(name)} IS ${pg.escapeLiteral(markerForRole(config.installationId, key))}`
      )
    }
  })
}

async function lock(client, key) {
  const {
    rows: [{ locked }],
  } = await client.query(
    "SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended($1,0)) AS locked",
    [lockNamespace + key]
  )
  if (!locked) refuse("concurrent-provisioning")
}

async function bindTarget(client, config, metadata) {
  const database = quote(config.endpoint.database)
  const owner = quote(config.roles.owner)
  const marker = matchesDatabaseMarker(metadata.marker, config.installationId)
    ? metadata.marker
    : [metadata.marker, databaseMarker(config.installationId)]
        .filter(Boolean)
        .join("\n")
  await transaction(client, "", async () => {
    await client.query(`ALTER DATABASE ${database} OWNER TO ${owner}`)
    await client.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`)
    await client.query(
      `COMMENT ON DATABASE ${database} IS ${pg.escapeLiteral(marker)}`
    )
    await client.query(`ALTER SCHEMA public OWNER TO ${owner}`)
    await client.query("REVOKE ALL ON SCHEMA public FROM PUBLIC")
    const { rows } = await client.query(`
      SELECT c.relname AS name, 'TABLE' AS kind FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind='r'
      UNION ALL SELECT t.typname, 'TYPE' FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
        WHERE n.nspname='public' AND t.typtype='e'
    `)
    for (const { name, kind } of rows) {
      await client.query(
        `ALTER ${kind} public.${quote(name)} OWNER TO ${owner}`
      )
      await client.query(
        `REVOKE ALL ON ${kind} public.${quote(name)} FROM PUBLIC`
      )
    }
  })
}

async function setMigrationLogin(client, config, password) {
  const role = quote(config.roles.migration)
  const owner = quote(config.roles.owner)
  const database = quote(config.endpoint.database)
  await transaction(client, "", async () => {
    if (password) {
      const expiry = new Date(Date.now() + 300_000).toISOString()
      await client.query(
        `GRANT ${owner} TO ${role} WITH INHERIT FALSE, SET TRUE`
      )
      await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`)
      await client.query(
        `ALTER ROLE ${role} IN DATABASE ${database} SET role TO ${owner}`
      )
      await client.query(
        `ALTER ROLE ${role} LOGIN PASSWORD ${pg.escapeLiteral(scramVerifier(password))} VALID UNTIL ${pg.escapeLiteral(expiry)}`
      )
    } else {
      await client.query(`ALTER ROLE ${role} NOLOGIN PASSWORD NULL`)
      await client.query(
        `ALTER ROLE ${role} IN DATABASE ${database} RESET role`
      )
      await client.query(`REVOKE CONNECT ON DATABASE ${database} FROM ${role}`)
      await client.query(`REVOKE ${owner} FROM ${role}`)
    }
  })
}

async function ensureMigrationDisconnected(client, config) {
  const {
    rows: [row],
  } = await client.query(
    "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE usename=$1) AS active",
    [config.roles.migration]
  )
  if (row.active) refuse("migration-session-still-active")
}

async function grantRuntime(client, config) {
  const runtime = quote(config.roles.runtime)
  await transaction(client, "", async () => {
    await client.query(
      `GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO ${runtime}`
    )
    await client.query(
      `GRANT CONNECT ON DATABASE ${quote(config.endpoint.database)} TO ${runtime}`
    )
    await client.query(`GRANT USAGE ON SCHEMA public TO ${runtime}`)
    await client.query("REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC")
    await client.query(
      `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${runtime}`
    )
    for (const table of tables) {
      await client.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON public.${quote(table)} TO ${runtime}`
      )
    }
    for (const name of [
      "ServiceCategory",
      "PortStrategy",
      "ServiceEnvironment",
    ]) {
      await client.query(`REVOKE ALL ON TYPE public.${quote(name)} FROM PUBLIC`)
      await client.query(
        `GRANT USAGE ON TYPE public.${quote(name)} TO ${runtime}`
      )
    }
    await client.query(`ALTER ROLE ${runtime} LOGIN`)
  })
}

async function requireEnvironmentKey(
  client,
  key,
  authorized,
  required = false,
  inSnapshot = false
) {
  const valid =
    typeof key === "string" &&
    /^[A-Za-z0-9+/]{43}=$/.test(key) &&
    Buffer.from(key, "base64").toString("base64") === key
  if (required && !valid) refuse("environment-key-required")
  if (!valid && key !== undefined) refuse("environment-key-invalid")
  const {
    rows: [{ exists }],
  } = await client.query(
    "SELECT to_regclass('public.\"ServiceEnvironmentVariable\"') IS NOT NULL AS exists"
  )
  if (!exists) return
  const authenticate = async () => {
    await client.query(`DECLARE installer_key_rows NO SCROLL CURSOR FOR
      SELECT id::text, "serviceId"::text, environment::text, key, "encryptedValue"
      FROM public."ServiceEnvironmentVariable" ORDER BY id`)
    const limit = Date.now() + 30_000
    for (;;) {
      if (Date.now() > limit) refuse("environment-key-check-timeout")
      const { rows } = await client.query(
        "FETCH FORWARD 64 FROM installer_key_rows"
      )
      if (!rows.length) break
      if (!valid || !authorized) refuse("environment-key-required")
      for (const row of rows) {
        try {
          verifyEnvironmentValue(
            row.serviceId,
            row.environment,
            row.id,
            row.key,
            row.encryptedValue,
            key
          )
        } catch {
          refuse("environment-key-invalid")
        }
      }
    }
  }
  if (inSnapshot) await authenticate()
  else
    await transaction(
      client,
      "ISOLATION LEVEL REPEATABLE READ READ ONLY",
      authenticate
    )
}

async function verifyConfiguration(input) {
  let client
  try {
    const endpoint = databaseEndpoint(input.endpoint)
    const roles = roleNames(input.installationId)
    if (!secretPattern.test(input.runtimePassword ?? ""))
      refuse("invalid-runtime-credential")
    const config = { endpoint }
    const connection = await connect(
      config,
      endpoint.database,
      roles.runtime,
      input.runtimePassword,
      AbortSignal.timeout(45_000)
    )
    client = connection.client
    const actual = await client.query(CLUSTER_IDENTITY_QUERY)
    if (
      connection.identity.oid !== input.oid ||
      connection.identity.role !== roles.runtime ||
      actual.rows[0]?.cluster !== input.cluster ||
      !matchesDatabaseMarker(connection.identity.marker, input.installationId)
    )
      refuse("database-identity-mismatch")
    await requireEnvironmentKey(
      client,
      input.environmentEncryptionKey,
      true,
      true
    )
    if (input.requireCurrentSchema === true) {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
      await client.query("SET LOCAL search_path = pg_catalog, public")
      const major = String(Math.floor(connection.identity.version / 10000))
      const expected = await expectations()
      if (
        (await schemaFingerprint(client)) !==
        expected.catalog[major]?.history?.at(-1)
      )
        refuse("maintenance-schema-incompatible")
      await client.query("COMMIT")
    }
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      code: safeError(error, "runtime-configuration-check-failed"),
    }
  } finally {
    await client?.end().catch(() => {})
  }
}

async function inspectRecoveredRoles(input) {
  let connection
  try {
    const config = settings(input)
    connection = (
      await connect(
        config,
        "postgres",
        undefined,
        undefined,
        AbortSignal.timeout(15_000)
      )
    ).client
    return await transaction(
      connection,
      "ISOLATION LEVEL REPEATABLE READ READ ONLY",
      async () => {
        const server = await serverIdentity(connection)
        const binding = input.recoveredDatabase
        if (
          !server.superuser ||
          !server.writable ||
          !binding ||
          server.cluster !== binding.cluster
        )
          refuse("database-identity-mismatch")
        const journal = checkedJournal(
          {
            version: 1,
            installationId: config.installationId,
            cluster: server.cluster,
            host: config.endpoint.host,
            port: config.endpoint.port,
            database: config.endpoint.database,
            origin: "adopted",
            stage: "complete",
            oid: binding.oid,
          },
          config,
          server.cluster
        )
        const target = await targetMetadata(connection, config, journal)
        if (target.owner !== config.roles.owner)
          refuse("database-binding-conflict")
        const roles = await inspectRoles(connection, config, journal)
        if (roles.length !== Object.keys(config.roles).length)
          refuse("installer-role-missing")
        return {
          ok: true,
          journal: {
            ...journal,
            roles: Object.fromEntries(
              Object.entries(config.roles).map(([name, role]) => [
                name,
                roles.find(({ name }) => name === role).oid,
              ])
            ),
          },
        }
      }
    )
  } catch (error) {
    return { ok: false, code: safeError(error, "recovered-role-check-failed") }
  } finally {
    await connection?.end().catch(() => {})
  }
}

async function verifyRuntime(config, password, oid, signal) {
  const { client, identity } = await connect(
    config,
    config.endpoint.database,
    config.roles.runtime,
    password,
    signal
  )
  try {
    if (
      identity.role !== config.roles.runtime ||
      identity.oid !== oid ||
      !matchesDatabaseMarker(identity.marker, config.installationId)
    )
      refuse("database-identity-mismatch")
    const {
      rows: [permissions],
    } = await client
      .query(
        `
      SELECT has_database_privilege(current_database(),'CREATE,TEMP') AS database_ddl,
        has_schema_privilege('public','CREATE') AS schema_ddl,
        has_table_privilege('public._prisma_migrations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS history,
        EXISTS(SELECT FROM pg_database WHERE datname<>current_database() AND has_database_privilege(oid,'CREATE')) AS foreign_create
    `
      )
      .catch(() => refuse("runtime-permission-probe-failed"))
    if (Object.values(permissions).some(Boolean))
      refuse("unsafe-runtime-privileges")
    await client.query("BEGIN")
    try {
      const ids = Array.from({ length: 4 }, () => randomUUID())
      await client.query(
        'INSERT INTO public."Project" (id,name,"rootPath","normalizedRootPath","updatedAt") VALUES ($1,$2::text,$2::text,$2::text,now())',
        [ids[0], `installer-${ids[0]}`]
      )
      await client.query(
        `INSERT INTO public."Service" (id,"projectId",name,category,"workingDirectory",executable,"updatedAt")
        VALUES ($1,$2,'installer','BACKEND','installer','installer',now())`,
        [ids[1], ids[0]]
      )
      await client.query(
        `INSERT INTO public."ServiceEnvironmentVariable"
        (id,"serviceId",environment,key,"normalizedKey","encryptedValue",position,"updatedAt")
        VALUES ($1,$2,'DEVELOPMENT','INSTALLER','INSTALLER','fixture',0,now())`,
        [ids[2], ids[1]]
      )
      await client.query(
        `INSERT INTO public."ServicePreCommand" (id,"serviceId",position,executable)
        VALUES ($1,$2,0,'installer')`,
        [ids[3], ids[1]]
      )
      for (const [index, table] of [
        "Project",
        "Service",
        "ServiceEnvironmentVariable",
        "ServicePreCommand",
      ].entries()) {
        const name = `public.${quote(table)}`
        const columns = ["description", "name", "position", "executable"]
        const column = quote(columns[index])
        const { rowCount: read } = await client.query(
          `SELECT id FROM ${name} WHERE id=$1`,
          [ids[index]]
        )
        const { rowCount: updated } = await client.query(
          `UPDATE ${name} SET ${column}=${column} WHERE id=$1`,
          [ids[index]]
        )
        if (read !== 1 || updated !== 1) refuse("runtime-crud-failed")
      }
      for (let index = tables.length - 1; index >= 0; index--) {
        const { rowCount } = await client.query(
          `DELETE FROM public.${quote(tables[index])} WHERE id=$1`,
          [ids[index]]
        )
        if (rowCount !== 1) refuse("runtime-crud-failed")
      }
    } catch (error) {
      refuse(safeError(error, "runtime-crud-failed"))
    } finally {
      await client.query("ROLLBACK")
    }
  } finally {
    await client.end()
  }
}

async function backupDataFingerprint(client, signal) {
  const fingerprint = createHash("sha256")
  const { rows: relations } = await client.query(`
    SELECT n.nspname AS schema, c.relname AS name FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','m')
    AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_(toast|temp_)'
    ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"
  `)
  for (const relation of relations) {
    fingerprint.update(JSON.stringify(relation) + "\n")
    await client.query(`DECLARE installer_backup_rows NO SCROLL CURSOR FOR
      SELECT to_jsonb(t)::text AS record FROM ONLY ${quote(relation.schema)}.${quote(relation.name)} t
      ORDER BY to_jsonb(t)::text COLLATE "C"`)
    for (;;) {
      signal.throwIfAborted()
      const { rows } = await client.query(
        "FETCH FORWARD 128 FROM installer_backup_rows"
      )
      for (const row of rows) fingerprint.update(row.record + "\n")
      if (rows.length < 128) break
    }
    await client.query("CLOSE installer_backup_rows")
  }
  return fingerprint.digest("hex")
}

async function verifyUpgradeRestore(
  config,
  source,
  approved,
  upgrade,
  key,
  signal
) {
  const proof = upgrade.backup
  if (
    !proof ||
    !/^devstation_restore_[a-z0-9_]{1,44}$/.test(proof.database ?? "") ||
    proof.database === config.endpoint.database ||
    !/^[a-f0-9]{64}$/.test(proof.archiveSha256 ?? "") ||
    Date.now() - proof.verifiedAt > 30 * 60_000 ||
    proof.verifiedAt > Date.now() ||
    !Number.isSafeInteger(proof.verifiedAt)
  )
    refuse("verified-backup-required")
  const restore = await connect(
    config,
    proof.database,
    undefined,
    undefined,
    signal
  )
  try {
    if (
      restore.identity.oid === approved.target.oid ||
      restore.identity.oid !== proof.oid ||
      restore.identity.version !== approved.version ||
      (await serverIdentity(restore.client)).cluster !==
        approved.server.cluster ||
      matchesDatabaseMarker(restore.identity.marker, config.installationId)
    )
      refuse("backup-restore-identity-mismatch")
    const snapshot = (client, validate) =>
      transaction(
        client,
        "ISOLATION LEVEL REPEATABLE READ READ ONLY",
        async () => {
          await client.query("SET LOCAL search_path = pg_catalog, public")
          await client.query("SET LOCAL TIME ZONE 'UTC'")
          if (validate)
            await requireEnvironmentKey(client, key, true, true, true)
          return {
            schema: await schemaFingerprint(client, { logicalColumns: true }),
            data: await backupDataFingerprint(client, signal),
          }
        }
      )
    const original = await snapshot(source, false)
    const restored = await snapshot(restore.client, true)
    if (original.schema !== restored.schema || original.data !== restored.data)
      refuse("backup-restore-content-mismatch")
  } finally {
    await restore.client.end()
  }
}

export async function provisionDatabase(
  input,
  authorization,
  { journal: saved, checkpoint, verifyBackup, upgrade } = {}
) {
  let maintenance,
    target,
    current,
    config,
    timer,
    migrationActivated = false
  let failure
  let phase = "validation"
  const controller = new AbortController()
  try {
    if (
      !authorization ||
      typeof authorization.confirmation !== "string" ||
      typeof checkpoint !== "function" ||
      !secretPattern.test(input.runtimePassword ?? "")
    )
      refuse("authorization-required")
    config = settings(input)
    const expected = await expectations()
    const connection = await connect(config, "postgres")
    maintenance = connection.client
    await lock(maintenance, config.endpoint.database)
    const before = await preview(config, connection, expected, saved)
    if (before.target) {
      target = (await connect(config, config.endpoint.database)).client
      await lock(target, config.endpoint.database)
    }
    const approved = await preview(config, connection, expected, saved, target)
    if (!approved.server.superuser || !approved.server.writable)
      refuse("provisioning-capability-missing")
    if (
      approved.confirmation !== authorization.confirmation ||
      before.confirmation !== approved.confirmation
    ) {
      refuse("preview-changed")
    }
    if (upgrade) {
      const major = String(Math.floor(connection.identity.version / 10000))
      if (
        !approved.journal?.roles ||
        !approved.target ||
        approved.server.cluster !== upgrade.cluster ||
        approved.target.oid !== upgrade.oid ||
        !Number.isSafeInteger(upgrade.sourceCount) ||
        upgrade.sourceCount < 1 ||
        upgrade.sourceCount >= expected.migrations.length ||
        upgrade.sourceFingerprints?.[major] !==
          expected.catalog[major]?.history[upgrade.sourceCount]
      )
        refuse("invalid-upgrade-history")
      if (upgrade.interrupted === true) {
        if (approved.target.completed !== expected.migrations.length)
          refuse("schema-recovery-required")
      } else {
        if (
          (approved.journal.stage !== "complete" &&
            !(
              upgrade.priorAuthorization === true &&
              approved.journal.stage === "migrating"
            )) ||
          approved.target.completed !== upgrade.sourceCount
        )
          refuse("invalid-upgrade-history")
        await verifyUpgradeRestore(
          config,
          target,
          { ...approved, version: connection.identity.version },
          upgrade,
          input.environmentEncryptionKey,
          AbortSignal.timeout(45_000)
        )
      }
    }
    if (
      !upgrade &&
      approved.target?.populated &&
      approved.pending.length &&
      !(await verifyBackup?.({
        cluster: approved.server.cluster,
        oid: approved.target.oid,
      }))
    )
      refuse("verified-backup-required")
    if (target) {
      const {
        rows: [activity],
      } = await target.query(`
        SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database()
          AND pid<>pg_backend_pid() AND backend_type='client backend') AS in_use
      `)
      if (activity.in_use) refuse("target-in-use")
      await requireEnvironmentKey(
        target,
        input.environmentEncryptionKey,
        input.allowKeyImport === true
      )
    }
    if (
      approved.roles.some(
        (role) => role.name === config.roles.runtime && role.rolcanlogin
      )
    ) {
      const prior = await connect(
        config,
        config.endpoint.database,
        config.roles.runtime,
        input.runtimePassword
      )
      await prior.client.end()
    }
    // Session-local settings only. PostgreSQL receives SCRAM verifiers, never plaintext role passwords.
    await maintenance.query(`SET log_statement TO 'none'; SET log_min_error_statement TO 'panic';
      SET log_min_duration_statement TO -1; SET log_min_duration_sample TO -1; SET log_duration TO off`)
    async function record(stage, extra = {}) {
      const next = {
        version: 1,
        installationId: config.installationId,
        cluster: approved.server.cluster,
        host: config.endpoint.host,
        port: config.endpoint.port,
        database: config.endpoint.database,
        origin:
          approved.journal?.origin ?? (approved.target ? "adopted" : "created"),
        oid: current?.oid ?? approved.target?.oid ?? null,
        ...current,
        stage,
        ...extra,
      }
      try {
        await checkpoint(structuredClone(next))
      } catch {
        refuse("journal-checkpoint-failed")
      }
      current = next
    }
    current = approved.journal
    phase = "role-preparation"
    if (approved.journal?.stage === "migrating") {
      await setMigrationLogin(maintenance, config)
      await ensureMigrationDisconnected(maintenance, config)
    }
    if (!approved.roles.length) {
      await record("roles-intent")
      await createRoles(maintenance, config, input.runtimePassword)
    }
    const roles = await inspectRoles(
      maintenance,
      config,
      current ?? approved.journal
    )
    const roleOids = Object.fromEntries(
      Object.entries(config.roles).map(([key, name]) => [
        key,
        roles.find((r) => r.name === name).oid,
      ])
    )
    let metadata = approved.target
    phase = "database-binding"
    if (!metadata) {
      await record("database-intent", { roles: roleOids })
      await maintenance.query(
        `CREATE DATABASE ${quote(config.endpoint.database)} OWNER ${quote(config.roles.owner)} TEMPLATE template0 ENCODING 'UTF8'`
      )
      const result = await maintenance.query(
        "SELECT oid::text AS oid FROM pg_database WHERE datname=$1",
        [config.endpoint.database]
      )
      await record("database-known", {
        oid: result.rows[0].oid,
        roles: roleOids,
      })
      target = (await connect(config, config.endpoint.database)).client
      await lock(target, config.endpoint.database)
      metadata = await targetMetadata(maintenance, config, current)
      const fresh = await inspectTarget(
        config,
        target,
        metadata,
        expected,
        approved.server,
        current
      )
      if (fresh.completed) refuse("new-database-not-empty")
    } else if (!current) {
      await record("database-known", { oid: metadata.oid, roles: roleOids })
    }
    if (!upgrade) {
      await bindTarget(target, config, metadata)
      await record("bound", { oid: metadata.oid, roles: roleOids })
    }
    if (!upgrade?.interrupted) await record("migrating")
    phase = "migration"
    if (!upgrade?.interrupted) {
      const password = randomBytes(36).toString("base64url")
      migrationActivated = true
      await setMigrationLogin(maintenance, config, password)
      let probing = false
      timer = setInterval(async () => {
        if (probing) return
        probing = true
        try {
          await Promise.all([
            maintenance.query("SELECT 1"),
            target.query("SELECT 1"),
          ])
        } catch {
          controller.abort()
        } finally {
          probing = false
        }
      }, 1_000)
      const migration = await connect(
        config,
        config.endpoint.database,
        config.roles.migration,
        password
      )
      try {
        if (
          migration.identity.role !== config.roles.owner ||
          migration.identity.oid !== metadata.oid ||
          !matchesDatabaseMarker(
            migration.identity.marker,
            config.installationId
          )
        )
          refuse("migration-identity-mismatch")
      } finally {
        await migration.client.end()
      }
      if (upgrade) {
        try {
          await checkpoint(structuredClone(current), "migration-start")
        } catch {
          refuse("journal-checkpoint-failed")
        }
      }
      for (const action of approved.pending.length
        ? ["deploy", "status"]
        : ["status"]) {
        if ((await caFingerprint(config)) !== approved.trustFingerprint)
          refuse("tls-ca-changed")
        await runInstallerMigration(
          action,
          config.endpoint,
          config.installationId,
          password,
          controller.signal
        ).catch(() =>
          refuse(
            controller.signal.aborted
              ? "database-lock-lost"
              : `prisma-${action}-failed`
          )
        )
      }
      clearInterval(timer)
      if (controller.signal.aborted) refuse("database-lock-lost")
      await setMigrationLogin(maintenance, config)
      migrationActivated = false
      await ensureMigrationDisconnected(maintenance, config)
    }
    phase = "schema-verification"
    const final = await inspectSchema(
      target,
      expected,
      connection.identity.version,
      current
    )
    if (final.completed !== expected.migrations.length)
      refuse("incomplete-or-interrupted")
    phase = "runtime-grants"
    await grantRuntime(target, config)
    await inspectRoles(maintenance, config, current)
    phase = "runtime-verification"
    await verifyRuntime(
      config,
      input.runtimePassword,
      current.oid,
      controller.signal
    )
    await record("complete")
    return {
      ok: true,
      cluster: approved.server.cluster,
      oid: current.oid,
      database: config.endpoint.database,
      host: config.endpoint.host,
      port: config.endpoint.port,
      tls: config.endpoint.tls,
      installationId: config.installationId,
      runtimeUsername: config.roles.runtime,
      migrations: final.completed,
    }
  } catch (error) {
    failure = {
      ok: false,
      code: safeError(error),
      phase,
      recoveryRequired: Boolean(current || saved),
      stage:
        current?.stage ??
        (stages.includes(saved?.stage) ? saved.stage : undefined),
    }
  } finally {
    clearInterval(timer)
    if (migrationActivated) {
      try {
        await setMigrationLogin(maintenance, config)
      } catch {
        if (failure) failure.migrationCleanupRequired = true
      }
    }
    await Promise.allSettled([target?.end(), maintenance?.end()])
  }
  return failure
}

// Each record is one bounded newline-delimited JSON frame on redirected private pipes.
// The next-stage caller acknowledges each checkpoint only after durable storage.
async function helper() {
  if (
    process.stdin.isTTY ||
    process.stdout.isTTY ||
    process.argv.length !== 2
  ) {
    process.exitCode = 1
    return
  }
  const chunks = process.stdin[Symbol.asyncIterator]()
  let pending = Buffer.alloc(0)
  async function receive() {
    while (!pending.includes(10)) {
      const frame = await chunks.next()
      if (frame.done || pending.length + frame.value.length > 64_000)
        refuse("invalid-helper-frame")
      pending = Buffer.concat([pending, frame.value])
    }
    const end = pending.indexOf(10)
    const line = pending.subarray(0, end)
    pending = pending.subarray(end + 1)
    try {
      return JSON.parse(line.toString("utf8"))
    } finally {
      line.fill(0)
    }
  }
  function send(message) {
    return new Promise((resolve, reject) =>
      process.stdout.write(JSON.stringify(message) + "\n", (error) =>
        error ? reject(error) : resolve()
      )
    )
  }
  try {
    const request = await receive()
    let result
    if (request.operation === "preview")
      result = await previewDatabase(request.input, request.journal)
    else if (request.operation === "verify-configuration")
      result = await verifyConfiguration(request.input)
    else if (request.operation === "inspect-recovered-roles")
      result = await inspectRecoveredRoles(request.input)
    else if (["provision", "schema-upgrade"].includes(request.operation)) {
      let sequence = 0
      result = await provisionDatabase(request.input, request.authorization, {
        journal: request.journal,
        upgrade:
          request.operation === "schema-upgrade"
            ? (request.input.upgrade ?? {})
            : undefined,
        checkpoint: async (state, transition) => {
          const id = ++sequence
          await send({
            type: "checkpoint",
            id,
            state: transition ? { ...state, transition } : state,
          })
          let timer
          try {
            const timeout = new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error()), 10_000)
            })
            const acknowledgement = await Promise.race([receive(), timeout])
            if (acknowledgement?.type !== "ack" || acknowledgement.id !== id)
              refuse("invalid-journal-acknowledgement")
          } finally {
            clearTimeout(timer)
          }
        },
      })
    } else refuse("invalid-helper-operation")
    await send({ type: "result", result })
    request.input = undefined
  } catch (error) {
    await send({
      type: "result",
      result: { ok: false, code: safeError(error, "invalid-helper-request") },
    })
    process.exitCode = 1
  } finally {
    pending.fill(0)
    process.stdin.destroy()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await helper()
