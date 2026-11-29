# PR-06: Service Process Controls

## Objective and parent dependency

Implement daemon-owned start, stop, restart, runtime reporting, and project-level process controls for persisted services. This branch is stacked directly on the completed `feat/service-configuration` implementation at `e11cd19`; it must continue to target that branch until the parent is merged.

## Existing architecture findings

DevStation is one npm package with independent Next.js and Hono/Node runtimes. PostgreSQL stores project and service configuration; live handles do not belong in Prisma. The daemon already owns authenticated loopback APIs, filesystem canonicalization, persistence orchestration, and idempotent HTTP/database shutdown. Browser traffic uses fixed, contract-validated Next.js gateway mappings with Host, Origin, CSRF, deadline, no-store, and server-only bearer-token controls. Service commands are persisted as an executable plus ordered arguments, and the existing pure utility resolves the three configured port strategies without shell parsing.

## Process execution architecture

The daemon gains a dedicated process module with separable executable resolution, environment construction, port preflight, process adapter, bounded output capture, runtime registry, keyed lifecycle synchronization, and orchestration manager. The manager resolves service records server-side and is the only layer allowed to spawn or terminate them. It exposes snapshots and identifier-only lifecycle operations to authenticated routes. Process adapter and configuration providers are injectable for deterministic tests.

## Runtime state machine and registry

States are `STOPPED`, `STARTING`, `RUNNING`, `STOPPING`, `FAILED`, and `UNKNOWN`. A process-scoped registry is keyed by service UUID and stores a current execution generation, owned child handle, PID, timestamps, configured port, bounded diagnostics, and exit/termination metadata. `STARTING -> RUNNING` occurs only after Node's successful `spawn` event. Exit/error events update state only when their execution identifier is still current, preventing stale events from overwriting a restart. Completed handles are released and retained diagnostics are bounded. Uptime is calculated from timestamps and is not persisted.

## Process ownership and Windows termination

The original PID and `taskkill /T` design only observed root exit, left a PID-reuse window, and had no independent ownership lifetime. The replacement uses an unnamed Win32 Job Object per execution and a private supervisor process.

| Approach | Decision |
| --- | --- |
| PID snapshots, process handles, or `taskkill /T` | A root handle identifies only the root. PID discovery does not preserve ownership after root exit or guarantee crash cleanup. |
| `CREATE_SUSPENDED`, `AssignProcessToJobObject`, and `ResumeThread` | Prevents user code from running before assignment. A supervisor crash before assignment could leave a suspended process outside the job. |
| Native Node.js addon | An addon could own a native job handle in the daemon. It adds Node integration and build/distribution complexity. No addon was selected because the standalone supervisor can use the installed Windows compiler without external dependencies. |
| Win32 supervisor and creation-time job assignment | Selected. The kernel assigns the root at creation, and the supervisor holds the job independently of the root and communicates over private pipes. |

The supervisor calls `CreateJobObjectW`, sets `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` with `SetInformationJobObject`, and supplies both `PROC_THREAD_ATTRIBUTE_JOB_LIST` and `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` to `CreateProcessW`. Only NUL input and service output handles are inherited. The supervisor closes the primary thread handle immediately and retains the root process handle to observe its exit code. `QueryInformationJobObject` verifies active process count, and `TerminateJobObject` targets the entire job when instructed through stdin. Safe handles call `CloseHandle` on resource release. The service's ordered arguments pass through Windows CRT quoting and the two output streams retain separate framing over the supervisor protocol.

The detached supervisor depends on control-pipe EOF for forced daemon death rather than Node's implicit parent job. Its own forced termination releases the last job handle. The daemon requires a job-empty record and clean supervisor close for a verified exit. Unexpected root exit leaves the execution active while descendants remain, with its PID cleared and root exit code recorded. Windows stop uses forced job termination with a bounded wait. Further launch and edits remain blocked when ownership is unresolved.

The build uses the installed x64 .NET Framework 4.x C# compiler and produces `dist/daemon/windows/DevStation.JobSupervisor.exe`. The executable is built from repository source under the same project terms, carries no third-party library, and runs independently of the Node ABI. It targets x64 Windows 10/11 or Server 2016+. Incompatible nested jobs and elevation-required binaries fail closed. Broker-launched workloads are outside the job, and this mechanism imposes no PTY design on future PowerShell terminals. See [Microsoft's process attributes](https://learn.microsoft.com/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute), [Job Objects](https://learn.microsoft.com/windows/win32/procthread/job-objects), and [Node.js child processes](https://nodejs.org/api/child_process.html).

