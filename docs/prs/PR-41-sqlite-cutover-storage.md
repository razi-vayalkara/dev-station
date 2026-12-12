# SQLite application cutover storage

This is the storage and recovery PR in the application cutover. The next split connects the verified Windows maintenance lease and private storage owner, switches the daemon’s authenticated API repositories to SQLite, and qualifies the full application package. Until that wiring is reviewed, the existing application and installer use their current PostgreSQL path.

## Storage protocol

1. The legacy exporter requires a maintenance fence, verifies the registered PostgreSQL identity inside a read-only repeatable-read transaction, and returns a source fingerprint with the complete snapshot. The rehearsal and staging code share the same validation and import logic. The caller owns and closes the read-only connection.
2. Create a generation file only for explicit staging, inside a verified private, local Windows directory. Verify WAL, FULL synchronous mode, foreign keys and the 100 ms busy timeout. Import in one transaction, authenticate existing ciphertext with its original key, and check full readback before committing the staged state. Reopening an identical stage is safe. An occupied or different generation is refused.
3. Publish by changing the authenticated SQLite state from staged to active in one transaction. The caller will bind the selected generation to the protected installation configuration under the same maintenance fence. Startup validates the selected file and key using a read-only connection before opening it for writes. There is no create or fallback path for active startup.
4. SQLite triggers record the first committed application write in the same transaction and prevent the marker from being reset. A failed or rolled-back write leaves the marker unchanged. The daemon integration must keep the old writers fenced and treat an unreadable or uncertain marker as past the rollback boundary until reconciled.
5. Back up to a separate private file using SQLite’s backup API. Bind the backup image and write marker to a keyed receipt, verify the copied image, and restore only to an empty, separately verified location. Quarantine incomplete copies and retry with a fresh destination. Returning to PostgreSQL after a committed SQLite write requires verified reconciliation.

## Review evidence

The disposable Windows tests exercise interrupted and invalid exports and imports, SQLite staging and repeat publication, missing/corrupt or mismatched generations, contended writers, rollback of the first-write marker, and restore of a verified image. The relocated probe uses the pinned Node 22.23.5 Windows x64 executable and native binding to open and mutate the new store outside the checkout. The production daemon, launcher handoff, and packaging integration remain a separate review boundary.
