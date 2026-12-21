# Daemon development

## Service configuration discovery and launch eligibility

`POST /projects/:projectId/services/discovery` accepts an absolute Windows working directory within the registered project. It scans through the same admission and filesystem protections as saved-service discovery and uses the Windows managed executable resolver against fixed launcher names. Native and recognized wrapper matches report resolvability. Unsupported batch launchers and wrapper layouts remain unavailable for automatic selection.

## Ordered service startup

Start and Start All return an admitted PREPARING execution for services with configured pre-commands. The daemon continues the sequence after the HTTP request. Stop and Stop All cancel the current generation and wait for verified job cleanup. Restart during preparation returns SERVICE_BUSY. Restart of a running service uses its active profile with the latest saved values and admits a new sequence after the previous job has stopped.

Preparation uses one Windows job per command and one execution ID and Service Logs stream for the entire attempt. Each command has 10 minutes and the sequence through main-command preflight has 30 minutes, measured with a monotonic clock. Windows cleanup requests job termination and waits up to 1.5 seconds, then may terminate the supervisor and wait up to another 3 seconds. Loss of the job-empty acknowledgement leaves UNKNOWN and blocks replacement. The main process uses the existing supervisor startup deadline. The daemon admits at most four preparation sequences and 128 active or unresolved service executions. Restart reserves a preparation slot through old-job cleanup. Unresolved preparation retains its slot while ownership remains unverified. Excess admission returns HTTP 503 PREPARATION_CAPACITY. Project admission continues in groups of four and reports each service's result independently.

The selected environment profile and filtered inherited variables are captured at admission. Only the main command receives configured port injection and placeholder expansion. Before main launch, the daemon checks the configured port under its port lock. It checks working-directory containment and canonical identity before every process launch. A path may still change between revalidation and native process creation. See [the execution and verification record](prs/PR-27-service-pre-command-execution.md).

## Service stack discovery (PR-21)

The fixed authenticated service discovery GET operation performs bounded manifest inspection under the registered project root. It returns technology provenance, manifest state, command descriptors, and sanitized warnings. Unknown stacks and partial scans are typed results. Discovery uses the existing request security boundary and a smaller scan deadline, with up to three independent in-flight scans. See [PR-21 API and filesystem limits](prs/PR-21-service-stack-discovery.md).

If the saved canonical root now resolves elsewhere, discovery returns HTTP 409 `PROJECT_ROOT_CHANGED` before inspecting service manifests. Restoring the original directory allows Rescan to recover. Service directory validation and project-scoped terminal startup also require the saved root to resolve to its original path.

Python requirement parsing checks the scan deadline between lines and yields between batches. Discovery runs TOML parsing in a worker that is terminated on timeout or cancellation, and the scan retains its admission slot until the worker shuts down.

## Development port projection

Authenticated `GET /ports/development` returns the bounded development list. `GET /ports/development/:port` inspects current owners of one validated numeric port without issuing termination confirmations. The existing inventory, inspection and termination endpoints continue to use the full native view. The development response omits paths, command lines, environment data and confirmation tokens. Running and numeric reads share one in-flight native scan and ownership projection. The fixed gateway caps development response bodies at 8 MiB. The shared log snapshot and stream routes accept an optional execution UUID scoped to the requested project and service. See [PR-25](prs/PR-25-development-ports-workspace.md).

## Service execution environments (PR-20)

The daemon exposes authenticated service/project-scoped environment profile listing and revision-checked `PUT` save routes, plus explicit row reveal and lock/unlock routes. The fixed Next.js gateway preserves Host, Origin, CSRF, no-store, and response validation. The database stores AES-256-GCM payloads using the dedicated `DEVSTATION_ENV_ENCRYPTION_KEY` from the ignored `.env`; use `npx.cmd tsx scripts/provision-environment-key.ts` only after applying migration and back up the key securely. The key is consumed by the daemon and maintenance scripts, while the Next.js server also loads the root `.env` into its server process; it is never a public browser variable. No verified backup or key rotation exists yet. Missing or incorrect keys fail closed when encrypted values are needed, although the daemon can start before such an operation. A selected profile is loaded at Start/Start All and merged into a filtered child environment; Restart reloads the recorded profile. Existing active processes keep their original environment until restarted. The Windows Job Supervisor receives the environment through process creation, never through command arguments. The independent Ports inventory and Kill Port protections remain.

