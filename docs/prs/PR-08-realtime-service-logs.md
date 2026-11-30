# PR-08 Real-time Service Logs

## Objective and dependency

Implement bounded, execution-aware stdout and stderr capture, authenticated replayable streaming, and a read-only service log viewer. The work is on `feat/realtime-service-logs`, stacked on `feat/port-management` commit `924a3f2a1277319ea922b5be5e9a998040da115b`. Interactive terminals, PTYs, stdin, persistent log history, and automatic export remain out of scope.

## Existing output architecture findings

The daemon process manager creates an execution UUID before launch and guards lifecycle callbacks with that generation. On Windows, `JobSupervisor.cs` atomically creates the root inside an unnamed kill-on-close Job Object and gives the managed job separate stdout and stderr pipes. Two native relay threads continuously read those pipes, base64-encode bounded byte chunks, and write `O` and `D` protocol records to the supervisor's private stdout under a lock. The Node adapter validates every protocol record before decoding `O` into its stdout `PassThrough` and `D` into stderr. Application output therefore cannot be interpreted as lifecycle control, even if it prints supervisor-looking or SSE-looking text.

The existing manager immediately consumes both streams into one 16 KiB diagnostic tail. That tail does not distinguish sources, uses non-streaming UTF-8 decoding, has no record identity or replay, and is replaced on restart. It remains useful to existing ownership tests but is not sufficient as the log source. Output collection already continues after root exit while job descendants retain inherited pipe handles; the supervisor sends final exit only after job emptiness and briefly joins both relay threads. The native protocol has a 3 KiB relay read and bounded base64 record size, so no native change is planned.

## Transport evaluation and selection

- Native `EventSource` provides automatic retry and `Last-Event-ID`, but cannot set the existing browser-to-daemon bearer header. It could call the same-origin gateway, but offers weaker cancellation, error inspection, and retry control than required by the viewer.
- Fetch-based SSE works with the App Router's Web `Response`/`ReadableStream` support, lets the fixed Next.js gateway add daemon credentials, propagates abort signals, supports an execution-aware cursor, and permits bounded client retry and protocol validation. It is selected.
- WebSockets are unnecessary for one-way logs and would introduce an upgrade/authentication path that PR-09 will need to design around bidirectional PTY requirements.
- Polling would increase latency and request volume and is retained only as a conceptual fallback, not the primary implementation.

The Hono streaming helper supports abort callbacks and SSE framing. Hono's timeout middleware explicitly cannot wrap streaming responses, so ordinary JSON routes retain the configured deadline while the authenticated log stream is excluded and uses heartbeat, abort, and shutdown cleanup instead. Next.js 16 route handlers support Web `ReadableStream` responses directly. No dependency is required.

## Log manager architecture

`daemon/src/logs/manager.ts` will be the sole authority for in-memory managed-service logs. It will own execution creation, independent stdout/stderr streaming decoders, plain-text control-sequence sanitization, record creation, monotonic sequence assignment, bounded retention, service/execution eviction, replay, subscribers, and shutdown cleanup. The process manager will create a log execution before spawning, ingest the two streams independently, flush them when the supervisor closes, and emit trusted system lifecycle records. Stale callbacks must carry the execution ID and cannot write into a replacement context.

The shared contract will contain project, service and execution UUIDs, a positive integer sequence, an ISO capture timestamp, `stdout`, `stderr`, or trusted `system` source, and text. Sequence numbers are scoped to one execution. The daemon instance UUID plus execution UUID and sequence form the cursor; timestamps are display metadata only.

## Decoding, framing, and safe text

Each output source has its own fatality-tolerant `TextDecoder` in streaming UTF-8 mode, so split multibyte characters are preserved. Records are bounded text chunks aligned to LF, CRLF, or carriage-return progress updates where possible. Pending content is emitted before it can grow beyond the individual-record limit, and incomplete final content is flushed on completion. Whitespace, tabs, indentation, Unicode, and empty lines are preserved. Sequence assignment records observed daemon ingestion order but does not claim an unknowable OS-level order between independent pipes.

PR-08 renders plain text only. A stateful sanitizer removes ANSI CSI, OSC, DCS and other escape/control strings across chunk boundaries, including clipboard and device-control sequences, while retaining line endings and tabs. React text nodes are used; no unsafe HTML, link activation, script evaluation, or terminal emulation is permitted.

## Retention and resource limits

Planned defaults are 2 MiB and 5,000 records per execution, three executions per service, 32 MiB aggregate retained bytes, 16 KiB maximum UTF-8 bytes per record, 256 KiB queued per subscriber, 64 subscribers globally, and eight per service. Byte accounting includes retained text plus a conservative fixed metadata estimate. Oldest records, then oldest completed executions, are evicted deterministically. The earliest retained sequence remains visible, sequence numbers never reset within an execution, and a replay cursor older than retained history produces an explicit gap event. Logs remain memory-only and disappear on daemon replacement.

## Replay, subscription, and backpressure

The viewer obtains one bounded snapshot, then registers its stream cursor synchronously in one JavaScript turn before live delivery is enabled. Output captured between snapshot and subscription is replayed without a race. A valid cursor resumes strictly after its sequence. Mismatched daemon/execution identities produce reset metadata; malformed cursors are rejected. The viewer follows the newest execution and treats replacement as an explicit boundary rather than merging generations.

