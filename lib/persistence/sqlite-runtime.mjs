import Database from "better-sqlite3"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { openActiveSqliteGeneration } from "./sqlite-cutover.mjs"

export const nativeBinding = join(
  dirname(
    createRequire(import.meta.url).resolve("better-sqlite3/package.json")
  ),
  "build",
  "Release",
  "better_sqlite3.node"
)

export function openRuntimeSqlite(env) {
  if (env.DEVSTATION_LAUNCHER_MODE !== "1" || env.DATABASE_URL)
    throw new Error(
      "SQLite startup requires a verified launcher configuration."
    )
  const {
    DEVSTATION_SQLITE_ROOT: root,
    DEVSTATION_SQLITE_INSTALLATION: installation,
    DEVSTATION_SQLITE_GENERATION: generation,
    DEVSTATION_SQLITE_SOURCE: sourceFingerprint,
    DEVSTATION_ENV_ENCRYPTION_KEY: key,
  } = env
  // The launcher verifies the DPAPI selection and Windows ACL while holding
  // ownership, then provides this configuration through the owned child environment.
  const database = openActiveSqliteGeneration({
    Database,
    nativeBinding,
    root,
    key,
    identity: { installation, generation, sourceFingerprint },
    verifyPrivateStorage: (candidate) => candidate === root,
  })
  database.close()
  return join(root, generation + ".sqlite")
}
