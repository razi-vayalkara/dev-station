# SQLite daemon cutover

The installed launcher selects SQLite after the maintenance owner verifies the migration. The authenticated daemon owns the connection, and the web process uses the authenticated daemon API after cutover. The installer and development workflow retain PostgreSQL provisioning and rehearsal support for this transition.

## Maintenance handoff

Use the installed, hash-verified `Maintenance/DevStation.Setup.exe` under the installation's Windows account. Send a single JSON request on redirected stdin and read the JSON response on stdout. Obtain workload consent with `maint-preview` and the registered `destination`. Use its `confirmation` for the next operation. An idle installation returns `idle`. Supply the current activation manifest's `manifestSha256` and the registered `destination` to each SQLite operation.

| Operation | Additional inputs |
| --- | --- |
| `maint-sqlite-migrate` | DBA `username` and `password` over stdin for the registered PostgreSQL cluster. The account must be able to verify cluster identity and close connection admission on the registered database from the `postgres` maintenance database. |
| `maint-sqlite-backup` | None. Save the returned `backupId` for recovery. |
| `maint-sqlite-restore` | `backupId` from a completed backup of this installation generation. |

Maintenance holds the setup and launcher ownership locks, drains the confirmed workload, and checks listener ownership. The worker is assigned to a kill-on-close Windows Job Object before it starts. Migration refuses any external session or prepared transaction on the registered database. It disables new connections, rechecks quiescence, and exports through its one verified, read-only source session. The legacy database is retained with connection admission closed.

The cutover intent blocks launcher startup during an interruption. Setup verifies the stage, publishes the DPAPI rollback prohibition, activates the SQLite file, and durably publishes and seals the protected selection before writers can start. An already-retired source with a verified staged generation can resume under maintenance. If source retirement completed but staging did not, Setup reports `SQLITE_SOURCE_RETIRED_WITHOUT_STAGE`. Stop and reconcile with the DBA under maintenance. Re-enabling the original source requires positive verification that this cutover never crossed the rollback boundary. PostgreSQL recovery after that boundary requires separate reconciliation.

SQLite backups use the original environment key and a verified receipt. Restore verifies the rollback prohibition before and after copying, then changes the protected selection to the new slot. An interrupted restore leaves the previous slot selected. Missing or invalid protected records require recovery. Keep the private installation records and encryption-key backup along with SQLite backups.

## Verification

The hosted SQLite suite exercises the authenticated daemon repositories with the qualified native binding. The Windows verification job checks the pinned executable and native addon from the relocated package. The disposable PostgreSQL 18 fresh installer fixture also migrates data through the installed Setup helper, refuses an external PostgreSQL session, verifies API reads and mutations, and restarts after both cutover and a verified restore. PipeProbe exercises the Windows ownership fence, DPAPI selection and rollback records, and blocked startup on damaged state.