## Windows executable and wrapper resolution

Resolution uses filesystem checks only. Absolute local paths are canonicalized and must resolve to a supported native extension. Simple names are searched across `PATH` using an explicit, case-insensitive `PATHEXT` subset (`.COM`, `.EXE`, `.CMD`, `.BAT`); batch files are discovered only for wrapper classification. Control characters, directory fragments in names, nonexistent files, unsupported batch files, and unsupported wrappers are rejected. Spaces and Unicode remain ordinary path characters.

Node documents that `.cmd` and `.bat` files cannot be executed directly on Windows without a shell. DevStation therefore does not enable `shell: true`. Resolved npm/npx wrappers and recognized Corepack pnpm/yarn wrappers are translated to a verified sibling JavaScript entry point and a separately resolved `node.exe`, retaining every saved argument as one spawn argument. Other `.cmd`/`.bat` wrappers are rejected until a wrapper-specific safe translation exists. Native bun, Python, dotnet, cargo, Docker, Node, and custom absolute executables work when their resolved target is supported. Flutter's standard batch launcher is currently rejected rather than interpreted through a shell.

## Runtime launch validation, arguments, and environment

Immediately before spawn, the manager reloads the project and service, re-runs realpath-based project containment and directory accessibility checks, validates the complete persisted configuration, resolves arguments once, and resolves the executable. The remaining filesystem time-of-check/time-of-use window between validation and process creation is unavoidable without a directory handle based launcher.

The child receives a fresh copy of the required OS environment. Environment names are compared case-insensitively on Windows. Daemon authentication, database, and recognized DevStation internal secret variables are removed. The configured service port is injected only for `ENVIRONMENT_VARIABLE`; `COMMAND_ARGUMENT` appends one freshly resolved structured argument array; `MONITOR_ONLY` changes neither; no-port services receive neither. The daemon's own `process.env` and project files are never modified.

## Port preflight

Before launch, configured ports are compared with active managed services and protected daemon listeners, then checked with a bounded loopback bind probe. A successful probe is advisory and cannot prevent a later bind race. DevStation never selects another port or terminates an external owner. Full inventory, ownership lookup, and Kill Port remain PR-07.

## Concurrency and mutation safeguards

A keyed FIFO lifecycle mutex serializes start, stop, restart, configuration update, and removal per service. Restart performs stop and a fresh configuration resolution under one lock. Project operations call the same service operations and therefore cannot bypass synchronization. Shutdown sets a global launch gate before acquiring service locks. Active or unresolved states reject update, quick-port edit, and deletion with `ACTIVE_SERVICE_CONFIGURATION_LOCKED`. Existing project relocation/removal rules already reject projects with configured services.

## API, gateway, and frontend integration

Shared strict Zod contracts cover runtime snapshots, diagnostics, per-service results, project summaries, and partial project operation results. Authenticated daemon routes provide project runtime lists, individual runtime state, service start/stop/restart, and project start/stop. They accept no executable or argument body. Fixed same-origin Next.js routes preserve existing gateway security and response validation, and mutations are never automatically retried.

One project-scoped TanStack Query polls while any service is transitional or running, with bounded retries and no per-card loop. Service cards show daemon-authoritative state, PID, uptime, configured port, diagnostics, and Start/Stop/Restart controls. Active state disables configuration mutation with stop-first guidance. Project controls show aggregate counts and partial failures. An Open Application link is limited to loopback HTTP for eligible frontend services with a configured port and is labelled as an expected URL, not readiness proof.

## Output, shutdown, and recovery

Stdout and stderr are always piped and consumed into a byte-bounded diagnostic tail. API diagnostics are sanitized and do not expose environment values. No persistent logs, terminal semantics, or WebSocket streaming are added. Shutdown rejects new launches, closes HTTP intake, stops all owned processes through the same locks within bounded deadlines, then disconnects Prisma. Normal browser or Next.js shutdown has no effect on daemon-owned children. After daemon crash/restart, processes are not adopted from PIDs or ports; with the native strategy, descendants may survive a forced daemon death and are not claimed as managed.

