import { PrismaPg } from "@prisma/adapter-pg"
import pg from "pg"

import { PrismaClient } from "../../generated/prisma/client.ts"
import { getDatabaseUrl } from "./environment.ts"
import { installedDatabasePoolConfig } from "./installed-database.ts"

const globalDatabase = globalThis as typeof globalThis & {
  devstationPrisma?: PrismaClient
}

export function createDatabaseClient(databaseUrl: string): PrismaClient {
  const adapter = new PrismaPg({ connectionString: databaseUrl })

  return new PrismaClient({ adapter })
}

export function getDatabaseClient(): PrismaClient {
  if (!globalDatabase.devstationPrisma) {
    const installed = installedDatabasePoolConfig(process.env)
    globalDatabase.devstationPrisma = installed
      ? new PrismaClient({
          adapter: new PrismaPg(new pg.Pool(installed), {
            disposeExternalPool: true,
            schema: "public",
          }),
        })
      : createDatabaseClient(getDatabaseUrl())
  }

  return globalDatabase.devstationPrisma
}

export async function disconnectDatabaseClient(): Promise<void> {
  const database = globalDatabase.devstationPrisma
  globalDatabase.devstationPrisma = undefined

  await database?.$disconnect()
}
