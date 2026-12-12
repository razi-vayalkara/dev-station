# Windows distribution qualification

Use disposable VMs, Windows identities, projects and databases. Record the candidate SHA, installer and manifest SHA-256, Windows build, Chrome version, install path, and each result. Use the exact candidate artifact. Hosted fixtures establish automated coverage. The manual checks below remain open for distribution qualification.

## Manual checklist

- [ ] **Clean install and Chrome.** On clean Windows 11 x64 at build 26100, install as a standard user without elevation. Use a supported Google-signed Chrome Stable installation and the bundled runtime. Verify local setup and first launch without network access, machine-wide Node.js or modern .NET, development tooling, or PostgreSQL. Check Apps & Features and both requested shortcuts. Launch Chrome App Mode, close it, and reopen it. Use separate snapshots for missing or unsupported Chrome and incompatible profile policy. Check refusal before setup mutation and the direct-launch diagnostic. Verify the installer rejects unsupported architecture or Windows builds.
- [ ] **Windows and Chrome branding.** On the exact candidate, inspect Setup and DevStation.exe in Explorer, the Desktop and Start Menu shortcuts, and the Apps & Features entry. Launch from both shortcuts and check the DevStation title and icon wherever Chrome App Mode exposes them, including the taskbar and window switcher. Verify the logo in the navigation rail in Light and Dark. Repeat the shell icon checks after upgrade and record any stale cache or host-specific icon fallback.
- [ ] **Installed workloads and persistence.** Use the project picker with a disposable project, run and stop a service, and open and exercise a PowerShell terminal. Confirm that authenticated shutdown clears owned processes and leaves unrelated processes alone. Restart and verify project and service data, ordered pre-commands and encrypted environment settings.
- [ ] **Backup, restore and identity.** Back up populated SQLite state under the maintenance fence. Restore the verified backup after changing fixture data and verify identity, original records and secret decryption. Check rejection of a damaged or mismatched backup and missing or contradictory protected state. Use a second Windows identity to verify DPAPI isolation and private ownership.
- [ ] **Maintenance and retention.** Exercise repair and upgrade with active workloads. Check confirmation, cancellation and stale consent. Verify retained identities, encryption keys, data and shortcuts, and require verified SQLite schema compatibility for binary rollback. Uninstall through Apps & Features, check the scope of cleanup, then reinstall and reopen retained data.
- [ ] **Interrupted setup and recovery.** Verify resume after interruption at extraction, protected configuration, runtime placement, and registration and shortcut publication. Include concurrent Setup refusal and interrupted upgrade and uninstall. Use a disposable VM hard power-off to qualify durable recovery separately from the hosted process-interruption evidence.
- [ ] **Paths and pipe authorization.** Verify default and supported custom local NTFS paths with spaces, Unicode and depths near the supported limit. Resolve the historical 186-character native-helper spawn failure by demonstrating success within the supported budget or setup refusal before writes outside it. Use a separate Windows identity and a second machine on an isolated network for activation and maintenance pipe rejection, with a local authorized control and a reachable remote positive control.
- [ ] **Legacy PostgreSQL migration and recovery.** Use verified, populated disposable installations on PostgreSQL 17 and 18. Exercise authorized migration and portable key recovery on a replacement Windows account with wrong and correct passphrases and keys. Qualify valid remote TLS and wrong CA or hostname, invalid credentials, mismatched source identity, incompatible schema and external writers. Check that unrelated databases, roles and processes survive, interruption can resume at verified boundaries, and a retired source without a verified SQLite stage requires DBA recovery. Verify SQLite preserves IDs and decrypts retained data, and protected state prevents PostgreSQL rollback before the first SQLite write. Keep source and backup access restricted to the authorized legacy operation.

PR #35's requirements to create or adopt PostgreSQL databases and provision permanent application roles are retired for fresh setup and normal SQLite maintenance. The legacy row keeps the source identity, TLS, writer quiescence, key recovery and rollback checks applicable to migration. Signing, publisher trust and production publication remain separately approved release work.

## Hosted benchmarks

Compare completed runs at the recorded PR heads. Runtime size and file count exclude the manifest. Installer size measures the compiled installer executable. Elapsed CI includes scheduling time. Summed job-minutes add elapsed job durations and exclude skips. [PR #42 baseline](https://github.com/razi-vayalkara/dev-station/actions/runs/48951110501) · [PR #43 benchmark](https://github.com/razi-vayalkara/dev-station/actions/runs/48960419153)

| Measurement | PR #42 | PR #43 | Reduction |
| --- | ---: | ---: | ---: |
| Unpacked runtime bytes | 947,259,922 | 736,354,381 | 22.3% |
| Runtime files | 30,403 | 20,247 | 33.4% |
| Compressed installer bytes | 289,285,648 | 240,268,676 | 16.9% |
| Elapsed CI minutes | 33.38 | 17.73 | 46.9% |
| Summed job-minutes | 108.73 | 53.98 | 50.4% |

PR #43 qualified the Windows package and launcher, SQLite persistence, interrupted publication, compatible upgrade, retained reinstall, binary rollback, maintenance consent and PostgreSQL 17 and 18 migration recovery in hosted disposable fixtures. [Hosted verification](https://github.com/razi-vayalkara/dev-station/actions/runs/48960419153)