Every subscriber has a bounded queue. Ingestion never awaits or writes directly to a browser. A slow subscriber exceeding its queue budget is closed and must reconnect/replay; other subscribers and process pipes are unaffected. Heartbeats are emitted every 15 seconds. Abort, response cancellation, service deletion, daemon shutdown, and queue overflow remove timers and registrations. Closing a stream never changes service state.

## Protocol and authenticated gateway

Daemon endpoints will provide a bounded JSON snapshot and an SSE stream beneath the existing project/service route hierarchy. Events are JSON payloads framed by the SSE helper, never raw application output. Categories are metadata, record, lifecycle/reset, gap, heartbeat, and terminal stream error where possible. The existing daemon middleware continues exact Host validation, Origin rejection, bearer authentication, no-store headers, and identifier/project ownership checks.

The browser calls only fixed same-origin App Router routes. Gateway validation preserves loopback Host and Origin policy, keeps the daemon token server-only, fixes the upstream path, forwards only a validated cursor, preserves `text/event-stream`, and cancels upstream fetch when the browser request aborts. A short establishment deadline applies until upstream headers arrive; it is not kept for the stream lifetime. Ordinary JSON gateway behavior remains unchanged.

## Frontend architecture

A dedicated client hook will use fetch plus incremental SSE parsing rather than TanStack Query as an append-only store. TanStack Query remains responsible for service and runtime metadata. The hook validates every JSON event, deduplicates by execution and sequence, caps browser records, batches state updates, aborts on unmount, and performs bounded exponential reconnect with the last consumed cursor.

Service cards gain a View Logs action. A responsive dialog provides project/service identity, execution and runtime state, stream status, stdout/stderr/system filters, case-insensitive literal search, timestamps, word wrap, follow/jump-to-latest, visual pause/resume, copy-visible-output, and viewer-local Clear View. Pause and Clear View affect only that viewer; daemon capture, retained history, cursors, other tabs, and service execution continue unchanged. Copied text is plain and accompanied by a sensitive-output reminder.

## Proposed paths and implementation order

- `lib/contracts/logs.ts`
- `daemon/src/logs/manager.ts`
- `daemon/src/routes/logs.ts`
- process manager, daemon app, lifecycle, and service deletion integration
- `lib/daemon/log-gateway.ts` and fixed App Router log routes
- `lib/services/log-browser-client.ts`
- `components/services/service-log-viewer.tsx` and service-card integration
- focused daemon, gateway, decoder, retention, replay, and UI verification tests
- `docs/ARCHITECTURE.md`, `docs/DAEMON.md`, and this implementation record

Implementation proceeds contracts first, then manager/decoding, process lifecycle integration, daemon routes, gateway, frontend hook/viewer, automated checks, Windows fixtures, production streaming, rendered browser verification, cleanup, and final documentation.

## Testing strategy and acceptance criteria

Unit tests cover split UTF-8, CRLF/LF/CR, final fragments, very long output, source isolation, controls, sequence identity, per-execution and aggregate eviction, execution retention, gaps, concurrent replay/live registration, subscriber limits/overflow/cleanup, stale execution rejection, deletion, and shutdown. Route/gateway tests cover credentials, Host/Origin, identifiers, cross-project access, cursors, safe serialization, establishment timeout, no-store, incremental forwarding, and cancellation. Harmless Windows fixtures cover actual stdout/stderr, descendants after root exit, high volume, no viewer, reconnect, restart isolation, slow subscribers, ownership cleanup, and production builds. Browser checks cover the functional viewer, accessibility, themes, viewports, safe output, and token absence.

Acceptance requires bounded memory at every layer, continuous pipe consumption without subscribers, no generation mixing, explicit gaps/resets, authenticated fixed streaming, cancellation cleanup, duplicate-free replay, preserved Job Object ownership, and a truthful viewer. Unperformed checks will be reported as unverified; readiness will not be claimed while output loss, replay inconsistency, authentication, unbounded growth, or ownership regressions remain.

## Privacy, limitations, and out of scope

Known DevStation credentials remain filtered from child environments and internal errors must never record bearer tokens, database URLs, or raw authentication headers. Application output itself may contain secrets, personal data, or environment values; PR-08 does not claim comprehensive redaction and will not silently apply heuristic redaction. Users must review copied logs before sharing. Nothing is uploaded or written to disk automatically.

Interactive PowerShell, PTY support, stdin, arbitrary commands, terminal tabs, xterm.js, node-pty, persistent database/file logs, unmanaged process capture, remote access, analytics, automatic restart, orchestration, and PR-09 work are excluded.

## Initial implementation and historical verification

### Repository and branch verification

- Verified repository root `E:\DEV\devstation\next` and branch `feat/realtime-service-logs` with an initially clean worktree.
- Fetched and pruned `origin`. Local `feat/realtime-service-logs`, local `feat/port-management`, and `origin/feat/port-management` all pointed to the required parent commit `924a3f2a1277319ea922b5be5e9a998040da115b`; ancestry verification passed.
- GitHub CLI is unavailable, so the hosted parent pull request's open/merged state could not be queried. The remote parent branch remains present and the work remains correctly stacked on it.
- No branch creation, switch, rebase, staging, commit, push, merge, or pull-request operation was performed.

