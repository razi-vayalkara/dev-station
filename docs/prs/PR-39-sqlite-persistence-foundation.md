# SQLite persistence foundation

This proof keeps PostgreSQL as DevStation’s application and installer backend. The SQLite schema, migrations, npm lock, and generated client are separate. Only the fixture opens SQLite files, all under fresh private temporary directories. The fixture reuses DevStation’s Windows path normalization, service and environment validators, and AES-GCM environment-value implementation.

## Compatibility matrix

| Contract                               | SQLite foundation evidence                                                                                                                                                                                                                                                                | Production work                                                                                                                                                     |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Schema and migrations                  | Four models with their own migration history. Deploy is repeatable. The tests check generated-client compatibility, normalized path uniqueness, scoped keys, cascades, enum and port constraints, and foreign keys on native and Prisma connections.                                      | Preserve the PostgreSQL constraints and check representative legacy data before import. Verify any future migrations preserve the hand-written checks and triggers. |
| Identifiers, timestamps, and arguments | Canonical UUIDs, UTC millisecond values, and ordered JSON arrays round trip. SQL checks and triggers reject invalid array shapes and non-string elements.                                                                                                                                 | Verify canonical UUIDs, exact timestamps, and array order during import. Recheck provider-specific collation and whitespace equivalence for legacy rows.            |
| Writes and rollback                    | Two separate Windows processes replace pre-commands without mixing lists. Retained IDs stay service-scoped. One writer wins a stale environment revision race. Constraint failures roll back both child replacement and the revision increment.                                           | Replace PostgreSQL `FOR UPDATE` only after reviewing all production transaction and error-mapping paths.                                                            |
| Protected values and recovery          | The application crypto opens the original fixture ciphertext. A changed authenticated identity fails. Both journal modes restore a separate backup with intact ciphertext, integrity checks, and foreign keys. Private owner/SYSTEM ACLs cover the database, active sidecars, and backup. | Verify retention and key recovery in the production migration. Keep plaintext secrets and the encryption key out of database exports, backups, and logs.            |
| Windows runtime                        | The relocated runtime loads the native addon and generated client from copied dependencies. The probe uses the pinned Node executable and a system-only PATH.                                                                                                                             | Add a provenance-verified native binding to the actual production package and qualify the completed installer on clean Windows.                                     |

## Journal choice

With a held reader, `DELETE` journaling blocked writer commit until the reader ended. With WAL, the writer committed while the reader retained its prior snapshot. Both modes returned a bounded busy result for a second writer, recovered after the lock released, and passed the same encrypted backup and restore probe. These are fixture observations, including contention with an 80 ms requested native timeout.

Select **WAL for the next SQLite evaluation** on a local private filesystem. SQLite 3.53.1 includes the upstream WAL-reset fix. Before production cutover, qualify the actual writer retry budget, per-connection durability settings, checkpoint behavior, and recovery after interruption. [SQLite WAL and the WAL-reset fix](https://www.sqlite.org/wal.html)

The Prisma raw writer reports contention as `P2010` with `SQLITE_BUSY`. Retry only a recognized busy result after the failed transaction ends. The Windows schema engine did not create the new file directly in this fixture. The tested sequence creates the empty file inside the private directory, applies the migration, reapplies it, and checks for model drift.

## Dependencies and verification

The fixture locks Prisma Client and `@prisma/adapter-better-sqlite3` at 7.10.1 and `better-sqlite3` at 12.10.0. The Windows x64 ABI 127 prebuild loaded on the checksum-verified Node 22.23.5 runtime and reported SQLite 3.53.1. The installed 1,918,464-byte binding matched the published prebuild SHA-256 `b936c55e4d59433fce3e84b6e98ccdc8af0e7eb9243d0c12f1570045da972b9f`. npm audit reported zero advisories for the isolated lock. Installation uses the deprecated `prebuild-install` dependency. Keep this lock isolated and verify the exact addon artifact before any production packaging change. [Windows prebuild release](https://github.com/WiseLibs/better-sqlite3/releases/tag/v12.10.0)

From the repository root, use the existing root dependencies and the verified Node executable from the Windows runtime package. Adjust `$node` to its verified location if necessary.

```powershell
$node = (Resolve-Path 'dist/package/windows-x64/node/node.exe').Path
$npm = Join-Path (Split-Path (Get-Command npm.cmd).Source) 'node_modules/npm/bin/npm-cli.js'
$env:PATH = (Split-Path $node) + ';' + $env:PATH
Push-Location tests/persistence/sqlite
try {
    & $node $npm ci --foreground-scripts --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'SQLite fixture install failed' }
} finally { Pop-Location }
& $node node_modules/prisma/build/index.js generate --config tests/persistence/sqlite/prisma7.config.mjs
if ($LASTEXITCODE -ne 0) { throw 'SQLite client generation failed' }
& $node --experimental-transform-types --test tests/persistence/sqlite/foundation.test.mjs
```

All seven SQLite tests passed on the pinned runtime. The reference verification ran all 15 existing PostgreSQL integration tests on a newly initialized PostgreSQL 18.3 loopback cluster with all five migrations. The cluster and SQLite test files were removed after their runs.

## Production migration recommendation

Proceed to a separate, reviewable migration rehearsal. Use an authorized read-only PostgreSQL export and a new private SQLite destination. Preserve UUIDs and ciphertext bytes, compare row counts and ordered values, verify authenticated decryption and restore, and keep the source and rollback evidence through the retention period. Gate application cutover on that rehearsal, packaged Windows qualification, and a verified rollback boundary. This foundation does not change application persistence, installer provisioning, or PostgreSQL verification.
