# PR-27 Service Pre-Command Execution Pipeline

## Architecture audit and plan

The branch `feat/service-pre-command-execution` starts at `de04a74a6752f3084703df50bb9149dc7b4af8ef`. The local parent tracking ref matches. The initial worktree and index were clean. The live GitHub parent lookup matched the same SHA after a read-only request outside the restricted network context.

The existing service lock serializes configuration edits and lifecycle admission. The project lock serializes bulk requests and each batch handles four services. The port lock serializes main startup on the same configured port. The gateway deadline is for admission. An install or build cannot run inside this request or hold the service lock.

`JobSupervisor.cs` launches one root atomically into one Windows Job Object. Its `R` event reports root exit, while `E` reports the root exit code after the job reports zero active processes. The adapter accepts `E` after a successful supervisor close. The control pipe causes helper exit after daemon death and the last job handle closes with kill-on-close enabled. The existing verified membership query checks both process identity and creation time. Each preparation command uses a fresh job under one daemon execution ID. No later command can launch until the previous job is verified empty.

Admission snapshots stored configuration, canonical directory and the selected profile under the service lock. The daemon owns preparation after admission. Stop cancels the exact generation, including during resolution and between jobs. Main launch rechecks the port under its existing lock. The pipeline keeps one log context and resets stream decoders at process boundaries. Verification covers authenticated operations, deterministic Windows fixtures, descendant ownership, failure and cancellation, and the existing Edge fixture workflows.

## Execution model

Start admits one logical execution and opens its log context before returning a Preparing snapshot. The service lock covers admission, configuration mutations, and Stop or Restart requests. The daemon releases it while preparation runs. The active registry rejects duplicate Start and blocks Edit and Remove through preparation, main startup, stopping, and unresolved ownership. The gateway's five-second deadline applies to the HTTP operation. The daemon also checks the request signal and a deadline 100 ms shorter than its request limit before allocating an execution. After allocation, only an execution-scoped cancellation or daemon shutdown can stop the sequence.

The snapshot holds the project and service identity, ordered commands, main executable and arguments, canonical working directory, selected profile, filtered child environment inputs, and port strategy. Preparation and main use the same in-memory profile snapshot. The snapshot is scoped to admission and the startup worker. The runtime registry and log context retain only the profile label. An outstanding check can keep the snapshot alive until it settles. A subsequent Start loads the selected profile. Restart of a running service uses the previously selected profile with freshly saved values. It validates the directory, command structure, environment, and resolvability of the main and first preparation executable before stopping the previous execution. Later preparation executables resolve when their step is reached because an earlier command can make one available. Restart during Preparing, Starting or Stopping reports that the service is busy. Stop stays available during Preparing.

Preparation and main launch pass separate executable and argument arrays through the existing resolver and Job Supervisor. PATH/PATHEXT and recognized package-manager wrapper behavior are inherited. The main command alone uses legacy environment-port injection and configured argument substitution. A literal port placeholder in a pre-command argument is passed through unchanged. The daemon rechecks registered-root and working-directory containment and the snapshot's canonical working directory before each launch. Concurrent filesystem replacement after validation can still change what the OS opens.

Each step runs in a separate Job Object. A root exit leaves the job active while its descendants remain. The next step requires a verified job-empty result and an actual exit code of zero. Stderr is captured without affecting success. A launch, resolution, containment, timeout or exit failure aborts the sequence. Failures keep completed progress and their log context. Launch and ownership failures without verified process exit have no fabricated exit code. Native process handles are distinct from the logical UUID. Main callbacks check the execution UUID and the current child. Preparation results belong to the worker and job that produced them.

## Lifecycles, ports and logs

The successful path is Stopped → Preparing → Starting → Running. Services with no pre-commands go directly to Starting. Preparing exposes completed and total steps and a separate preparation start timestamp. PID, service start time and uptime belong to the main process. The API shows no command arguments or decrypted environment values. Compact rows and the Overview use their existing action layouts and transition colors. Preparation leaves the current Service Logs viewer available without opening it automatically.