### Output architecture and native integration

The audit confirmed that PR-06 already implemented the correct native output boundary. `JobSupervisor.cs` creates separate stdout and stderr pipes for the entire Job Object and continuously relays 3 KiB reads as base64 `O` and `D` records. Its stdout is a private validated protocol channel; service output is never inserted as raw protocol text. The Node adapter validates record type, size, and payload before writing decoded bytes to separate `PassThrough` streams. Pipe consumption continues without a browser, after root exit while descendants remain, and through termination until job emptiness.

No native code changed. Atomic process-to-job assignment, handle allowlisting, kill-on-close, descendant ownership, private stdin control, verified emptiness, structured executable/arguments, and secret-filtered child environments are preserved. Existing and new Windows ownership/output tests passed against the rebuilt x64 supervisor.

### Log manager, decoding, and lifecycle

`daemon/src/logs/manager.ts` is now the authoritative in-memory log source. The process manager creates a context using the runtime execution UUID before spawn, attaches stdout/stderr consumers immediately, and generation-checks every ingestion call. Existing `BoundedOutput` remains only as a small compatibility diagnostic for prior ownership tests.

Each source has an independent streaming `TextDecoder`. Tests cover UTF-8 split inside a multibyte character, CRLF split across chunks, LF, carriage-return progress output, multiline output, final fragments, and long records. The framing unit is a newline/progress-aligned bounded text chunk; incomplete content is emitted before 16 KiB and flushed only when the full owned execution ends. Root exit adds a system boundary but does not complete or flush while descendants remain. Stale execution data is rejected.

Trusted system records describe start, root exit, requested stop, normal exit, crash/start failure, daemon shutdown, process error, or ownership loss. stderr remains a distinct source and never implies failure by itself. Observed ingestion receives monotonically increasing positive sequence numbers scoped to the execution. The implementation explicitly does not claim exact original ordering across independent OS pipes.

### Retention, replay, and backpressure

Configured defaults are:

- 2 MiB and 5,000 retained records per execution.
- Three retained execution contexts per service.
- 32 MiB aggregate daemon retention.
- 16 KiB maximum record text.
- 256 KiB pending per subscriber.
- Eight subscribers per service and 64 globally.

Accounting includes UTF-8 text bytes plus a 192-byte metadata estimate. Oldest records are evicted deterministically; sequence progression, earliest retained sequence, latest sequence, and truncation survive eviction. Aggregate pressure evicts the globally oldest retained record. Service removal disposes all service contexts and subscribers. Daemon shutdown closes every subscriber. History is never persisted.

Cursors are `<daemon-instance-uuid>.<execution-uuid>.<sequence>`; zero means before the first record. The browser's snapshot cursor closes the snapshot-to-live race. Replay is selected and the subscriber registered synchronously, so live events cannot slip between those operations. Invalid cursors fail before streaming. Daemon/execution mismatches emit reset events. Evicted or replay-size-limited history emits an explicit gap and a bounded newest suffix. Record identity deduplication uses execution plus sequence.

Ingestion never awaits a network writer. Each subscriber owns a bounded queue; overflow disconnects only that subscriber. The process and other subscribers continue. Hono writes the queue through an async iterator, heartbeats every 15 seconds, and removes the registration on abort, cancellation, deletion, overflow, or shutdown.

### Transport, API, and gateway

Fetch-based SSE was selected over native EventSource, WebSockets, and polling. It keeps the bearer token behind the same-origin gateway while supporting custom headers upstream, explicit abort, status inspection, bounded retry, and an execution-aware cursor. WebSockets remain deferred until PR-09's bidirectional PTY protocol.

Daemon endpoints:

- `GET /projects/:projectId/services/:serviceId/logs` returns the bounded latest-execution snapshot.
- `GET /projects/:projectId/services/:serviceId/logs/stream` returns validated JSON SSE metadata, record, reset, gap, and heartbeat events.

Both authorize through persisted project/service ownership and preserve exact daemon Host checks, bearer authentication, Origin rejection, no-store, identifier/cursor validation, and sanitized errors. Application text is JSON-serialized inside `data`; SSE-looking output cannot inject events.

Matching fixed App Router routes validate browser Host, same-origin Origin, identifiers, and the sole allowlisted cursor. The gateway constructs the upstream path, adds the daemon token server-side, validates response status/content type, forwards the body incrementally, and propagates downstream cancellation. A timer bounds only upstream header establishment. The ordinary Hono timeout and ordinary JSON gateway deadlines remain unchanged; Hono's documented streaming incompatibility is handled by excluding only `/logs/stream` from that middleware.

### Frontend viewer

Service cards now retain Edit, Remove, Start, Stop, Restart, Inspect Port, and Open Application behavior and add View Logs. The responsive dialog identifies project, service, runtime, connection state, latest execution, and retained count. It provides stdout/stderr/system filters, case-insensitive literal search, timestamps, source labels, wrap, follow/jump-to-latest, visual Pause/Resume, Copy visible, and viewer-local Clear View.

