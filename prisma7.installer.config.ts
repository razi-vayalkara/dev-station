import { defineConfig } from "prisma/config"
import {
  databaseEndpoint,
  installerMigrationUrl,
  roleNames,
} from "./lib/persistence/installed-database.ts"

function migrationUrl() {
  try {
    if (process.env.NODE_ENV === "test") throw new Error()
    const expected = JSON.parse(process.env.DEVSTATION_MIGRATION_TARGET ?? "")
    const endpoint = databaseEndpoint(expected.endpoint)
    const roles = roleNames(expected.installationId)
    const input = process.env.DATABASE_URL ?? ""
    const url = new URL(input)
    const password = decodeURIComponent(url.password)
    if (
      !/^[A-Za-z0-9_-]{32,128}$/.test(password) ||
      input !== installerMigrationUrl(endpoint, roles.migration, password)
    )
      throw new Error()
    return input
  } catch {
    throw new Error("Invalid installer migration target.")
  }
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: { url: migrationUrl() },
})