Stop aborts the exact attempt. Checks before each synchronous spawn and at asynchronous resolution and port checkpoints prevent later launches after cancellation. The daemon waits for the active native job to empty. It reports Stopped after successful cancellation, Failed after a verified failed or timed-out step, and Unknown when native cleanup cannot be verified. Start All preserves per-service admission results. One service can fail after admission while other services continue. Stop All uses the same generation-aware Stop path.

Preparing does not reserve the configured main port. The main command acquires the existing keyed port lock and runs the existing managed-owner and bind checks just before launch. External owners can still bind after preflight. Development Ports attributes preparation listeners only when the active job verifies process creation time and membership. It associates listeners with the same logical execution and exact log view. Kill Port rechecks the selected endpoint and current child. A managed preparation listener routes to Stop for the whole attempt.

Service Logs captures both channels under the same execution UUID and sequence. The daemon flushes the previous process's UTF-8 decoders and resets them at each job boundary. It records the environment profile label, step starts and outcomes, timeout or cancellation, main launch, and final completion. Arguments and decrypted configuration are absent from generated lifecycle records. Child commands can print sensitive values in their own output. Replay cursors, retention, subscriber, admission, and backpressure bounds follow the existing Service Logs implementation.

## Deadlines and resource bounds

A step has 10 minutes including executable resolution, directory checks and verified job completion. The startup sequence has 30 minutes through main preflight. Both use monotonic checkpoints and timers. These defaults leave room for ordinary installs, builds and migrations while capping a sequence of up to twelve steps. The main process then uses its existing five-second supervisor startup budget. Tests inject shorter preparation deadlines.

At most four preparation sequences and 128 active or unresolved executions are admitted daemon-wide. Each attempt has at most one active native job. Start acquires a slot synchronously with registration. A running-service Restart reserves a slot before stopping the old job, then transfers it to the replacement after verified cleanup. Excess admissions are rejected. A slot is released when the startup worker has settled after a verified failure, cancellation or main handoff. Outstanding filesystem or port-lock work retains the slot until it settles. Unresolved preparation retains a slot until a later Stop can verify cleanup. Loss of the supervisor without an empty-job acknowledgement can hold the slot for the remaining daemon lifetime. Capacity failures are per service in bulk starts. Service and port locks accept at most 128 operations each across their keys. The service lock reserves 32 additional slots for Stop. Project operations accept 16 plus four Stop slots and process services in batches of four. Shutdown uses internal admission for the bounded set of active executions. The runtime registry prunes completed state to 256 entries.

Stop and timeout request job termination and allow 1.5 seconds for verification, then allow up to another three seconds after forced supervisor termination. A forced supervisor exit triggers Windows kill-on-close and can still leave the daemon's record unresolved. Orderly shutdown closes startup admission and cancels preparing generations before draining jobs. A forced controller exit closes the native control pipe and kills the preparation job through the existing supervisor. Windows services and other external brokers that create processes outside the job remain outside managed ownership.

## Verification results

| Suite                  | Passed | Failed | Skipped |
| ---------------------- | -----: | -----: | ------: |
| Daemon and Windows     |    254 |      0 |       0 |
| Persistence unit       |     23 |      0 |       0 |
| PostgreSQL integration |     15 |      0 |       0 |
| Total                  |    292 |      0 |       0 |

The authenticated test exercises persisted configuration, Start, Restart preflight, active edit and removal restrictions, Start All with mixed eventual outcomes, ordinary start and stop, and a Start queued behind a configuration write. Native Windows fixtures verify order, argument boundaries, profile snapshot and restart reload, output and UTF-8 separation, later-step failure, executable and junction rejection, both deadline policies, cancellation while resolving before the first step or main and between steps, daemon-wide admission, and cancellation through Stop All and Kill Port. A real descendant kept its preparation job active after root exit. The fixtures verified descendant and listener cleanup after timeout, orderly shutdown, forced supervisor termination, and forced controller termination. Helper loss left the surviving daemon in Unknown and blocked replacement. An unrelated process survived managed listener termination. The existing Windows membership test received a bounded filesystem cleanup retry after it hit EBUSY while removing its own fixture directory. Its membership assertions were preserved.

The full suite fixture measured 6.7 ms for admission, 0.2 ms for runtime inspection while preparing, 3.8 ms for the in-process authenticated liveness probe, and 515.1 ms for Kill Port with confirmed listener and process cleanup. The browser reached connected readiness while preparation was held. The headed Ports run measured 174.2 ms for a two-listener development inventory through the gateway. These are fixture observations on this Windows host.