## Proposed files and implementation sequence

1. Add shared runtime contracts and pure executable/environment/port helpers.
2. Add runtime registry, keyed locks, process adapter, and lifecycle manager.
3. Inject the manager into daemon routes and shutdown; guard service mutations.
4. Add fixed daemon client/gateway and App Router mappings.
5. Add project-scoped runtime queries, service controls, and project controls.
6. Add deterministic unit/API tests plus harmless Windows fixture integration tests.
7. Update architecture and daemon documentation, run regression/build/browser checks, and record actual results here.

Expected additions live under `daemon/src/process/`, `lib/contracts/runtime.ts`, explicit runtime API route directories, and focused tests/fixtures. No database migration or runtime dependency is planned.

## Testing strategy and acceptance criteria

Tests cover PATH/PATHEXT resolution, absolute/space/Unicode paths, missing and unsupported wrappers, npm/npx translation, argument/metacharacter boundaries, secret filtering, all port strategies, registry generations, state transitions, stale events, duplicate/concurrent operations, mutation locks, partial project results, port conflicts, bounded output, shutdown gating, and sanitized contracts. Windows integration uses temporary Node fixtures only and verifies real launch, output, environment/argument ports, restart, tree stop, unrelated-process protection, and cleanup. API/gateway regression retains authentication, Host, Origin, CSRF, body, deadline, and token-isolation checks. Type checks, lint, Prisma validation/generation/status, all test suites, both builds, compiled smoke checks, whitespace validation, and rendered Edge verification complete review readiness. No check will be reported as passed unless run.

Acceptance requires authoritative daemon-owned lifecycle state; duplicate prevention; generation-safe restart; active configuration locking; safe direct/native or translated-wrapper execution; no secret inheritance; structured port injection; project partial results; bounded diagnostics; normal owned-tree cleanup; fixed secure browser mappings; and honest reporting of unverified termination.

## Out of scope

Global port inventory/Kill Port, arbitrary external termination, automatic port reassignment, dependency orchestration, crash restart, persistent execution history, full logs, WebSockets, PTYs/terminals, `.env` editing, arbitrary shell endpoints, Git/Docker management, Windows service installation, and application-shell redesign remain out of scope.

## Implementation and verification record

Repository preflight on 2026-11-29 found a clean `feat/service-process-controls` worktree exactly at parent commit `e11cd19cb64e8f44e86c2fe46484b66205ff69ce`, matching `origin/feat/service-configuration` after fetch with zero divergence. GitHub CLI is unavailable and the GitHub connector rejected the repository search, leaving the parent pull request status unverified. All implementation changes are unstaged.

Implemented shared runtime/Zod contracts; the `daemon/src/process/` resolver, environment policy, port probe, bounded output, registry, lock, process adapter, and manager; generation-safe start/stop/restart and partial project operations; active-configuration safeguards; shutdown integration; authenticated Hono routes; fixed Next.js gateways; browser clients; project-scoped polling; service controls, status/PID/uptime/failure display; Start All/Stop All; and a loopback-only expected Open Application link. No dependency or database migration was added.

Executable resolution uses filesystem/PATH inspection without discovery commands. `.exe` and `.com` launch directly. Installed npm/npx and recognized Corepack pnpm/yarn `.cmd` files translate to `node.exe` and verified CLI entry points; all other `.cmd`/`.bat` wrappers fail closed. Child arguments remain arrays. Database/daemon/internal secrets are removed case-insensitively on Windows. Port strategies were exercised against real HTTP fixtures. Output is consumed into a 16 KiB tail and is not presented as a terminal or persistent log.

The initial results below describe the pre-supervisor baseline. The Windows ownership follow-up uses the job mechanism documented above and has its own verification record.

Verification results:

