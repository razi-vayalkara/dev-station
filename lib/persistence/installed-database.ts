import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { isIP } from "node:net"
import { isAbsolute, win32 } from "node:path"
import { checkServerIdentity } from "node:tls"
import type { ClientBase, ClientConfig } from "pg"

export const DATABASE_IDENTITY_QUERY = `
  SELECT d.datname AS name, d.oid::text AS oid, session_user::text AS login,
    current_user::text AS role, pg_catalog.shobj_description(d.oid, 'pg_database') AS marker,
    pg_catalog.current_setting('server_version_num')::integer AS version,
    pg_catalog.inet_server_addr()::text AS address, pg_catalog.inet_server_port() AS port,
    (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid = pg_catalog.pg_backend_pid()) AS tls
  FROM pg_catalog.pg_database d WHERE d.datname = current_database()
`
export const CLUSTER_IDENTITY_QUERY =
  "SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster"
export const INSTALLED_READINESS_QUERY = `SELECT identity.*, cluster.cluster
  FROM (${DATABASE_IDENTITY_QUERY}) identity CROSS JOIN (${CLUSTER_IDENTITY_QUERY}) cluster`

export type DatabaseEndpoint = {
  host: string
  port: number
  database: string
  tls: "disable" | "verify-full"
  caFile?: string
}

export type DatabaseIdentity = {
  name: string
  oid: string
  login: string
  role: string
  marker: string | null
  version: number
  address: string
  port: number
  tls: boolean
}

export const databaseMarker = (id: string) =>
  `DevStation installation v1: ${id}`
export const matchesDatabaseMarker = (marker: string | null, id: string) =>
  marker
    ?.split("\n")
    .filter((line) => line.startsWith("DevStation installation "))
    .join("\n") === databaseMarker(id)
export const installationIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const roleNames = (id: string) => {
  if (!installationIdPattern.test(id))
    throw new Error("Invalid installation identity.")
  const suffix = id.replaceAll("-", "")
  return {
    owner: `ds_o_${suffix}`,
    runtime: `ds_r_${suffix}`,
    migration: `ds_m_${suffix}`,
  }
}
const loopback = (host: string) => host === "127.0.0.1" || host === "::1"
export const supportedPostgresVersion = (version: unknown) =>
  typeof version === "number" &&
  Number.isInteger(version) &&
  version >= 170000 &&
  version < 190000

export function validateDatabaseName(name: unknown): string {
  if (
    typeof name !== "string" ||
    !/^[a-z][a-z0-9_]{0,62}$/.test(name) ||
    name.startsWith("pg_") ||
    ["postgres", "template0", "template1", "devstation_test"].includes(name)
  ) {
    throw new Error("Invalid installer database name.")
  }
  return name
}

export function databaseEndpoint(
  input: Partial<DatabaseEndpoint>
): DatabaseEndpoint {
  const host =
    typeof input.host === "string"
      ? input.host.toLowerCase()
      : (input.host ?? "127.0.0.1")
  const port = input.port ?? 5432
  const database = validateDatabaseName(input.database ?? "devstation")
  const tls = input.tls ?? (loopback(host) ? "disable" : "verify-full")
  const dnsName =
    typeof host === "string" &&
    host.length <= 253 &&
    host
      .split(".")
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    !/^[0-9.]+$/.test(host)
  if (
    !(typeof host === "string" && (isIP(host) || dnsName)) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    (tls !== "verify-full" && (tls !== "disable" || !loopback(host))) ||
    (input.caFile !== undefined &&
      (tls !== "verify-full" ||
        typeof input.caFile !== "string" ||
        !isAbsolute(input.caFile) ||
        (process.platform === "win32" &&
          (!/^[a-z]:\\/i.test(input.caFile) ||
            win32.normalize(input.caFile) !== input.caFile ||
            input.caFile.slice(2).includes(":"))) ||
        /[\x00-\x1f]/.test(input.caFile)))
  ) {
    throw new Error("Invalid PostgreSQL endpoint or TLS policy.")
  }
  return {
    host,
    port,
    database,
    tls,
    ...(input.caFile ? { caFile: input.caFile } : {}),
  }
}

export function postgresClientConfig(
  endpoint: DatabaseEndpoint,
  user: string,
  password: string,
  database = endpoint.database
): ClientConfig {
  const { host, port, tls, caFile } = endpoint
  return {
    host,
    port,
    database,
    user,
    password,
    ssl:
      tls === "disable"
        ? false
        : {
            rejectUnauthorized: true,
            minVersion: "TLSv1.2",
            ...(caFile ? { ca: readFileSync(caFile, "utf8") } : {}),
            checkServerIdentity: (_, certificate) =>
              checkServerIdentity(host, certificate),
          },
    sslnegotiation: "postgres",
    options: "-c search_path=pg_catalog,public",
    client_encoding: "UTF8",
    application_name: "DevStation",
    connectionTimeoutMillis: 4_000,
    statement_timeout: 4_500,
    lock_timeout: 4_000,
    query_timeout: 5_000,
    idle_in_transaction_session_timeout: 10_000,
  }
}

