# Database development

## Service pre-commands

The `20261203120000_service_pre_commands` migration adds `ServicePreCommand` with UUID identity, cascading service ownership, a zero-based position, an executable and a PostgreSQL text-array of arguments. A unique service-position key and a position check constrain each service to 12 slots. Existing services have an empty collection after migration.

Service updates lock the owning row and validate incoming command identities against its saved collection. They replace the ordered rows within the same transaction as the service update, retaining the UUIDs of surviving commands. Omitting the collection preserves it. An empty collection clears it.

## Service environments (PR-20)

`ServiceEnvironmentVariable` belongs to `Service` with cascade deletion. Rows have UUID identity, `DEVELOPMENT` or `TESTING`, display key, uppercase normalized key, AES-256-GCM payload, lock/sensitive flags, position, and timestamps. A unique index on service/profile/normalized key enforces Windows-compatible case-insensitive names. `Service` keeps separate Development and Testing integer revisions for transactional compare-and-swap saves. Migration `20261202120000_service_environments` is additive and applied to both existing databases. Run `npm.cmd run db:migrate:status` and `npm.cmd run db:test:migrate:status` to check. `npx.cmd tsx scripts/migrate-service-port-config.ts development` and `... test` validate and transition compatible legacy port strategies; zero qualifying records were present on 2026-12-02. Legacy configured-port columns remain to preserve collision preflight and expected-port data.

DevStation uses PostgreSQL for durable project and service configuration and Prisma ORM for typed access. Live process handles, PIDs, terminal state, and daemon connectivity do not belong in this database.

## PR-10 operational security review

The 2026-11-30 read-only inspection found PostgreSQL 18.3 on port 5432 with `listen_addresses = '*'`, `ssl = off`, `max_connections = 100`, and SCRAM-SHA-256 HBA entries limited to `127.0.0.1` and `::1`. HBA currently blocks non-loopback clients, but binding every interface still expands host-level exposure if HBA is later relaxed. Separately approved host administration should set `listen_addresses` to loopback and confirm Windows Firewall rules; DevStation does not modify or restart shared PostgreSQL.

The inspected application connection used the `postgres` superuser. Production operation should use a dedicated login with ownership/migration rights scoped to `devstation`, and a separate test credential scoped to `devstation_test`. Credentials remain only in server environment configuration. Both databases were migration-current and connectivity verification passed; no PR-10 schema or migration was required.

## Prerequisites

- Node.js 22 LTS (Prisma 7.10.1 also supports Node.js `^20.19`, `^22.12`, and `>=24`).
- PostgreSQL with `psql`, `createdb`, and `pg_isready` available.
- A PostgreSQL role that can connect to and migrate a dedicated `devstation` database. Do not reuse an unrelated application database.

The inspected Windows environment has PostgreSQL 18.3 installed under `D:\PostgreSQL\18`, with the `postgresql-x64-18` service listening on port 5432. Installations elsewhere are supported; commands below assume the client tools are on `PATH`.

## Create and configure the database

Create a role and database using your normal PostgreSQL administration process. If your current PostgreSQL role already has `CREATEDB`, the database can be created without putting a password on the command line:

```powershell
createdb.exe --host localhost --port 5432 --username <role> devstation
```

Copy `.env.example` to the ignored `.env` file and replace every placeholder:

```powershell
Copy-Item .env.example .env
```

`DATABASE_URL` must be a direct `postgresql:` or `postgres:` URL whose database path is exactly `devstation`. Keep passwords URL-encoded. Never add `NEXT_PUBLIC_` to this variable, print it in logs, commit `.env`, or pass a password directly on a command line.

Use a different `devstation_test` database for isolated integration tests. Never point destructive test operations or a reset command at `devstation` or another user database.

```powershell
createdb.exe --host localhost --port 5432 --username <role> devstation_test
```

Set `TEST_DATABASE_URL` in the ignored `.env` after creating the test database.

`prisma7.config.ts` refuses any `DATABASE_URL` whose database name is not exactly `devstation`. `prisma7.test.config.ts` separately refuses any `TEST_DATABASE_URL` whose database name is not exactly `devstation_test`.

## Prisma workflow

Install dependencies and generate the typed client after checkout or any schema change:

