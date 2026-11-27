import { PrismaPg } from "@prisma/adapter-pg"

import { PrismaClient } from "@/generated/prisma/client"
import { getDatabaseUrl } from "@/lib/persistence/environment"

const globalDatabase = globalThis as typeof globalThis & {
  devstationPrisma?: PrismaClient
}

let productionDatabase: PrismaClient | undefined

export function createDatabaseClient(databaseUrl: string): PrismaClient {
  const adapter = new PrismaPg({ connectionString: databaseUrl })

  return new PrismaClient({ adapter })
}

export function getDatabaseClient(): PrismaClient {
  if (process.env.NODE_ENV === "production") {
    productionDatabase ??= createDatabaseClient(getDatabaseUrl())

    return productionDatabase
  }

  globalDatabase.devstationPrisma ??= createDatabaseClient(getDatabaseUrl())

  return globalDatabase.devstationPrisma
}
