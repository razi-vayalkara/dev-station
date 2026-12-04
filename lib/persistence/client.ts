import { PrismaPg } from "@prisma/adapter-pg"

import { PrismaClient } from "../../generated/prisma/client.ts"
import { getDatabaseUrl } from "./environment.ts"

const globalDatabase = globalThis as typeof globalThis & {
  devstationPrisma?: PrismaClient
}

export function createDatabaseClient(databaseUrl: string): PrismaClient {
  const adapter = new PrismaPg({ connectionString: databaseUrl })

  return new PrismaClient({ adapter })
}

export function getDatabaseClient(): PrismaClient {
  globalDatabase.devstationPrisma ??= createDatabaseClient(getDatabaseUrl())

  return globalDatabase.devstationPrisma
}

export async function disconnectDatabaseClient(): Promise<void> {
  const database = globalDatabase.devstationPrisma
  globalDatabase.devstationPrisma = undefined

  await database?.$disconnect()
}
