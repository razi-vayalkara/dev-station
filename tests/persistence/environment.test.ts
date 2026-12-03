import assert from "node:assert/strict"
import test from "node:test"

import {
  DatabaseConfigurationError,
  validateDatabaseUrl,
} from "../../lib/persistence/environment"

test("accepts direct PostgreSQL URLs for the expected database", () => {
  const value = "postgresql://user:secret@localhost:5432/devstation?schema=public"

  assert.equal(validateDatabaseUrl(value), value)
})

test("rejects missing, malformed, and non-PostgreSQL URLs", () => {
  assert.throws(() => validateDatabaseUrl(undefined), DatabaseConfigurationError)
  assert.throws(() => validateDatabaseUrl("not a url"), DatabaseConfigurationError)
  assert.throws(
    () => validateDatabaseUrl("https://localhost/devstation"),
    DatabaseConfigurationError,
  )
})

test("refuses a PostgreSQL URL for a different database", () => {
  assert.throws(
    () => validateDatabaseUrl("postgresql://localhost/postgres"),
    /must target the devstation database/,
  )
})

test("can validate an explicitly named isolated test database", () => {
  const value = "postgresql://localhost/devstation_test"

  assert.equal(validateDatabaseUrl(value, "devstation_test"), value)
})