The hook validates snapshot and every stream event with Zod, creates one abortable fetch subscription, batches events every 50 ms, deduplicates by execution/sequence, and bounds browser state to 5,000 records and 2 MiB. Retry uses exponential delays from 500 ms through 10 seconds with eight attempts. Live is shown only after a valid SSE response. Idle streams stay live through heartbeat. Execution replacement clears the old visible generation; daemon replacement states that in-memory history is unavailable.

Pause freezes the displayed record array while daemon capture and the service continue. Resume returns to retained current output. Clear View advances only a local threshold and new records continue. Copy is explicit, plain text, respects current filtering/timestamps, reports success only after the Clipboard API resolves, and warns that application output may be sensitive.

Plain-text control sanitization removes CSI, OSC, DCS, clipboard, device-control, and unsupported C0 input across chunk boundaries. HTML-like output remains readable but inert in React text nodes. No ANSI dependency, HTML insertion, link activation, JavaScript evaluation, terminal emulator, or clipboard escape handling was introduced.

### Files and dependencies

Created shared log contracts, the daemon log manager and routes, fixed log gateway/routes, browser log hook, viewer, browser verifier, and three focused test files. Modified the process manager, service deletion integration, daemon app timeout routing, service cards/project props, documentation, package scripts, and process integration tests. Next.js development regenerated the repository-owned `AGENTS.md` heading according to its installed agent-file generator.

Created files:

- `app/api/projects/[projectId]/services/[serviceId]/logs/route.ts`
- `app/api/projects/[projectId]/services/[serviceId]/logs/stream/route.ts`
- `components/services/service-log-viewer.tsx`
- `daemon/src/logs/manager.ts`
- `daemon/src/routes/logs.ts`
- `docs/prs/PR-08-realtime-service-logs.md`
- `lib/contracts/logs.ts`
- `lib/daemon/log-gateway.ts`
- `lib/services/log-browser-client.ts`
- `scripts/verify-logs-browser.mjs`
- `tests/daemon/log-gateway.test.ts`
- `tests/daemon/log-manager.test.ts`
- `tests/daemon/log-routes.test.ts`

Modified files are `AGENTS.md`, `components/projects/project-details.tsx`, `components/services/services-section.tsx`, `daemon/src/app.ts`, `daemon/src/process/manager.ts`, `daemon/src/routes/services.ts`, `docs/ARCHITECTURE.md`, `docs/DAEMON.md`, `lib/daemon/server.ts`, `package.json`, and `tests/daemon/process-manager.test.ts`.

No npm package, lockfile, Prisma schema, migration, native source, generated binary, or database model changed. The implementation uses installed Hono streaming, Zod, React, Radix/shadcn, Lucide, and platform Web APIs.

### Automated and Windows verification

- Daemon, security, gateway, retention, replay, process, port, and Windows integration tests: **104/104 passed**.
- Persistence/configuration unit tests: **14/14 passed**.
- PostgreSQL integration tests against `devstation_test`: **13/13 passed**.
- Total automated Node tests: **131/131 passed, 0 failed, 0 skipped**.
- New coverage includes split UTF-8/CRLF, control strings, record/byte/aggregate limits, deterministic eviction, stale generation rejection, replay/gaps/resets, subscriber limits/overflow/shutdown, authenticated route streaming beyond the JSON timeout, fixed gateway cancellation, hostile-looking SSE/HTML output, and actual Windows stdout/stderr plus later live output.
- Existing actual Windows tests reconfirmed descendant ownership after root exit, restart generation safety, forced supervisor/daemon cleanup, unrelated-process protection, port inspection/termination safeguards, and argument/environment behavior.

Prisma schema validation and Client generation passed. Application and test migration status both report three current migrations. Application database connectivity verification passed with zero projects/services. Frontend and daemon TypeScript checks, ESLint, daemon production build, native supervisor/port-helper build, Next.js production build, and Git whitespace validation passed.

### Production, development, and rendered-browser verification

The isolated Edge harness uses `devstation_test`, temporary directories, random loopback ports/token, compiled daemon output, a fresh browser profile, and a real Windows managed fixture. Both `next start` and `next dev` passed streaming. Production verification was rerun after final viewer/accessibility changes.

The browser confirmed the no-execution state before startup; actual live stdout and stderr; Unicode; multiline/system output; retained snapshot/replay after closing and reopening; continued capture while paused; Resume; literal search/no-match; source filtering; Jump to Latest; successful clipboard copy; Clear View; wrapping; inert HTML; stripped ANSI; stopped retained output; new execution isolation; Next.js restart continuity; Light, Dark, and System selection; keyboard focus containment/Escape; 320, 768, and 1440 px layouts; zero console errors or uncaught exceptions; and no daemon token in inspected browser traffic. Fixture output was not simulated.

The harness and integration suites clean records, temporary directories, browser profiles, processes, listeners, and subscriptions in `finally`. Repeated runs began with an empty `devstation_test`, confirming cleanup. The shared PostgreSQL service was never stopped.

### Privacy, limitations, and readiness