Frontend and daemon TypeScript, ESLint, frontend production build (18 generated pages), daemon production build, Prisma generation and schema validation, Windows helper builds, browser-verifier syntax, and Git whitespace checks passed. Both PostgreSQL databases reported five current migrations. No dependency or migration changes were required. The following seven formatting warnings reproduce on the approved parent and the final worktree.

- `components/ports/kill-port-dialog.tsx`
- `daemon/src/logs/manager.ts`
- `daemon/src/process/adapter.ts`
- `daemon/src/process/port.ts`
- `docs/DAEMON.md`
- `lib/services/log-browser-client.ts`
- `tests/daemon/log-manager.test.ts`

The warning count grew from five because the final check also covers the native adapter and port preflight. Existing formatting differences in those files remain outside the edited regions.

## Browser and responsive coverage

Headless Microsoft Edge 158.0.4370.45 passed the focused verification in development and production. Each run exercised ordered add and reopen, persisted reorder and edit, cancellation, active Overview actions, captured output in Service Logs from preparation through main, the Running transition, restart with a fresh execution ID, Stop All during preparation, and Start All with a failing preparation and a successful ordinary service. The tests used the supported custom web server in both modes for SSE. The broader standalone project verifier was outside the focused run.

Each mode checked all seven requested viewport sizes in Light, Dark and System. The editor passed 63 combinations across zero, one and three steps. Preparing and Failed rows each passed the 21 viewport and theme combinations in both modes for status containment and document overflow. The Running Overview was verified at the desktop viewport in both modes. The production headed Ports verifier passed 42 combinations across managed and external selections, including the Ports sidebar and drawer, exact execution logs, native PowerShell continuity, safe managed and external termination and daemon recovery. The preparation-specific scenarios ran headless.

Representative screenshots and verifier logs are under the sibling workspace directory verification/pr27-final-screenshots and verification/pr27-final-*.log. The production screenshots include start-preparation-dark-375.png, start-preparation-failed.png, and start-preparation-running.png. Preparation displays ordinals and completed counts, so no executable paths or arguments appear in progress status. The existing execution preview still presents saved command details.

The verification projects, services and pre-commands were removed from the dedicated test database, which returned zero rows for those three fixture tables. The isolated browser profiles, development build directories and failed-run test directories were removed. Production and development build outputs remain ignored as normal. The branch and HEAD match the verified parent and the index is empty. Final source review covered startup, cancellation checkpoints, verified native cleanup, API security, log continuity and runtime presentation. It added regression cases for unresolved preparation capacity and Restart reservation.

## Source inventory

The final changes cover 30 paths.

- Runtime and native adapter integration: `daemon/src/app.ts`, `daemon/src/process/adapter.ts`, `daemon/src/process/errors.ts`, `daemon/src/process/lock.ts`, `daemon/src/process/manager.ts`, `daemon/src/process/port.ts`, `daemon/src/process/preparation.ts`, `daemon/src/process/registry.ts`, `daemon/src/routes/services.ts`.
- Service Logs: `daemon/src/logs/manager.ts`, `components/services/service-logs-workspace.tsx`.
- Contracts, gateway and UI: `lib/app-shell/sidebar-presentation.ts`, `lib/contracts/runtime.ts`, `lib/contracts/services.ts`, `lib/daemon/runtime-gateway.ts`, `components/projects/projects-contextual-sidebar.tsx`, `components/services/service-controls.tsx`, `components/services/service-form.tsx`, `components/services/services-section.tsx`.
- Regression coverage: `scripts/verify-project-ui.mjs`, `tests/daemon/port-manager.test.ts`, `tests/daemon/process-manager.test.ts`, `tests/daemon/service-pre-commands.test.ts`, `tests/daemon/sidebar-presentation.test.ts`.
- Documentation: `docs/ARCHITECTURE.md`, `docs/DAEMON.md`, `docs/DESIGN_SYSTEM.md`, `docs/IMPLEMENTATION_TIMELINE.md`, `docs/PRODUCT_SPECIFICATION.md`, and this record.
