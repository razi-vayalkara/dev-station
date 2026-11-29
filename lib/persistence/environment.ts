export class DatabaseConfigurationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DatabaseConfigurationError"
  }
}

export function validateDatabaseUrl(
  value: string | undefined,
  expectedDatabase = "devstation"
): string {
  if (!value) {
    throw new DatabaseConfigurationError(
      "DATABASE_URL is required. Copy .env.example to .env and configure the DevStation database."
    )
  }

  let url: URL

  try {
    url = new URL(value)
  } catch {
    throw new DatabaseConfigurationError(
      "DATABASE_URL must be a valid PostgreSQL connection URL."
    )
  }

  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new DatabaseConfigurationError(
      "DATABASE_URL must use the postgresql: or postgres: protocol."
    )
  }

  let databaseName: string

  try {
    databaseName = decodeURIComponent(url.pathname.replace(/^\//, ""))
  } catch {
    throw new DatabaseConfigurationError(
      "DATABASE_URL contains an invalid encoded database name."
    )
  }

  if (databaseName !== expectedDatabase) {
    throw new DatabaseConfigurationError(
      `DATABASE_URL must target the ${expectedDatabase} database.`
    )
  }

  return value
}

export function getDatabaseUrl(): string {
  return validateDatabaseUrl(
    process.env.DATABASE_URL,
    process.env.NODE_ENV === "test" ? "devstation_test" : "devstation"
  )
}