```powershell
npm.cmd install
npm.cmd run db:validate
npm.cmd run db:generate
```

Create a migration while authoring a schema change:

```powershell
npm.cmd run db:migrate -- --name descriptive_name --create-only
```

Review the generated SQL and confirm `DATABASE_URL` targets `devstation` before applying it:

```powershell
npm.cmd run db:migrate
npm.cmd run db:migrate:status
```

Use the reproducible deployment path for an existing reviewed migration set:

```powershell
npm.cmd run db:migrate:deploy
```

Apply or inspect the same reviewed migrations against the isolated test database only through its separate configuration:

```powershell
npm.cmd run db:test:migrate:deploy
npm.cmd run db:test:migrate:status
npm.cmd run test:persistence:integration
```

The integration suite checks the actual database identity before writing, uses unique project fixtures, and cleans up its own records. Run `npm.cmd run test:persistence` for the unit tests, which require no database.

Do not use `prisma migrate reset` against an existing database. The repository intentionally provides no reset script.

## Connectivity verification

The verifier validates the URL, initializes Prisma Client with the PostgreSQL driver adapter, connects, queries both expected tables, and disconnects on completion:

```powershell
npm.cmd run db:verify
```

It reports counts but never prints the connection URL. A successful PostgreSQL readiness probe alone is not a successful DevStation database check.

Prisma Studio is available for local inspection after confirming the configured database:

```powershell
npm.cmd run db:studio
```

Studio is a local development tool; do not expose it as a public database inspection endpoint.

## Windows path uniqueness

Call `normalizeWindowsProjectPath` before writing a Project. The repository helper applies it automatically. It normalizes slash direction and dot segments, uppercases drive letters for display, removes non-root trailing separators, and lowercases the unique comparison key. PostgreSQL enforces uniqueness on that key.

This is lexical normalization. It cannot determine whether differently spelled paths refer to the same junction, symbolic link, subst drive, 8.3 name, or network share alias. The future trusted daemon must resolve an accessible directory to its canonical path before registration when those distinctions matter.

## Persistence boundaries

- Shared Node.js code imports client creation and repository helpers from `lib/persistence/`.
- Next.js code imports through `lib/server/database.ts`, which is marked `server-only`.
- The future standalone daemon can import `lib/persistence/` directly and keep one client for its process lifetime.
- Long-running processes reuse the client and do not disconnect after each request. Short-lived scripts disconnect in `finally`.
- Browser components must never import Prisma, the PostgreSQL adapter, repositories, or `DATABASE_URL`.

## Troubleshooting

- `Missing required environment variable: DATABASE_URL`: create `.env` from the example or set the variable in the current PowerShell session.
- `DATABASE_URL must target the devstation database`: correct the database segment of the URL; the verifier deliberately refuses another target.
- `password authentication failed`: verify the role/password and the matching `pg_hba.conf` authentication rule. Do not weaken global authentication to work around an incorrect URL.
- `connection refused`: run `Get-Service *postgres*`, `pg_isready.exe`, and check the configured host/port. Start the existing service rather than installing a duplicate server.
- `database "devstation" does not exist`: create only that database with an authorized role.
- Migration needs a shadow database: allow the development role to create a temporary shadow database or configure a separately authorized shadow database. Do not point the shadow URL at `devstation`.
- PowerShell blocks npm shims: use `npm.cmd` and `npx.cmd`.
- Client types are stale: run `npm.cmd run db:generate` after pulling migration or schema changes.

## Windows installer maintenance backups

