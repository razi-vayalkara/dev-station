import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3"
import { PrismaClient } from "../../generated/sqlite/client.ts"
import type { PrismaClient as LegacyClient } from "../../generated/prisma/client.ts"
import { getDatabaseClient, disconnectDatabaseClient } from "./client.ts"
import { nativeBinding, openRuntimeSqlite } from "./sqlite-runtime.mjs"

let sqlite: PrismaClient | undefined

export async function connectApplicationDatabase() {
  if (process.env.DEVSTATION_DATABASE_MODE !== "sqlite") return
  const path = openRuntimeSqlite(process.env)
  const factory = new PrismaBetterSqlite3({
    url: path,
    nativeBinding,
    fileMustExist: true,
    timeout: 100,
  })
  const database = new PrismaClient({
    adapter: {
      provider: factory.provider,
      adapterName: factory.adapterName,
      async connect() {
        const adapter = await factory.connect()
        try {
          await adapter.executeScript(
            "PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 100;"
          )
          return adapter
        } catch (error) {
          await adapter.dispose()
          throw error
        }
      },
    },
  })
  try {
    await database.$connect()
    await database.$queryRaw`SELECT 1`
    sqlite = database
  } catch (error) {
    await database.$disconnect()
    throw error
  }
}

export async function disconnectApplicationDatabase() {
  const database = sqlite
  sqlite = undefined
  if (database) await database.$disconnect()
  else await disconnectDatabaseClient()
}

export function isSqliteApplicationDatabase(database: LegacyClient) {
  return database === (sqlite as unknown)
}

export function getApplicationDatabase(): LegacyClient {
  if (process.env.DEVSTATION_DATABASE_MODE === "sqlite") {
    if (!sqlite) throw new Error("SQLite application storage is unavailable.")
    // The temporary legacy repository contract uses PostgreSQL list types. The
    // SQLite schema and its triggers enforce the same string-array contract.
    return sqlite as unknown as LegacyClient
  }
  return getDatabaseClient()
}