- 66/66 daemon, process, security, API, and gateway tests passed. The 21 focused process tests cover real npm-wrapper launch, space and Unicode executable paths, real HTTP port injection, competing managed-port reservations, external-port protection, duplicate-start locking, stale-event isolation, partial project results, unverified termination, immediate exit, restart, crash, descendant termination, and shutdown gating.
- 14/14 persistence/configuration unit tests and 13/13 isolated PostgreSQL integration tests passed. The combined count was 93, with zero failures or skips.
- Prisma 7.10.1 schema validation/client generation, `devstation` and `devstation_test` migration status, and database connectivity passed. Both databases remained on the existing three migrations; no schema change was made.
- Frontend and daemon TypeScript checks, ESLint with no warnings after cleanup, daemon production build, Next.js production build, compiled daemon liveness smoke, and Git whitespace validation passed. The Next route manifest includes all seven fixed runtime routes.
- Microsoft Edge 158.0.4370.45 passed the established rendered service regression after updating its intentionally changed aggregate-text expectation. The full established UI run passed registration, service safeguards, themes, keyboard/focus behavior, 320/768/1440 layouts, recovery, console/network checks, and token isolation.
- The rendered process workflow exercised Start, Stop, Restart, Start All and Stop All, browser refresh, independent Next.js restart, active-edit locking, responsive widths, and token isolation. It verified OS-level exit of the original PID after Restart and the current PID after Stop and Stop All.

Bulk actions serialize per project and process batches of up to four services in persisted listing order. Start All treats an already-running service as a successful no-op. A failed service leaves successful launches running. Port reservation serializes per port across projects. Runtime reads allocate no persistent entries. The registry retains at most 256 completed entries alongside live and unresolved executions, and successful configuration changes clear previous runtime history for that service.

PR-07 can use the runtime snapshot to associate a verified listener with an execution. The configured port alone is advisory. PR-08 can attach stream-aware consumers at process creation and use the execution UUID to separate output across restarts. The diagnostic tail stays private to the daemon.

The original ownership gate remained open at that baseline. The follow-up resolves termination through native job ownership and verifies operating-system behavior on the supported Windows configuration. Cross-browser rendering, non-Windows tree ownership, prohibited application-control policies, and broker-created workloads are outside these guarantees. Full listening-port inventory and readiness checks remain PR-07 work, with streaming output reserved for PR-08.

### Windows ownership follow-up verification

- The native tests verify the root and two descendants disappear after Stop. A detached HTTP descendant survives its own root exit, remains in the execution, blocks duplicate launch and edits, and releases its listener on Stop or Restart. Restart produces a new execution generation and an unrelated process stays running. Repeated Stop is idempotent. Actual malformed executable and outer-job process-limit failures produce no verified launch. Forced supervisor termination releases a descendant listener. A simulated missing termination confirmation retains `UNKNOWN` and blocks Restart, and the lock tests cover shutdown during pending startup and termination.
- The compiled daemon with the deployed supervisor passed the Edge workflow. A keyboard Start opened a real descendant listener. Restart and Stop released the previous PIDs and listeners. Two of three registered services started, the third produced a visible partial failure, and Stop All preserved a running service from a separate project. The runtime showed PID, uptime, root-exit details and daemon disconnection. Edit, Remove and quick-port controls were disabled while the service was active. Refresh, closing and reopening Edge, and independently restarting Next.js preserved the same daemon execution.
- The verifier forcibly terminated the compiled test daemon with three live jobs. It observed the remaining root and descendant PIDs exit and both fixture listeners close. The separate supervisor-death test terminated only its own helper and confirmed its detached descendant and listener exited.
- The established Edge project and configuration workflows passed on the same build, including themes, responsive widths, keyboard navigation, daemon recovery and token isolation. Application and test migration status stayed current. The package script changes add the supervisor build, and dependency versions and schemas are unchanged. Prisma readiness keeps its existing request deadline and does not cancel an in-flight Prisma query.
- The final automated result was 99 passing tests with zero failures or skips: 72 daemon, 14 persistence unit and 13 PostgreSQL integration tests. Next.js, daemon and supervisor production builds, both TypeScript checks, ESLint, Prisma validation and generation, both migration-status checks, database connectivity and Git whitespace checks passed. Windows integration ran on x64 Windows 11 build 26300 with Node 22.23.3. The cleanup audit found no matching fixture processes or directories, and the listener probes confirmed release.

The tested Windows ownership gate is satisfied. Review, commit and raise can proceed on the existing stack. Merging remains subject to normal review and the parent branch dependency. The production artifact must include the x64 supervisor alongside the daemon. Other Windows architectures, incompatible outer-job policy combinations beyond the job-limit probe, and processes delegated to an external broker remain outside the verified configuration.