Known DevStation database and daemon credentials remain filtered from child environments and are not written into log/system events, responses, browser requests, analytics, disk, or external services. Managed applications can print their own secrets or personal data. No heuristic application-output redaction is claimed; users must review copied output before sharing.

Previous execution contexts are bounded internally, but the PR-08 viewer intentionally follows and exposes only the latest execution; historical selection is not implemented. History does not survive daemon restart. ANSI color is stripped rather than rendered. Native EventSource is not used. Actual rendered testing used Microsoft Edge on Windows; another browser engine, a deliberately stalled real TCP browser receiver, and manual screen-reader output narration were not separately exercised. Slow-queue isolation, multi-subscriber behavior, daemon replacement resets, and retention gaps are covered at the manager/protocol level; production rendering covered ordinary reconnect/replay and Next.js replacement.

The original readiness assessment was withdrawn during final source review. The 131-test result above is historical.

## Replay and retention correction

The correction was made on `feat/realtime-service-logs` at `924a3f2a1277319ea922b5be5e9a998040da115b`, matching the local tracking reference for `origin/feat/port-management`. The index was empty at entry. Existing changes were preserved.

Three deterministic tests failed before the correction. Metadata advertising 150 incorrectly replaced the accepted cursor 100. A cursorless subscriber after an empty snapshot received live sequence 3 instead of retained sequence 1. Repeated completed runs across distinct services left empty execution objects after aggregate output eviction.

The browser now accepts validated events into a synchronous replay state and publishes batched presentation updates from that state. Metadata, heartbeats, connection state, malformed frames, duplicates, stale generations, and obsolete connections leave the consumed cursor unchanged. Missing sequences trigger a reconnect from the last accepted point unless the server supplies a validated gap. Pause and Clear View affect presentation only.

A cursorless subscription replays retained records from sequence zero. The browser can additionally carry an instance-scoped empty cursor when a snapshot has no current execution. The manager selects the current generation, captures its replay high-water mark, and registers synchronously. Replay pulls one retained item at a time through that boundary, then drains queued live events. This avoids a second replay buffer and a queue-size-based replay cutoff. If a record is evicted during replay, an explicit gap accounts for the affected range through the replay boundary. An interrupted gap resumes at the last explicitly accounted position. An interrupted reset starts from sequence zero of the replacement. Malformed and ahead-of-stream cursors for the current identity return HTTP 400. A cursor for an evicted context gets an explicit history-unavailable reset or a replacement reset identifying the current execution. Previous generations cannot be selected for replay in this viewer.

| Resource | Production limit |
| --- | ---: |
| Accounted retained record bytes | 32 MiB globally, 2 MiB per execution |
| Retained records | 50,000 globally, 5,000 per execution |
| Output text per record | 16 KiB |
| Active and completed contexts | 128 active, 256 completed, three total per service |
| Retention service entries | At most 384 |
| Decoder state | At most 256 decoders, each with one bounded fragment and constant-size carry |
| Subscriber resources | 64 globally, eight per service, 256 KiB queued per subscriber, 30-second stalled write deadline |
| Historical tombstones | None |

The record byte budget counts UTF-8 text plus 192 bytes per record for accounting. Object limits and queue limits are enforced separately. These figures are not a JavaScript heap ceiling. Indexed aggregate eviction prefers completed records, then active records, and uses insertion order within each class. Completed contexts flush and release decoders and are evicted by completion order when the global context cap is exceeded. Empty completed contexts and empty service map entries are reclaimed. Service removal closes subscribers inside the service lock. Project deletion already requires removal of its services. Daemon shutdown closes streams first and releases capture state after process shutdown.

The runtime has no global service admission cap. At 128 active logging contexts, a new service still launches, retains its normal Job Object ownership, and continues draining both pipes. Its log capture is unavailable for that execution. The compatibility diagnostic tail is populated only for admitted captures and is cleared on ownership loss. An old cursor can always signal historical unavailability after eviction. A fresh viewer may see no history when both the retained context and its runtime evidence have aged out.

### Post-correction verification

- **143 automated tests passed, with zero failures and zero skips.** The total comprises 116 daemon, gateway, browser-client, and Windows tests, 14 persistence unit tests, and 13 PostgreSQL integration tests against `devstation_test`. All 131 historical tests remain covered.
- Browser-client tests cover interrupted metadata and partial replay, duplicate records, incomplete frames, unexpected sequence discontinuities, obsolete connections, paused presentation, and gap/reset interruption. Manager tests verify cursorless startup replay, replay under eviction, invalid and ahead cursors, context and decoder bounds, and explicit unavailable history after whole-context eviction. The gateway test verifies clean EOF for an interrupted upstream connection.
- Actual Windows fixtures emitted output while retaining only eight records per execution, reported an explicit gap, and continued running until a managed Stop. Four services ran under a two-history global test limit with zero completed decoder references. The descendant ownership regression also verified output emitted after the root exited. Existing stdout/stderr, Stop, Restart, and Job Object cleanup tests passed.
- Next.js and daemon production builds, both TypeScript checks, ESLint, native supervisor and port helper builds, Prisma schema validation and Client generation, both migration status checks, and application database connectivity passed. No native source, dependencies, schema, or migrations changed.
- Rendered Edge checks passed through both `next dev` and `next start` against the compiled daemon. A test-only client hook held the stream after an empty snapshot until the real service emitted numbered output, then interrupted reads after metadata and again after record two. Actual requests resumed from zero and two, and the first five numbered lines appeared exactly once. The harness also exercised a 5,100-line burst, visible truncation, stdout and stderr, execution replacement, Pause, Resume, Clear View, refresh, isolated Next.js restart, managed Stop and Restart, and daemon disconnection and replacement. Edge recorded no application console errors or daemon bearer token exposure. The final gateway runs emitted no response-piping errors after deliberate daemon termination.
- Cursorless replay was verified by daemon tests and an actual Windows fixture. The rendered browser used the instance-scoped empty cursor. Structural tests used reduced context caps to exercise exhaustion and eviction without launching 128 simultaneous real services. A deliberately stalled physical TCP receiver and a long-running RSS benchmark were not separately exercised.

