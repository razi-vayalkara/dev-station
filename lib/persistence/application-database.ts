import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3"
import { PrismaClient } from "../../generated/sqlite/client.ts"
import { nativeBinding, openRuntimeSqlite } from "./sqlite-runtime.mjs"

let applicationDatabase: PrismaClient | undefined

export function createSqliteClient(path: string): PrismaClient {
  const factory = new PrismaBetterSqlite3({
    url: path,
    nativeBinding,
    fileMustExist: true,
    timeout: 100,
  })
  return new PrismaClient({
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
}

export async function connectApplicationDatabase() {
  const path = openRuntimeSqlite(process.env)
  const database = createSqliteClient(path)
  try {
    await database.$connect()
    const [settings] = await database.$queryRaw<Array<{
      engine: string
      journal: string
      synchronous: number | bigint
      foreignKeys: number | bigint
      timeout: number | bigint
    }>>`
      SELECT sqlite_version() AS engine,
        (SELECT journal_mode FROM pragma_journal_mode) AS journal,
        (SELECT synchronous FROM pragma_synchronous) AS synchronous,
        (SELECT foreign_keys FROM pragma_foreign_keys) AS foreignKeys,
        (SELECT timeout FROM pragma_busy_timeout) AS timeout
    `
    if (settings.engine !== "3.53.1" || settings.journal !== "wal" ||
        Number(settings.synchronous) !== 2 || Number(settings.foreignKeys) !== 1 ||
        Number(settings.timeout) !== 100)
      throw new Error("SQLite connection does not satisfy the runtime storage policy.")
    applicationDatabase = database
  } catch (error) {
    await database.$disconnect()
    throw error
  }
}

export async function disconnectApplicationDatabase() {
  const database = applicationDatabase
  applicationDatabase = undefined
  await database?.$disconnect()
}

export function getApplicationDatabase(): PrismaClient {
  if (!applicationDatabase) throw new Error("SQLite application storage is unavailable.")
  return applicationDatabase
}