For an isolated CI-equivalent check, run `npm.cmd run package:windows:installer:verify -- run --profile database --major 17` and repeat for `18` from a standard-user Windows session with the verified runtime. The verifier provisions its own cluster and separate restore database. [CI and local commands](prs/PR-35-windows-installer.md#f-ci-and-acceptance)

Binary-only maintenance uses the saved runtime login and the installed PostgreSQL binding. It checks the catalog against the verified package and preserves the database and protected configuration, including on uninstall.

Before a schema-changing operation, quiesce writers and have the authorized DBA verify the source endpoint, server system identifier, database name and OID, installation marker, and exact Prisma history. Use an approved PostgreSQL `pg_dump` and `pg_restore` distribution compatible with the source and restore servers. Take a custom-format dump into private, encrypted storage. Supply temporary credentials through a trusted prompt or the DBA's approved secret transport. Use certificate and hostname verification for remote connections. Keep credentials out of the command line and backup metadata. [PostgreSQL dump documentation](https://www.postgresql.org/docs/18/app-pgdump.html)

Record the archive checksum and restore the exact archive to a separately authorized empty database. Verify the isolated destination's identity before restoring. Check logical columns, constraints, indexes, migration history, row content, and authenticated decryption of stored environment values with the installation key. A logical restore can renumber columns whose old positions were dropped. A restored database also has its own OID and can have different role ownership and defaults. Treat the original installed binding and the isolated restore as distinct. [PostgreSQL restore documentation](https://www.postgresql.org/docs/18/app-pgrestore.html)

The installer maintenance page can create a passphrase-encrypted environment key backup in the per-user `DevStation\Backups` directory. Retain the verified archive, recovery key backup, and private installation metadata under the operator's retention policy. Store the recovery passphrase independently. A failed upgrade or routine uninstall leaves them available. Restore to a live installation or rebinding to a restored database requires separately authorized operator recovery.

For a schema upgrade, use a separate DBA-authorized database named `devstation_restore_<identifier>` on the selected PostgreSQL cluster. Create it empty and restore the exact custom-format archive with the matching trusted major version of `pg_restore`. Preserve the original database, its installation marker, and its migration history. Verify the restored copy independently and retain the archive with a private JSON receipt. The authorized DBA attests which archive was restored. Setup also hashes the archive bytes and independently compares the restored logical catalog, relation contents, migration history, and authenticated encrypted environment values with the installed database. A single field mismatch blocks the upgrade. Give the archive and receipt a protected ACL for the Windows user and SYSTEM, and retain them in encrypted storage.

Use these receipt fields for the verified restore.

| Field                        | Value                                                                                                                                                 |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `installationId`             | Original installation UUID                                                                                                                            |
| `cluster`, `oid`             | Original PostgreSQL system identifier and database OID as decimal strings                                                                             |
| `oldManifest`, `newManifest` | SHA-256 digests of the installed and intended embedded runtime manifests                                                                              |
| `archiveSha256`              | SHA-256 of the exact `PGDMP` archive restored by the DBA                                                                                              |
| `database`, `restoreOid`     | Isolated restored database name and its OID as a decimal string                                                                                       |
| `verifiedAt`                 | Time the DBA completed verification, expressed as Unix milliseconds. Start schema authorization within 30 minutes and keep external writers quiesced. |
| `keyBackupId`                | UUID from the environment-key backup filename, stored under the installation's private Backups folder                                                 |

Supply the receipt and archive paths, a fresh authorized DBA login, and the recovery passphrase in the schema upgrade page. After confirming workload shutdown, Setup checks the installed identity and exact migration prefix again under the database locks. It writes a private authorization checkpoint before enabling the temporary migration role, then writes a second checkpoint before launching Prisma. Both passwords leave the wizard after the helper call. The database migration login is disabled on controlled completion or failure. A hard interruption can leave its temporary login valid until its short server-side expiry. Ask the DBA to review and disable the exact scoped migration role and verify its sessions have ended before operator-led recovery.

To resume an interrupted upgrade, use the same verified target installer and supply fresh DBA credentials, the retained archive, and the recovery passphrase. An authorization checkpoint recorded before Prisma launch permits another verified authorization. After Prisma may have run, Setup advances only if it proves the exact target migration history and catalog, disables migration access, checks runtime privileges, and passes runtime readiness. A failed, partial, or ambiguous history requires the DBA to preserve the archive and existing database, review Prisma history and schema state, and choose an explicitly authorized forward repair or restore. Use the support procedure for the chosen migration and verify the final catalog and database binding before retrying Setup. Setup never automatically edits history, rolls back schema, or restores over the selected database.

To recover on a replacement Windows account, request the original database system identifier and OID and the authorized runtime role credentials from the DBA. If credentials must be rotated, coordinate retirement of the original installation first. Supply the original connection and trust settings, the portable encrypted key backup, and its passphrase in the replacement-account wizard. Setup authenticates the ciphertext already in the database and uses the replacement account's CurrentUser DPAPI to publish the recovered configuration. The original user's protected files remain untouched.
