import "dotenv/config"

import { defineConfig } from "prisma/config"

import { validateDatabaseUrl } from "./lib/persistence/environment"

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: validateDatabaseUrl(process.env.DATABASE_URL),
  },
})