Fixture cleanup ran in the test harnesses. A read-only check found zero projects and services in `devstation_test`. A process and directory check found no test supervisor, port helper, or matching log fixture directories. The shared PostgreSQL service remained available throughout verification.

The correction touched `daemon/src/logs/manager.ts`, `daemon/src/process/manager.ts`, `daemon/src/routes/{logs,services}.ts`, `lib/contracts/logs.ts`, `lib/daemon/log-gateway.ts`, and `lib/services/log-browser-client.ts`. It extended `scripts/verify-logs-browser.mjs`, four existing tests, and the three architecture and PR documents. It added `tests/daemon/log-browser-client.test.ts`.

The replay and retention review initially cleared these changes. A subsequent review blocked staging on a separate pre-registration queue defect.

## Stream establishment and cancellation correction

The new deterministic regression failed before correction with one runtime lookup entered, zero of three aborted requests settled, zero registered subscribers, and Stop still waiting. The earlier in-memory probe also observed two cancelled waiters execute after the first lookup was released. The corrected regression settles all three requests and completes Stop while the first lookup is still held. The one underlying lookup stays charged until released.

An authenticated request reserves admission after validation. Runtime ownership lookups run outside the service lock. Before and after the lookup, a synchronous idle check rejects a busy service. Registration validates cancellation again and selects current execution state in the same turn. Since establishment creates no lifecycle waiter, the existing FIFO promise chain for lifecycle operations requires no cancellable queue rewrite. Service removal invalidates admitted work and closes subscribers under the existing mutation lock. Shutdown cancels request-level work and closes established subscribers before HTTP and process teardown.

The Prisma repository APIs in use do not expose query cancellation. Cancellation skips the next query when possible, settles the HTTP wait, and holds the reservation until outstanding work resolves or rejects. Late results are discarded. A permanently hung call reduces available slots and cannot block the lifecycle lock. The existing Prisma disconnect is attempted after HTTP and process cleanup. A separate configured deadline bounds how long the executable waits for the driver before exiting with failure.

| Resource and owner | Limit and cleanup |
| --- | --- |
| Gateway pending upstream work | 64 global and eight per service. Five-second deadline covers headers and JSON. Snapshots are capped at 16 MiB and errors at 16 KiB. Late bodies are cancelled and the slot remains charged until cleanup settles. |
| Daemon history and stream establishment | 32 global and four per service. Five-second deadline in production. Shutdown, deletion, disconnect, and timeout terminate the HTTP wait. The slot is returned on actual settlement and empty service entries are removed. |
| Service lifecycle waiters | Zero added by log requests. Busy services return 503 and a retry can use current state. |
| Daemon established streams | 64 global and eight per service, with 256 KiB queued per subscriber and one write at a time. Heartbeats every 15 seconds. Close releases the queue, heartbeat, abort listener, and any backpressured HTTP response. A stuck write has a 30-second deadline. |
| Replay | Reads one retained record at a time through the registration high-water mark before live output. Eviction is signalled explicitly. |
| Gateway established forwarding | 64 per process, one read in flight and one queued chunk per forwarding stream. A 30-second progress deadline, EOF, or cancellation closes forwarding and releases the reader and slot. Next.js owns downstream TCP sockets. |
| Browser viewer | One attempt at a time. Initial history and stream both use bounded exponential backoff, with eight retries and a 10-second delay ceiling. The last accepted cursor survives stream failures. Pause and Clear View remain presentation-only. Client record limits stay at 2 MiB and 5,000 records. |
| Retained daemon output | The previous 32 MiB and 50,000 record aggregate limits, 128 active and 256 completed execution caps, 16 KiB record limit, and decoder cleanup remain in force. |

There is no process RSS guarantee. Network-server socket buffers and Prisma driver allocations are distinct from the application-level accounting above.

### Establishment correction verification

