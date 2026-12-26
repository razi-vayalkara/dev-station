# Application database

DevStation stores registered projects, service configuration, ordered pre-commands, and environment profiles in SQLite. The authenticated daemon owns writes. Process IDs, live process handles, and terminal sessions are runtime state. DevStation does not configure or migrate databases used by registered projects.

## Reviewed workspace imports

Selecting a folder starts a read-only preview. Expand a service to edit its working directory, executable, arguments or monitored port. Clear a checkbox to omit an application or service. Register manually skips the preview. Import project saves the reviewed selection without running commands or installing dependencies.

SQLite version 2 adds one WorkspaceImport record per imported project. Its baseline stores application and working tree IDs, command fingerprints, service links and original detected configurations. Edits live in the ordinary Service records. A nested write commits the project, receipt and services together. Replaying an identical request returns the existing project. A new request for an existing directory is rejected.

SQLite version 3 adds RunProfile records for service steps and working tree branch selections. Setup upgrades earlier supported versions under the maintenance fence. The migration updates the catalog digest and authenticated version atomically. Existing manual projects can remain without an import record. Verified backups include import metadata and profiles. Use a version 3 compatible runtime after migration. Older binaries cannot reopen the upgraded database.

## Development

Set DEVSTATION_SQLITE_FILE in the ignored .env to an absolute file path in an existing directory. Generate a dedicated 32-byte base64 DEVSTATION_ENV_ENCRYPTION_KEY and keep a secure backup. The daemon initializes an empty development file transactionally. Run npm.cmd run db:generate for the typed client and npm.cmd run db:verify to check the configured development database. Integration checks allocate their own disposable databases and keys.

## Windows installation and maintenance

Setup creates the database in private per-user storage. The launcher verifies the DPAPI-protected registration, storage generation, and matching activation before starting the daemon. The daemon checks the schema and authenticated cutover state, then verifies WAL, synchronous FULL, foreign keys, and the bounded busy timeout on its Prisma connection. The installer preserves the installation ID, protected configuration, encryption key, and data during repair, upgrade, uninstall, and retained reinstall.

Use the matching or newer installer for maintenance. Obtain a fresh maintenance confirmation when Setup displays active services or terminals. Use the SQLite maintenance protocol through the verified Setup helper for an online-format backup or restore. Setup takes the maintenance fence, verifies the installation and backup receipt, and activates a verified restored image in a separate private slot. Keep the backup and its receipt in protected storage. A saved binary package is eligible for rollback only when Setup verifies its inventory and support for the active SQLite schema.

## Legacy PostgreSQL recovery

For installations with a protected PostgreSQL registration, Setup asks for authorized credentials only during legacy migration. Quiesce all writers to the exact registered database. The verified worker checks the endpoint and TLS identity, cluster identifier, database OID, installation marker, and runtime role. It refuses active external sessions and prepared transactions, exports a verified snapshot, retires source admission, and persists the protected PostgreSQL rollback prohibition before publishing a writable SQLite generation.

Keep the old database and any DBA-approved backup during recovery. If source admission is already closed and no verified SQLite stage exists, stop and resolve source recovery with the DBA. Once protected state prohibits PostgreSQL rollback, recover the selected SQLite generation or its verified backup. Never delete protected records to retry.

An installation that lost its account-bound configuration can recover from the portable environment key backup and the exact verified legacy database. The Setup helper's install-legacy-preview and install-legacy-configure protocol operations require the original key backup and verified legacy binding. Send credentials through redirected input and keep them out of command arguments, logs, and files. Recovering the original ID and key is required to read existing encrypted service environments.
