import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  INSTALLED_READINESS_QUERY,
  verifyInstalledDatabaseIdentity,
} from "./installed-database.ts"
import { requireCutoverMaintenance } from "./sqlite-cutover.mjs"
import { exportPostgresSnapshot } from "./sqlite-snapshot.mjs"

// The migration caller owns the connection and holds the existing-writer fence.
export async function exportInstalledSqliteSnapshot(
  source,
  environment,
  assertMaintenance
) {
  requireCutoverMaintenance(assertMaintenance)
  let sourceFingerprint
  const snapshot = await exportPostgresSnapshot(
    source,
    async (transaction, databaseName) => {
      const { rows } = await transaction.query(INSTALLED_READINESS_QUERY)
      assert.equal(
        rows.length,
        1,
        "expected exactly one installed PostgreSQL identity"
      )
      const identity = rows[0]
      verifyInstalledDatabaseIdentity(environment, identity)
      assert.equal(
        databaseName,
        identity.name,
        "installed PostgreSQL identity changed"
      )
      sourceFingerprint = createHash("sha256")
        .update(
          JSON.stringify([
            environment.DEVSTATION_DATABASE_INSTALLATION_ID,
            identity.cluster,
            identity.oid,
            identity.name,
          ])
        )
        .digest("hex")
    }
  )
  requireCutoverMaintenance(assertMaintenance)
  return { sourceFingerprint, snapshot }
}