- The post-correction automated suite passed **156 tests with zero failures and zero skips**. It includes 129 daemon and Windows tests, 14 persistence unit tests, and 13 PostgreSQL integration tests. The 131-test and 143-test results above remain historical checkpoints.
- Controlled lookup tests covered prior abort, busy-service rejection, deadline, cancellation churn, per-service and global limits, late rejection, cancellation at registration, subscriber saturation, deletion and replacement, and shutdown. Shutdown tests also verified that process cleanup precedes the bounded database-disconnect attempt.
- A real authenticated loopback HTTP connection was closed while a daemon lookup was held. The daemon saw request cancellation before its deadline, kept the in-flight slot occupied, and released it after settlement. A separate real loopback HTTP test verified that gateway cancellation closed the upstream socket before headers. Additional gateway tests exercised late body disposal and structured timeout.
- A real managed Windows Job Object fixture emitted about 9 MiB of bounded stdout. The authenticated TCP receiver paused after headers. The daemon observed transport backpressure and destroyed the stalled response, while a second receiver got the fixture's final marker and the service remained running until managed Stop completed. The physical test covers direct daemon TCP. Next.js downstream physical stalling and long-running process RSS were not measured.
- Next.js and daemon production builds, both native helper builds, both TypeScript checks, lint, Prisma generation and schema validation, both migration status checks, and database connectivity passed. No dependency, migration, or native source change was introduced.
- Headless Edge passed through both `next start` and `next dev` with isolated managed Windows services. The browser test held an initial viewer attempt and verified closing the dialog aborted that attempt exactly once. Reopening used the actual gateway. A controlled 504 injected into the browser test checked that retry reused the last accepted cursor. Separate gateway tests verified the real deadline handler and upstream socket cancellation. The browser also verified live output, duplicate-free replay, Pause, Resume, Clear View, Stop, Restart, retention gaps, and daemon replacement, with no unexpected browser console errors or credential exposure.
- Cleanup found zero projects and services in `devstation_test`, zero matching fixture directories, zero native supervisor or port-helper processes, and zero listeners on standard DevStation ports. The shared PostgreSQL service was kept running.

Changed in this correction were the new `lib/log-admission.ts`, the daemon app and entry point, lifecycle shutdown, process lock and manager, log and service routes, Next.js log gateway, browser log hook and Edge verifier, daemon lifecycle/log-route/log-gateway/Windows tests, and these three documentation files.

PR-08 is ready for final source review. The branch remains `feat/realtime-service-logs` at parent `924a3f2a1277319ea922b5be5e9a998040da115b`. The index is empty and the worktree contains 15 modified and 15 untracked files. No changes were staged, committed, or pushed.

## Downstream HTTP socket ownership correction

The subsequent production review demonstrated a new issue outside the 156-test checkpoint. A paused TCP receiver stayed ESTABLISHED even though the daemon reclaimed its subscriber, the healthy viewer received the final marker, and managed Stop worked. The maintained TCP verifier reproduced the failure on the original startup using bounded, roughly 12 MB output from a managed Windows fixture. It failed because the paused receiver was still ESTABLISHED after the progress deadline.

The App Router Web response interface does not expose the downstream Node response or socket. A dedicated front proxy could own the socket but would add a second internal listener, a proxy trust boundary, and development and upgrade forwarding. Moving SSE to the daemon listener would change same-origin access and credential handling. The documented custom Next.js Node server keeps one local web listener and permits actual HTTP response ownership for one fixed route. Its ordinary request handler still serves the Next.js app. It uses no patched framework internals or new dependencies. The entry point is outside the Next.js bundle, uses Node 22's type transformation, and must be included with the runtime sources and build. Next.js standalone output is incompatible with this startup path. Windows executable packaging and future terminal transport remain follow-up work.