Interactive sessions use the daemon terminal manager and an x64 Windows terminal helper built by the existing supervisor build command. The shell registry is in memory and independent of managed services. See [terminal ownership and transport](prs/PR-09-powershell-terminals.md).

The authenticated `/system/diagnostics` endpoint is read-only and fixed. It reports the daemon instance UUID, Node version, architecture, active managed-service count, and capacity-reserving terminal count from the live managers. It does not run database work or enumerate the operating system. `/health/live` remains independent of PostgreSQL; `/health/ready` shares one bounded probe even after the HTTP deadline until the underlying Prisma operation actually settles.

The custom web listener configures Node to allow 5,000 ms for headers and 10,000 ms for receipt of the entire HTTP request. Node checks incomplete connections every 500 ms. Expiration can take until the next sweep, plus any event-loop scheduling delay. The 5,000 ms keep-alive timeout applies to idle sockets after a completed response. The general socket inactivity timeout remains disabled.

Once the request is received, SSE responses and native folder-picker responses can remain open under their own lifecycle rules. Upgraded terminal sockets use the WebSocket transport lifecycle. SSE keeps its separate 30-second blocked-write and final-flush deadlines. The web listener caps headers at 100. Existing fixed JSON gateways stream-parse at most 16 KiB; the service-environment profile gateway allows up to 80 KiB for its bounded 64-row payload. The daemon independently enforces an 80 KiB body limit and authenticated Host/Origin policy. Environment gateway responses are bounded to 256 KiB. See the [Node.js HTTP server documentation](https://nodejs.org/download/release/v22.23.3/docs/api/http.html#httpcreateserveroptions-requestlistener).

### Windows folder picker

`POST /api/filesystem/select-folder` uses the configured web Host, exact browser Origin and CSRF header. The fixed daemon `POST /filesystem/select-folder` requires the loopback Host and server-side bearer credential. Its strict body allows an optional local-drive directory hint and registered project ID. The daemon checks canonical paths and, for services, realpath-based containment. The response contains a result status and the canonical path only when selection succeeds.

The x64 .NET Framework 4.x build produces `dist/daemon/windows/DevStation.FolderPicker.exe`. It uses Windows Forms `FolderBrowserDialog` on an STA thread in the daemon's interactive user desktop. The helper disables the New Folder button and receives only the validated hint through an argument array. It runs under the current user's permissions and returns a single base64 UTF-8 path through a bounded pipe. The dialog has its own window and can appear behind the browser. Session-zero services and processes lacking an interactive window station are unsupported. See the [Windows Forms folder dialog reference](https://learn.microsoft.com/en-us/dotnet/api/system.windows.forms.folderbrowserdialog?view=netframework-4.8).

One request is admitted globally before project lookup, path inspection or helper launch. There is no queue. The 120-second deadline includes lookup, dialog and selection validation. Browser disconnect, explicit cancellation, and daemon shutdown cancel the operation. The daemon closes the helper's control pipe and requests termination. The helper also exits on control-pipe EOF if its daemon disappears. Admission stays occupied until child close and any in-flight validation settle. The browser can cancel immediately and ignores results from obsolete requests. No project or service lifecycle lock is held while browsing.

Local Station's independent Node.js daemon provides authenticated health, readiness, project registration, bounded directory browsing, managed service lifecycle control, and local listener inspection and termination.

## Local configuration

Copy `.env.example` to the ignored `.env` if it does not already exist. Preserve the existing `DATABASE_URL` and add:

```dotenv
DAEMON_HOST="127.0.0.1"
DAEMON_PORT="7701"
DAEMON_URL="http://127.0.0.1:7701"
DAEMON_AUTH_TOKEN="<generated secret>"
DEVSTATION_WEB_PORT="7700"
```

Generate a 32-byte base64url token locally:

```powershell
npm.cmd run daemon:secret
```

Copy the output into the ignored `.env`. Never commit the value, put it in a `NEXT_PUBLIC_` variable, pass it in a URL, or paste it into browser code. Next.js and the daemon read the same root `.env`, but only server-side code imports the gateway configuration.

`DAEMON_HOST` accepts only `127.0.0.1` or `::1`. `DAEMON_PORT` must be an integer from 1 through 65535. `DAEMON_URL` must use plain local `http:`, match the configured host and port exactly, and contain no credentials, path, query, or fragment. HTTP is acceptable here because traffic never leaves loopback and the high-entropy credential is not exposed to the browser; future remote transport would require a different security model.

## Development startup

Start Next.js and the daemon in separate terminals:

```powershell
npm.cmd run dev -- --hostname 127.0.0.1 --port 7700
npm.cmd run daemon:dev
```

The daemon validates all configuration before opening a listener. Starting either runtime does not start the other, and starting the daemon does not start registered projects.

## Production-style startup

Build both artifacts:

```powershell
npm.cmd run build
npm.cmd run daemon:build
```

Then start them independently:

```powershell
npm.cmd run start -- --hostname 127.0.0.1 --port 7700
npm.cmd run daemon:start
```

`daemon:build` regenerates Prisma Client before compiling. `daemon:start` executes `dist/daemon/src/index.js` with Node. Generated Prisma source is compiled into the daemon output; `tsx` is not used for production startup.

## HTTP endpoints

Every daemon endpoint requires the server-only header `Authorization: Bearer <DAEMON_AUTH_TOKEN>` and the configured exact `Host`. Direct requests containing an `Origin` are rejected. Responses use `Cache-Control: no-store` and consistent JSON envelopes.

| Endpoint | Success | Failure behavior |
| --- | --- | --- |
| `GET /health/live` | Daemon version and `live` | Independent of database connectivity |
| `GET /health/ready` | Database availability and check latency | `503 DATABASE_UNAVAILABLE` on failure or deadline |
| `GET /system/info` | Version, platform, uptime | No environment, credential, path, or user inventory |
| `GET /projects` | Ordered project summaries and configured service counts | No per-project filesystem scan |
| `POST /projects` | Validate and register an existing directory | Duplicate physical/normalized paths return `409` |
| `GET /projects/:id` | Persisted details and current directory availability | Missing directories do not remove registrations |
| `PATCH /projects/:id` | Allowlisted metadata and safe root changes | Root changes with services return `PROJECT_HAS_SERVICES` |
| `DELETE /projects/:id` | Remove registration only | Never removes files; services block removal |
| `GET /filesystem/roots` | Accessible local drive roots | Remote shares are excluded |
| `GET /filesystem/directories` | One bounded directory level | Directories only; no recursive scan |
| `POST /filesystem/validate` | Canonical path and suggested name | Existing accessible directories only |
| `GET /projects/:projectId/services` | Ordered persisted service configurations | Parent project must exist |
| `POST /projects/:projectId/services` | Validate directory and create configuration | Never executes the configured command |
| `GET /projects/:projectId/services/:serviceId` | One project-owned service | Cross-project access is not allowed |
| `PATCH /projects/:projectId/services/:serviceId` | Allowlisted configuration update | Preserves internal legacy expected-port fields for existing registrations |
| `GET /projects/:projectId/services/:serviceId/environments/:environment` | Profile rows and revision; sensitive values omitted | Project-owned service and Development/Testing profile only |
| `PUT /projects/:projectId/services/:serviceId/environments/:environment` | Atomic revision-checked profile save | Locked rows cannot be changed or omitted |
| `POST /projects/:projectId/services/:serviceId/environments/:environment/:rowId/reveal` | Explicit single-row plaintext reveal | Row must belong to the service and profile |
| `POST /projects/:projectId/services/:serviceId/environments/:environment/:rowId/lock` | Revision-checked lock or unlock | Explicit state transition only |
| `DELETE /projects/:projectId/services/:serviceId` | Remove configuration only | Never deletes files or stops processes |
| `GET /projects/:projectId/services/runtime` | Runtime snapshots and aggregate counts | Live daemon registry only; no persisted PID adoption |
| `GET /projects/:projectId/services/:serviceId/runtime` | One project-owned runtime snapshot | Cross-project access is rejected |
| `POST /projects/:projectId/services/:serviceId/start` | Validate and launch the persisted service | Optional strict `{ "environment": "DEVELOPMENT" | "TESTING" }` body; no executable/argument input |
| `POST /projects/:projectId/services/:serviceId/stop` | Stop the currently owned process tree | Never targets by name or port |
| `POST /projects/:projectId/services/:serviceId/restart` | Confirm stop, reload configuration, launch a new generation | Refuses replacement after unverified termination |
| `POST /projects/:projectId/start` | Start all configured services with per-service results | Optional selected profile body; partial failures are preserved |
| `POST /projects/:projectId/stop` | Stop all owned project services with per-service results | Uses individual service locks |
| `GET /projects/:projectId/services/:serviceId/logs` | Latest retained execution snapshot | Bounded in-memory history only |
| `GET /projects/:projectId/services/:serviceId/logs/stream` | Replayable fetch-based SSE stream | Cursor validation, heartbeat, cancellation, and subscriber limits |
| `GET /ports` | Bounded TCP/UDP endpoint inventory | Truncation is explicit |
| `GET /ports/inspect/:port` | All visible endpoints for a port and eligible confirmation IDs | Accepts integers from 1 to 65535 |
| `POST /ports/terminate` | Verified stop with a separate endpoint observation | Accepts only a single-use confirmation ID |

The browser never calls these endpoints. It calls the fixed same-origin `GET /api/daemon/status` gateway, which can report Not configured, Connected, Degraded, or Disconnected. Connecting is the browser's initial in-flight state.

Project and filesystem calls likewise pass through fixed same-origin Next.js routes. Mutations require the gateway CSRF header; operations with a payload require validated JSON, while stop, restart, and reveal require an empty body. The daemon token is constructed only in server code. Gateway responses are `no-store`, upstream contracts are validated, and operating-system errors are reduced to stable application error codes.

Service configuration uses the same fixed-gateway boundary. Every nested operation verifies project ownership. Create and working-directory updates resolve the registered root and candidate, require an accessible directory, and reject resolved paths outside the root. Later directory unavailability is reported without removing stored configuration.

The daemon resolves executable names/paths immediately before launch. Native `.exe`/`.com` targets run without a shell. npm/npx and recognized Corepack pnpm/yarn `.cmd` wrappers are translated to `node.exe` plus a verified installed JavaScript entry point; unsupported wrappers such as Flutter's batch launcher fail closed. Selected service-profile values overlay a copied, credential-filtered child environment. Legacy environment-variable and command-port strategies remain launch-compatible until migrated by `scripts/migrate-service-port-config.ts`; the migration preserves argument boundaries and expected-port preflight. Port bind preflight is advisory and never kills or reassigns an external owner.

## Process ownership and runtime state

The in-memory registry holds `STOPPED`, `PREPARING`, `STARTING`, `RUNNING`, `STOPPING`, `FAILED`, or `UNKNOWN`, the current execution UUID, live child handle, PID, timestamps, configured port, exit metadata, and a bounded output tail. A process becomes running only after Node's spawn event. Main exit and error handlers check both the current execution UUID and the active child handle before changing state. Preparation tracks completed jobs and keeps PID and uptime for the main service only. Uptime is calculated from the recorded start time.

The Windows service supervisor owns an unnamed Job Object. It assigns the root during `CreateProcessW`, and uses a handle allowlist to pass NUL input and separate stdout/stderr pipes. The daemon receives bounded-size output records, a root-exit record, and a final record only after the job's active-process count reaches zero. Root exit clears the displayed PID and retains the execution and configuration locks while descendants remain. Windows Stop uses bounded, forced `TerminateJobObject` because generic console-signal delivery cannot safely target every service. It never targets a numeric PID.

An unexpected supervisor exit causes `UNKNOWN` when job emptiness was unverified. If the supervisor stalls after a Stop request, the daemon can terminate the supervisor using its live process handle and still reports an unverified result. On daemon death, control-pipe EOF exits the supervisor. On supervisor death, Windows closes its non-inheritable job handle and terminates the remaining job members. Nested-job incompatibility and elevation-required launch fail closed. The job enables neither breakaway flag. External brokers that launch outside the job are out of scope, including Windows services and work delegated to Docker.

### Windows supervisor build and deployment

Use x64 Windows 10/11 or Windows Server 2016+ with the .NET Framework 4.x runtime. The repository's build compiles `daemon/windows/JobSupervisor.cs` using the Windows .NET Framework x64 `csc.exe`. `npm.cmd run daemon:build:supervisor` builds just the supervisor. Development, production daemon builds, and the daemon test command invoke this build. Deploy `dist/daemon/windows/DevStation.JobSupervisor.exe` with the compiled daemon, retaining that relative location. The runtime does not compile or download a helper. If the executable is missing, service launch fails with a build instruction in runtime diagnostics. The implementation uses first-party Windows APIs and has no third-party native dependencies or separate license payload. ARM64, 32-bit host distributions, and application control policies that prohibit the locally built executable have not been verified.

Executable configuration updates and removal share the service lifecycle lock and return `ACTIVE_SERVICE_CONFIGURATION_LOCKED` while execution is active or unresolved. Environment-profile saves have separate revision checks and are allowed while a service runs; they affect its next start or restart. Project-level operations reuse individual locks. Stdout/stderr are consumed into bounded execution-specific memory; only sanitized lifecycle diagnostics reach ordinary HTTP responses. Persistent log history remains out of scope.

## Managed service logs

Run the web application with `npm.cmd run dev` or `npm.cmd run start` after `npm.cmd run build` for production. These commands start the custom Node HTTP owner and delegate page rendering, assets, and ordinary JSON routes to Next.js. The web server binds to loopback and uses `DEVSTATION_WEB_PORT`. Plain `next dev` and `next start` return 503 for the SSE route.

Establishment starts after authentication and input validation. The daemon reserves one of 32 global and four per-service slots for each pending history or SSE request. The configured request timeout is five seconds in production and ends once history is read or the subscriber is registered. Capacity pressure returns HTTP 429, a busy lifecycle operation or shutdown returns 503, and an establishment timeout returns 504. SSE connection lifetime is governed separately by heartbeat, backpressure, and cancellation.

Read-only Prisma lookups run outside the lifecycle lock. A busy service returns immediately, and the final current-generation read and subscriber registration run synchronously without queuing a lock waiter. Cancellation between project and service queries prevents the next query from starting. The driver cannot cancel an already-started lookup through these APIs. It keeps its bounded slot until it settles, even when HTTP has already returned. If all lookup slots remain occupied, new requests are rejected until those operations settle or the daemon restarts.

Service deletion invalidates pending reads and closes its subscribers. Shutdown closes admission and registered streams before closing HTTP, then stops managed processes and attempts Prisma disconnection. Driver cleanup has a separate five-second grace period in production. If it expires, the daemon executable exits with failure after the HTTP and process cleanup phases have run.

The gateway bounds pending upstream work to 64 requests globally and eight per service, validates the configured web port, and applies the five-second deadline through response headers or bounded JSON parsing. Late bodies are cancelled. The web HTTP owner independently accounts for 64 responses globally and eight per service from admission through normal finish or confirmed forced socket closure. A backpressured write or blocked final flush has a 30-second deadline. Idle heartbeats keep using the ordinary write path. On the daemon, the 256 KiB subscriber queue and single 30-second write deadline apply independently of replay. Closing a subscriber also destroys a backpressured Node response so a paused socket does not strand the adapter's drain wait.

The Windows supervisor already separates application stdout and stderr from its control protocol. It reads independent child pipes, base64-frames bounded byte records as `O` and `D`, and serializes them with lifecycle records. The Node adapter validates the record shape before decoding application bytes into separate streams. Text printed by a managed service cannot spoof `S`, `R`, `E`, membership, or other supervisor messages. No native helper change or dependency was required for real-time logs.

The daemon creates an execution log context before spawning and consumes both pipes even when no browser is connected. Each source has an independent streaming UTF-8 decoder. Records are line- or carriage-return-aligned where possible and split at 16 KiB, so an incomplete or extremely long line cannot grow without bound. Pending text is flushed at each process boundary. Preparation decoders are replaced while record sequence, subscribers and retention continue in the same execution. A root exit leaves the log open while descendants remain in the Job Object. Commands can print sensitive values to captured stdout or stderr.

Records contain project, service, execution, sequence, capture time, source, and text. `stdout` and `stderr` remain distinct; stderr is not treated as failure. `system` records come only from daemon lifecycle events. Plain-text sanitization removes ANSI and terminal control strings, including OSC clipboard operations. HTML-looking application text remains visible as inert text.

Retention defaults:

- 2 MiB and 5,000 records per execution.
- Three execution contexts per service, including an active execution if present.
- 32 MiB accounted record storage and 50,000 records across the daemon.
- 128 active contexts and 256 completed contexts globally, with at most 384 retained service map entries and 256 active decoders.
- 16 KiB per record.
- 256 KiB queued per subscriber.
- Eight subscribers per service and 64 globally.

Each active decoder holds at most one bounded pending fragment, with UTF-8 carry and constant-size control parsing state. Completion flushes both streams and releases the decoders. Completed records are evicted before active records under aggregate pressure. Empty completed contexts and service map entries are reclaimed. No eviction tombstones are retained. Once all runtime evidence is pruned, a fresh viewer cannot distinguish a service that never ran from an evicted execution. A reconnecting viewer with an old cursor receives an explicit reset. Reaching logging capacity preserves service launch and pipe draining while reporting log history unavailable for that run. These limits bound log data and object counts and do not represent a hard JavaScript heap limit.

The viewer loads the JSON snapshot and opens the fixed `/logs/stream` gateway with a cursor formatted as `<daemon-instance-uuid>.<execution-uuid>.<sequence>`. The cursor represents accepted output. Sequence zero means before the first record, and `00000000-0000-4000-8000-000000000000.0` represents an instance with no current execution. A direct request without a cursor replays retained output from the beginning. Malformed and ahead-of-stream cursors for the current identity return HTTP 400. A gap accounts for the range after the last accepted sequence through the new earliest sequence minus one. An execution reset starts the replacement at zero. Daemon replacement or unavailable historical context is reported explicitly. Replay is pulled from retained storage before queued live output. JSON event validation and SSE framing continue to isolate application text.

Hono's generic finite request timeout remains enabled for ordinary routes. Log snapshots and SSE use the dedicated establishment deadline. Snapshots finish as bounded JSON responses. An established SSE response uses bounded subscribers, heartbeat, abort handling, and shutdown cleanup. The web gateway applies its establishment deadline through upstream response headers for SSE and through bounded JSON reads for snapshots. The HTTP owner then forwards SSE incrementally and propagates browser cancellation.

The service log viewer is read-only. Pause and Clear View are local presentation controls and do not pause the process, stop pipe consumption, delete daemon history, reset sequences, or affect another tab. Copy operates only after an explicit action. Managed applications can print secrets or personal data; Local Station filters its own known credentials from child environments and internal diagnostics but does not claim comprehensive redaction of application output. Review copied logs before sharing.

## Windows listener inspection and termination

The existing `daemon:build:supervisor` command builds both x64 helpers with .NET Framework 4.x `csc.exe`. Ship `dist/daemon/windows/DevStation.PortManager.exe` alongside the Job supervisor. Inspection uses IP Helper owner-PID tables. TCP reports LISTEN rows and UDP reports bound endpoints. Both support IPv4 and IPv6, including scoped IPv6 addresses. Handle access failures produce unresolved or protected rows. Ordinary inspection requires no elevation.

Configure `DEVSTATION_WEB_PORT` for both runtimes to the actual Next.js listening port whenever it differs from 7700. The port gateway rejects requests when the loopback Host uses a different port. Owners of the configured application and daemon ports are protected across their listeners. The daemon PID, PostgreSQL and supervisor images, session-zero processes, and known Windows infrastructure have additional protection. Windows critical-process status and the user's SID, session, integrity level, and elevation must be verifiable and compatible for termination.

The browser uses `GET /api/ports`, `GET /api/ports/:port`, and `POST /api/ports/terminate`. The last request requires the existing CSRF proof and a JSON confirmation ID. Confirmations expire after 30 seconds. The selected PID and creation time are checked again alongside the specific endpoint. Managed execution identity is rechecked under the lifecycle lock. External termination is forced and affects the one verified process. Inspect again after a timeout or stale result. Endpoint release describes one observation and another owner may bind immediately.

## Windows filesystem policy

Supported paths are drive-qualified local absolute paths (`C:\\work`); forward slashes, spaces, Unicode, trailing separators, and drive roots are accepted and normalized. Drive-relative, relative, UNC/network, and `\\?\\`/`\\.\\` device namespace paths are rejected. Comparison is case-insensitive through the stored normalized key. Registration uses real filesystem resolution, so supported junction aliases converge when Node can resolve them; child junctions and symbolic links are not offered during browsing. Directory access can change after registration, so availability is checked on detail requests and never causes automatic removal.

## Shutdown behavior

SIGINT and SIGTERM begin the same idempotent shutdown path. The launch gate closes first, the daemon stops accepting HTTP work, gives active requests a bounded grace period, stops all currently owned service trees through their lifecycle locks, and disconnects the process-scoped Prisma client. Cleanup errors remain failures rather than falsely successful shutdown. A port conflict never terminates another process. Windows automatic-start/service registration is not implemented.

## Verification

```powershell
npm.cmd run test:daemon
npm.cmd run daemon:typecheck
npm.cmd run daemon:build
npm.cmd run daemon:verify:browser
node scripts/verify-process-browser.mjs
```

The browser verifier requires a completed Next.js production build, the configured PostgreSQL database, and Google Chrome at its standard 64-bit Windows path. It creates an ephemeral token and Chrome profile, starts the two compiled runtimes, validates live state transitions, and cleans up its child processes.

## Troubleshooting

- `DAEMON_AUTH_TOKEN is required`: generate a secret and add it only to the ignored `.env`.
- `DAEMON_URL hostname/port must match`: keep `DAEMON_HOST`, `DAEMON_PORT`, and `DAEMON_URL` consistent.
- `Daemon port 7701 is already in use`: inspect the existing listener; the daemon never kills it automatically.
- UI shows **Not configured**: Next.js did not receive a valid daemon URL/token configuration. Restart it after changing `.env`.
- UI shows **Disconnected**: the daemon is stopped, unreachable, returned an invalid contract, or rejected the configured token/Host.
- UI shows **Degraded**: the daemon is reachable but its bounded PostgreSQL readiness check failed. Verify `DATABASE_URL`, the PostgreSQL service, and migrations without stopping the shared service.
- Generated Prisma imports are missing after checkout: run `npm.cmd run db:generate`, then rebuild the daemon.

The readiness deadline bounds the HTTP result but cannot cancel an already-started Prisma driver operation. Shutdown still disconnects the process client; cancellable database probes can be revisited if later endpoints need stricter resource cancellation.

The terminal helper has its own bounded control queue: at most 64 input frames and 128 KiB, counting the native write in progress. Its reader can observe daemon control-pipe EOF while the write worker blocks. Explicit termination proceeds on the ownership thread; Node forces helper closure after two seconds if needed. The unnamed kill-on-close Job Object then reclaims the shell and ordinary descendants. The helper's input receipt means `WriteFile` completed, not that PowerShell processed the text. Run `npm.cmd run daemon:build:supervisor` after changing `daemon/windows/TerminalSupervisor.cs`; compiled x64 .NET Framework helpers must accompany a production daemon deployment.
