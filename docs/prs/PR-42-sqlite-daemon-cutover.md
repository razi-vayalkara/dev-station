# SQLite daemon cutover

The Windows rollback boundary is independently reviewable before the daemon begins using SQLite. Existing installations continue to use PostgreSQL in this change.

- The maintenance owner holds `installation.lock` across workload confirmation, launcher shutdown and recovery. The writer fence also holds the launcher ownership lock and verifies both runtime listener ports are clear. A caller must hold both locks to close the rollback window.
- `SqliteRollbackBoundary.Close` durably publishes a create-only record through the existing private, write-through configuration store. Windows CurrentUser DPAPI authenticates the record, and the installation ID, SQLite generation and source fingerprint bind it to the exact cutover. Repeating the same operation is safe. Missing, damaged or contradictory records fail verification. The launcher and package rollback path refuse to start the legacy runtime when the prohibition is present, including when the record is damaged.
- The daemon integration must select and verify a staged SQLite generation while fenced, persist and verify this prohibition, and only then enable authenticated application writers or allow a restore. It must require protected state for SQLite startup and recovery even when the database looks intact. Missing state cannot authorize rollback. The prohibition remains outside SQLite and its backup set.

The Windows PipeProbe uses a disposable configuration root and loopback listeners to check occupied ports, exclusive launcher ownership, durable reopening, matching-generation retry, missing and damaged state, binding mismatches and blocked legacy startup. Daemon repository cutover, the migration and restore handoff, and relocated application CRUD and restart verification are pending.