Implementation references are the [Next.js 16 custom server guide](https://nextjs.org/docs/app/guides/custom-server) and the [Node.js 22.23.3 HTTP response API](https://nodejs.org/download/release/v22.23.3/docs/api/http.html#class-httpserverresponse). A successful write or response finish indicates handoff to the operating system. Remote consumption is not inferred from it.

| Resource | Allocation and release |
| --- | --- |
| Web SSE responses | The HTTP owner reserves before starting the gateway request. Limits are 64 globally and eight per service. The counts include pending, streaming, draining, and closing responses. Normal finish releases the slot and permits keep-alive reuse. Forced close holds it until socket close. |
| Downstream write and timer | One chunk at a time and at most one cancellable drain wait. A 30-second deadline covers sustained backpressure and final flush. The deadline cancels upstream and destroys the socket. Idle receives have no blocked-write timer. |
| Gateway upstream establishments | The separate 64 global and eight per-service work cap releases after actual settlement. Five-second establishment deadline, bounded JSON, request cancellation, and late-body disposal remain in force. |
| Daemon establishments and Prisma | 32 globally and four per service, with five-second HTTP deadline. Non-cancellable driver work remains charged until settlement. |
| Daemon live subscribers and replay | 64 globally, eight per service, 256 KiB live queue each, one retained replay record pulled at a time, and one write at a time. Cancellation and transport deadlines release subscriber state. |
| Browser replay and retained state | One attempt at a time, eight retries with bounded backoff, 2 MiB and 5,000 records, and accepted-cursor resume. |
| Daemon execution retention | 32 MiB accounted bytes and 50,000 records globally, 128 active and 256 completed contexts, three per service, and no tombstones. Decoder state releases on completion. |

The web owner cancels upstream on disconnect, transport error, forced timeout, and shutdown. It removes its closure listeners and clears its timers at completion. Application-level limits do not establish a process RSS ceiling.

The gateway pulls through one upstream chunk on demand with a zero high-water mark. The HTTP owner reads again after the previous write is accepted or `drain` fires. The downstream transport keeps Node's own writable and socket buffers. The daemon queues live events only after registration and reclaims the queue, heartbeat, and write waiter when the subscriber closes. Replay advances through the retained index without materializing a second copy. Completed execution contexts follow the earlier eviction policy, and retention gaps are signalled from the remaining sequence information. There is no separate eviction metadata store. Browser disconnects and viewer closure abort the current attempt and clear the retry timer. Accepted records and the active execution identity determine the next replay cursor.

The HTTP owner tests track socket reservations, deadlines, one pending drain, and listener release. The gateway tests hold upstream establishment work and exercise cancellation and late settlement. The daemon route tests hold Prisma lookups through disconnect and verify the distinction between HTTP cancellation and releasing a pending slot. The manager tests exercise subscriber admission, replay under eviction, decoder release, and context cleanup. The browser client tests cover discarded events, cancellation, retry, and accepted-cursor progression. The Edge and TCP verifiers run the combined path with actual Windows-owned services.

The same HTTP owner runs under `npm.cmd run dev` and `npm.cmd run start`. Development uses the bundled Webpack compiler through the Next.js custom server option. Run `npm.cmd run build` before production startup. The production build uses Turbopack. Plain `next dev` and `next start` serve no SSE at the App Router fallback. Both supported commands bind to loopback and preserve `DEVSTATION_WEB_PORT`. The fixed path uses the existing Host, Origin, identifier, and cursor checks, with the daemon credential supplied server-side. The other application routes continue through Next.js.

### Downstream correction verification

- **162 automated tests passed, with zero failures and zero skips.** The 135 daemon tests include six new HTTP owner regressions, Windows process and direct daemon TCP coverage, and the earlier replay, retention, establishment, and cancellation tests. The other 27 comprise 14 persistence unit tests and 13 PostgreSQL integration tests against `devstation_test`.
- The HTTP owner tests verify release on normal completion and actual HTTP keep-alive reuse, idle and progressing responses beyond the write deadline, stalled writes and final flushes, cancellation and late body disposal, and shutdown. Six controlled stall cycles hold admission through forced close, reject excess requests, restore capacity on socket close, and remove listeners while a healthy viewer continues to receive output. The test uses reduced limits and the production admission path.
- The TCP regression ran two sequential cycles in each mode, each with two paused receivers and about 12 MB of bounded output. Server-side `netstat` confirmed both connections left ESTABLISHED before the clients initiated closure. Production measured 30,209 ms and 30,306 ms. Development with Webpack measured 30,298 ms and 30,252 ms. In each mode the same healthy viewer received both final markers, heartbeats after the first Stop, and fresh output beyond the second cycle's write deadline. Both cycles verified upstream subscriber reclamation, managed Stop, and replacement connections. The harness also checks Host, Origin, invalid identifiers and cursors, unsupported methods, encoded paths, and response headers. Run it with `npm.cmd run logs:verify:tcp` or `npm.cmd run logs:verify:tcp:dev`.
- Rendered Edge passed through both supported entry points. Both exercised the same route owner, actual managed stdout and stderr, startup and partial replay without duplication, viewer closure and reopening, filter, Pause, Resume, Clear View, explicit gaps and execution resets, Stop and Restart, web restart, and daemon replacement. Earlier Turbopack development attempts intermittently reloaded before the viewer opened, with a recorded HMR hash mismatch. The first Webpack attempt exceeded the browser harness's five-second cold navigation timeout. The final Webpack run passed with a 30-second navigation allowance. The passing runs reported no unexpected browser errors and did not observe the daemon token in browser traffic.
- Next.js and daemon production builds, both native helper builds, both TypeScript checks, ESLint, Prisma Client generation and schema validation, both migration status checks, and database connectivity passed. No dependency, Prisma schema, migration, or native source changed.

The repeated-cycle accounting test uses controlled transport events to verify admission while destruction is pending. The Windows TCP fixture verifies socket closure and subsequent capacity under real pressure. Long-running RSS and Windows executable packaging were outside this verification.

The correction adds `lib/daemon/log-http-server.ts`, `scripts/web-server.mjs`, `scripts/verify-logs-tcp.mjs`, and `tests/daemon/log-http-server.test.ts`. It updates the App Router stream fallback, `lib/daemon/log-gateway.ts`, `package.json`, the Edge harness, and the architecture, daemon, development workflow, and PR documentation. The rest of the PR retains the prior log capture, replay, and lifecycle changes.

Final cleanup found zero projects or services in `devstation_test`, zero fixture directories, zero test web, daemon, browser, or native helper processes, and zero listeners on the standard DevStation ports. Shared PostgreSQL was still running.

PR-08 is ready for final source review. The worktree has 16 modified and 19 untracked files and an empty index. `feat/realtime-service-logs` remains at `924a3f2a1277319ea922b5be5e9a998040da115b`, which is also the verified `origin/feat/port-management` tip. The remote feature branch does not exist. Nothing was staged, committed, or pushed.
