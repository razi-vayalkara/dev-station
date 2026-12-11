import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  installerMigrationUrl,
  roleNames,
} from "../lib/persistence/installed-database.ts"

const root = fileURLToPath(new URL("../", import.meta.url))
const migrationPath = join(root, "prisma", "migrations")
export const catalogPath = join(
  root,
  "scripts",
  "windows-installer-schema.json"
)
const baseline = [
  "20261127160000_init",
  "20261127160100_reject_whitespace_only_fields",
  "20261129120000_structured_port_arguments",
  "20261202120000_service_environments",
  "20261203120000_service_pre_commands",
]
const hash = (value) => createHash("sha256").update(value).digest("hex")

export async function migrationInventory() {
  const entries = (await readdir(migrationPath, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  if (
    baseline.some((name, index) => entries[index] !== name) ||
    entries.some((name) => !/^\d{14}_[a-z_]{1,48}$/.test(name))
  )
    throw new Error("Unexpected migration inventory.")
  return Promise.all(
    entries.map(async (name) => {
      const sql = await readFile(
        join(migrationPath, name, "migration.sql"),
        "utf8"
      )
      const lf = sql.replaceAll("\r\n", "\n")
      return {
        name,
        contentHash: hash(lf),
        historyHashes: [hash(lf), hash(lf.replaceAll("\n", "\r\n"))],
      }
    })
  )
}

// Object definitions are collected under a fixed search_path. Ownership and ACLs are
// deliberately checked separately so supported older installations can be adopted.
export async function schemaFingerprint(
  client,
  { logicalColumns = false } = {}
) {
  const { rows } = await client.query(`
    WITH user_ns AS (
      SELECT oid, nspname FROM pg_namespace WHERE nspname NOT IN ('pg_catalog', 'information_schema')
        AND nspname !~ '^pg_(toast|temp_)'
    ), objects AS (
      SELECT jsonb_build_array('namespace', nspname) AS item FROM user_ns
      UNION ALL SELECT jsonb_build_array('extension', extname, extversion, nspname)
        FROM pg_extension JOIN pg_namespace ON pg_namespace.oid = extnamespace
      UNION ALL SELECT jsonb_build_array('relation', n.nspname, c.relname, c.relkind, c.relpersistence,
        c.relrowsecurity, c.relforcerowsecurity, c.relispartition, c.reloptions)
        FROM user_ns n JOIN pg_class c ON c.relnamespace = n.oid WHERE c.relkind <> 'i'
      UNION ALL SELECT jsonb_build_array('column', n.nspname, c.relname,
        ${logicalColumns ? "row_number() OVER (PARTITION BY c.oid ORDER BY a.attnum)" : "a.attnum"}, a.attname,
        format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity, a.attgenerated, a.attisdropped,
        co.collname, pg_get_expr(d.adbin, d.adrelid))
        FROM user_ns n JOIN pg_class c ON c.relnamespace = n.oid
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
        LEFT JOIN pg_collation co ON co.oid = a.attcollation
        WHERE c.relkind <> 'i'
      UNION ALL SELECT jsonb_build_array('constraint', n.nspname, c.conname, c.contype,
        c.conrelid::regclass::text, c.contypid::regtype::text, pg_get_constraintdef(c.oid),
        c.convalidated, c.condeferrable, c.condeferred)
        FROM user_ns n JOIN pg_constraint c ON c.connamespace = n.oid WHERE c.contype <> 'n' OR NOT c.convalidated
      UNION ALL SELECT jsonb_build_array('index', n.nspname, c.relname, pg_get_indexdef(c.oid), i.indisvalid, i.indisready)
        FROM user_ns n JOIN pg_class c ON c.relnamespace = n.oid JOIN pg_index i ON i.indexrelid = c.oid
      UNION ALL SELECT jsonb_build_array('type', n.nspname, t.typname, t.typtype, format_type(t.typbasetype, t.typtypmod),
        (SELECT jsonb_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid))
        FROM user_ns n JOIN pg_type t ON t.typnamespace = n.oid WHERE t.typtype <> 'c' AND t.typelem = 0
      UNION ALL SELECT jsonb_build_array('routine', n.nspname, p.proname, p.oid::regprocedure::text, p.prokind, p.prosrc)
        FROM user_ns n JOIN pg_proc p ON p.pronamespace = n.oid
      UNION ALL SELECT jsonb_build_array('trigger', n.nspname, c.relname, pg_get_triggerdef(t.oid), t.tgenabled)
        FROM user_ns n JOIN pg_class c ON c.relnamespace = n.oid JOIN pg_trigger t ON t.tgrelid = c.oid
        WHERE NOT t.tgisinternal
      UNION ALL SELECT jsonb_build_array('rule', n.nspname, c.relname, pg_get_ruledef(r.oid), r.ev_enabled)
        FROM user_ns n JOIN pg_class c ON c.relnamespace = n.oid JOIN pg_rewrite r ON r.ev_class = c.oid
      UNION ALL SELECT jsonb_build_array('policy', n.nspname, c.relname, p.polname)
        FROM user_ns n JOIN pg_class c ON c.relnamespace = n.oid JOIN pg_policy p ON p.polrelid = c.oid
      UNION ALL SELECT jsonb_build_array('event-trigger', evtname) FROM pg_event_trigger
      UNION ALL SELECT jsonb_build_array('publication', pubname) FROM pg_publication
      UNION ALL SELECT jsonb_build_array('default-acl', d.oid::text) FROM pg_default_acl d
    ) SELECT item::text AS item FROM objects
  `)
  return hash(JSON.stringify(rows.map(({ item }) => item).sort()))
}

export function runInstallerMigration(
  action,
  endpoint,
  installationId,
  password,
  signal
) {
  if (!["deploy", "status"].includes(action))
    throw new Error("Invalid migration command.")
  signal?.throwIfAborted()
  const { migration } = roleNames(installationId)
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(SystemRoot|windir|SystemDrive|COMSPEC|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA)$/i.test(
        name
      )
    )
  )
  const windows = process.env.SystemRoot ?? "C:\\Windows"
  Object.assign(env, {
    PATH: join(windows, "System32"),
    NODE_ENV: "production",
    JITI_FS_CACHE: "false",
    CHECKPOINT_DISABLE: "1",
    PRISMA_HIDE_UPDATE_MESSAGE: "1",
    PRISMA_SCHEMA_ENGINE_BINARY: join(
      root,
      "node_modules",
      "@prisma",
      "engines",
      "schema-engine-windows.exe"
    ),
    DATABASE_URL: installerMigrationUrl(endpoint, migration, password),
    DEVSTATION_MIGRATION_TARGET: JSON.stringify({ endpoint, installationId }),
  })
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        join(root, "node_modules", "prisma", "build", "index.js"),
        "migrate",
        action,
        "--config",
        join(root, "prisma7.installer.config.ts"),
      ],
      { cwd: root, env, stdio: "ignore", windowsHide: true }
    )
    let interrupted = false
    const stop = () => {
      if (!child.pid || child.exitCode !== null || interrupted) return
      interrupted = true
      execFile(
        join(windows, "System32", "taskkill.exe"),
        ["/pid", String(child.pid), "/t", "/f"],
        { windowsHide: true, timeout: 8_000 },
        (error) => {
          if (error) child.kill()
        }
      )
    }
    const timer = setTimeout(stop, 120_000)
    signal?.addEventListener("abort", stop, { once: true })
    function finish(ok) {
      clearTimeout(timer)
      signal?.removeEventListener("abort", stop)
      if (ok) resolve()
      else
        reject(
          new Error(
            interrupted
              ? "Migration interrupted."
              : `Prisma migration ${action} failed.`
          )
        )
    }
    child.once("error", () => finish(false))
    child.once("close", (code) => finish(code === 0 && !interrupted))
  })
}