export function verifyEndpointIdentity(
  endpoint: DatabaseEndpoint,
  actual: DatabaseIdentity
) {
  if (
    !actual ||
    actual.port !== endpoint.port ||
    actual.tls !== (endpoint.tls === "verify-full") ||
    typeof actual.address !== "string" ||
    !actual.address ||
    (loopback(endpoint.host) && !loopback(actual.address.replace(/\/\d+$/, "")))
  ) {
    throw new Error("PostgreSQL transport identity mismatch.")
  }
}

export function installerMigrationUrl(
  endpoint: DatabaseEndpoint,
  user: string,
  password: string
): string {
  const host = isIP(endpoint.host) === 6 ? `[${endpoint.host}]` : endpoint.host
  const query = new URLSearchParams({
    schema: "public",
    connect_timeout: "4",
    socket_timeout: "20",
    sslmode: endpoint.tls === "disable" ? "disable" : "require",
  })
  if (endpoint.tls === "verify-full") {
    query.set("sslaccept", "strict")
    if (endpoint.caFile) query.set("sslcert", endpoint.caFile)
  }
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${endpoint.port}/${endpoint.database}?${query}`
}

export function installedDatabasePoolConfig(env: NodeJS.ProcessEnv) {
  if (env.NODE_ENV === "test" || env.DEVSTATION_DATABASE_MODE !== "installed")
    return undefined
  const id = env.DEVSTATION_DATABASE_INSTALLATION_ID ?? ""
  const expected = env.DEVSTATION_DATABASE_NAME
  const oid = env.DEVSTATION_DATABASE_OID
  const cluster = env.DEVSTATION_DATABASE_CLUSTER
  const port = env.DEVSTATION_DATABASE_PORT
  const tls = env.DEVSTATION_DATABASE_TLS
  const host = env.DEVSTATION_DATABASE_HOST
  const roles = roleNames(id)
  let password: string
  let endpoint: DatabaseEndpoint
  try {
    if (
      !expected ||
      !oid ||
      !cluster ||
      !/^[1-9]\d{0,19}$/.test(cluster) ||
      BigInt(cluster) > BigInt("18446744073709551615") ||
      !/^[1-9]\d{0,9}$/.test(oid) ||
      Number(oid) > 0xffffffff ||
      !host ||
      !port ||
      !/^\d{1,5}$/.test(port) ||
      (tls !== "disable" && tls !== "verify-full")
    )
      throw new Error()
    const url = new URL(env.DATABASE_URL ?? "")
    endpoint = databaseEndpoint({
      host,
      port: Number(port),
      database: expected,
      tls,
      caFile: env.DEVSTATION_DATABASE_CA_FILE,
    })
    if (Boolean(endpoint.caFile) !== Boolean(env.DEVSTATION_DATABASE_CA_SHA256))
      throw new Error()
    if (
      url.protocol !== "postgresql:" ||
      url.hostname.replace(/^\[|\]$/g, "").toLowerCase() !== endpoint.host ||
      Number(url.port) !== endpoint.port ||
      url.pathname !== `/${expected}` ||
      url.username !== roles.runtime ||
      url.search ||
      url.hash ||
      !url.password
    )
      throw new Error()
    password = decodeURIComponent(url.password)
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(password)) throw new Error()
  } catch {
    throw new Error("Invalid installed PostgreSQL registration.")
  }
  const config = postgresClientConfig(endpoint, roles.runtime, password)
  if (
    endpoint.caFile &&
    (typeof config.ssl !== "object" ||
      typeof config.ssl.ca !== "string" ||
      createHash("sha256").update(config.ssl.ca).digest("hex") !==
        env.DEVSTATION_DATABASE_CA_SHA256)
  )
    throw new Error("Invalid installed PostgreSQL certificate.")
  return {
    ...config,
    onConnect: async (client: ClientBase) => {
      const {
        rows: [identity],
      } = await client.query<InstalledDatabaseIdentity>(
        INSTALLED_READINESS_QUERY
      )
      verifyInstalledDatabaseIdentity(env, identity)
    },
  }
}

export type InstalledDatabaseIdentity = DatabaseIdentity & { cluster: string }

export function verifyInstalledDatabaseIdentity(
  env: NodeJS.ProcessEnv,
  identity: InstalledDatabaseIdentity
) {
  const id = env.DEVSTATION_DATABASE_INSTALLATION_ID ?? ""
  const role = roleNames(id).runtime
  const endpoint = databaseEndpoint({
    host: env.DEVSTATION_DATABASE_HOST,
    database: env.DEVSTATION_DATABASE_NAME,
    port: Number(env.DEVSTATION_DATABASE_PORT),
    tls: env.DEVSTATION_DATABASE_TLS as DatabaseEndpoint["tls"],
  })
  verifyEndpointIdentity(endpoint, identity)
  if (
    identity.name !== endpoint.database ||
    identity.cluster !== env.DEVSTATION_DATABASE_CLUSTER ||
    identity.oid !== env.DEVSTATION_DATABASE_OID ||
    !matchesDatabaseMarker(identity.marker, id) ||
    identity.login !== role ||
    identity.role !== role ||
    !supportedPostgresVersion(identity.version)
  )
    throw new Error("Installed PostgreSQL identity mismatch.")
}
