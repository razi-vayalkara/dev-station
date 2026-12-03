# PR-10: Runtime hardening and final integration

## Objective and ancestry

This final roadmap phase hardens the supported local Windows runtime, completes functional settings and diagnostics, verifies recovery and bounded resource ownership, and documents production operation without adding packaging or unrelated features.

- Branch: `feat/runtime-hardening`
- Parent: `feat/powershell-terminals`
- Expected and verified parent commit: `f9e6f93634915572067ac0ada22ed4a349b4ae8c`
- Initial worktree: clean; the parent commit is an ancestor of this branch.

## Timeline reconciliation

The agreed timeline defines PR-10 as security hardening, recovery, Windows integration coverage, performance, and accessibility polish. The detailed brief expands the verification and documentation expected for that gate; it does not override the product specification's local-only trust model or authorize packaging, remote access, persistent terminal history, or unrelated product work.

## Initial implementation inventory

The inherited implementation already provides loopback-only web and daemon listeners, fixed authenticated gateways, Host and Origin checks, CSRF headers for mutations, bounded request bodies and deadlines, sanitized error envelopes, Windows Job Object ownership for managed services and ConPTY terminals, safe port revalidation, bounded log replay and retention, SSE admission and stalled-socket reclamation, one-use terminal tickets, exclusive terminal controllers, bounded WebSocket/input/output queues, and graceful daemon cleanup. The 175-test PR-09 baseline covers the principal ownership and transport regressions.

The `/settings` route contains only an appearance note. Theme persistence exists in the navigation, while terminal and log presentation defaults are component-local. Daemon status reports connectivity, readiness, version, platform, and uptime but not instance identity, runtime versions, architecture, or authoritative active service/terminal counts. No PR-10 operational handoff exists yet.

## Finding classification

### Critical blockers

None confirmed during initial source inspection.

### Material correctness or security defects

No confirmed bypass has been found in the inherited HTTP, SSE, WebSocket, filesystem, process-ownership, port-termination, or terminal clipboard boundaries. These areas remain regression targets; a newly confirmed defect will be fixed rather than documented away.

### Reliability improvements

- Replace the settings placeholder with validated browser-local presentation preferences and read-only environment-managed connection information.
- Expose bounded, sanitized, authoritative runtime diagnostics, including daemon instance identity and resource counts.
- Preserve a stable readiness probe after its HTTP deadline until the underlying Prisma operation settles.
- Complete production, recovery, resource-accounting, and troubleshooting documentation.

### Documented supported limitations

- Loopback binding is not Windows-user isolation; a malicious process running as the same user remains outside the protection claim.
- Interactive PowerShell is not a sandbox and can navigate beyond its validated starting directory.
- Prisma/driver operations cannot be assumed cancelled when an HTTP readiness deadline expires.
- Terminal and log replay are bounded; finite stress tests do not prove indefinite stability or a process-wide RSS ceiling.
- Runtime configuration is environment-managed and requires restart; settings must not present unsupported live editing.

### Future features

Executable packaging, an installer, automatic startup/update, tray integration, remote access, accounts, collaboration, cloud sync, persistent terminal/log history, WSL/SSH/container orchestration, and public distribution remain out of scope.

## Implementation scope

### Settings

The settings route will distinguish editable browser presentation preferences from read-only runtime facts and environment-managed connection settings. Supported preferences are theme (existing infrastructure), terminal font size, cursor style/blink, bounded client scrollback, log timestamps, and log wrapping. Values will be schema-validated, safely defaulted after missing/corrupt/unavailable storage, and applied without runtime restart. They cannot increase daemon-side retention or input limits.

### Runtime reliability and diagnostics

Diagnostics will reuse the existing authenticated fixed gateway and TanStack Query lifecycle. The daemon will expose only safe metadata and counts derived from the live process and terminal managers. Polling will stay at the existing status cadence, retry will remain explicit, and no diagnostic will launch unbounded work.

### Security review

Review scope includes web and daemon Host/Origin/authentication enforcement, mutation CSRF, fixed-route ownership, request limits, SSE and WebSocket admission/release behavior, terminal clipboard/title/link handling, filesystem canonicalization, command argument structure, process identity validation, port revalidation, secret redaction, and failure/error contracts.

### Resource management

The final inventory will record owners, caps, cancellation, deadlines, cleanup events, and reservation-release conditions for HTTP requests, readiness probes, Prisma, managed processes, native supervisors, retained logs, SSE establishments/responses, terminal sessions, WebSockets, terminal input/output, timers, and browser viewers.

### Database reliability

The implementation will preserve one process-scoped Prisma client, bounded shared readiness probing, liveness/readiness separation, connection-pool limits, and no startup migration side effects. Shared PostgreSQL configuration will be inspected read-only and will not be modified or restarted.

### Deployment

The supported deployment remains separate Node web and daemon processes plus PostgreSQL and built native Windows helpers. Documentation will cover generation, migrations, builds, startup, shutdown, required files, security boundaries, and troubleshooting. Executable packaging is excluded.

## Verification strategy

Verification is proportional and evidence-based: focused tests for new contracts/preferences, the complete inherited automated suites, Prisma validation/generation and migration status, database connectivity, frontend and daemon TypeScript, ESLint, production builds including native helpers, dependency audit, whitespace checks, bounded runtime/browser workflows where the local environment permits them, and explicit reporting of anything skipped or blocked. Test-owned processes, sockets, records, and fixtures must be cleaned up without disturbing shared PostgreSQL or unrelated development servers.

## Acceptance criteria

- Settings contain no fake controls and supported preferences persist and apply safely.
- Diagnostics are sanitized, authoritative, bounded, and recover after daemon replacement.
- Existing process, port, SSE, terminal, clipboard, and local gateway security guarantees remain intact.
- Startup/shutdown and readiness behavior remain bounded and accurately documented.
- Full automated regression and supported production builds pass on final source.
- Operational documentation matches actual behavior and residual risk.

## Out of scope

No packaging, installer, release, system service, automatic update/startup, remote capability, user/account model, unrelated dashboard, persistent runtime output, major architectural rewrite, forced dependency override, or unrelated visual redesign is included.

## Final implementation and verification record

### Implemented settings and diagnostics

The settings route now provides the existing Light/Dark/System theme control; validated terminal font size (11–20 px), cursor shape/blink and client scrollback (500–5,000 lines); and persisted log timestamp/wrap defaults. Corrupt, missing, or unavailable local storage falls back safely. Controls apply without daemon restart and cannot raise daemon retention or input budgets.

Read-only panels show connection/readiness, configured loopback host/port, last check, environment ownership, database readiness, active managed-service and terminal counts, instance identity, uptimes, application/Node/platform/architecture information, and the local trust boundary. Retry uses the shared TanStack status query. The token, database URL, environment, process handles, logs, and terminal output never enter the response.

The daemon adds one fixed authenticated `/system/diagnostics` route. Counts come directly from `ProcessManager` and capacity-reserving `TerminalManager` state. A per-process UUID distinguishes daemon replacement. Diagnostics perform no database query or OS enumeration.

### Confirmed hardening changes

- The daemon status gateway now rejects a missing as well as malformed Host header.
- Project, service, and port mutation gateways incrementally parse and validate at most 16 KiB of JSON, including chunked bodies; the daemon retains its independent 16 KiB limit.
- The initial web listener configured a 100-header cap and five-second header, ten-second request and five-second keep-alive thresholds. The later [HTTP reception correction](#http-reception-deadline-correction) addresses enforcement of the header and request thresholds.
- Development browser verification can use only a validated `.next/verification-<port>` directory, allowing isolation from an unrelated server without arbitrary output paths.

No source change was required for daemon liveness/readiness separation, shared outstanding Prisma probe accounting, process ownership, port identity revalidation, filesystem canonicalization, SSE replay/admission/backpressure, terminal tickets/controllers/backpressure, or terminal clipboard/title/link security. Final-source regression retained those implementations.

### Local threat model and security reviews

The trusted boundary is the web gateway plus authenticated daemon running for one local Windows user. Loopback Host/Origin validation protects against ordinary external websites, DNS rebinding, cross-origin mutation, and cross-site WebSocket attachment. Fixed routes prevent arbitrary proxy targets. CSRF headers protect browser mutations; bearer authentication stays server-side. Ticket nonces are signed, scoped, expiring, and one-use. Malformed identifiers/payloads fail contract validation and sanitized errors do not contain upstream/native details.

Loopback does not isolate different processes running as the same Windows user. PowerShell is intentionally privileged and is not a filesystem or command sandbox. A same-user malicious process that can read process memory/configuration or directly automate the browser is outside the protection claim. Public/remote access is unsupported.

HTTP review confirmed loopback-only startup validation, fixed gateway routing, Host/Origin/CSRF enforcement, method allowlists, no-store responses, secure daemon headers, parsing limits/deadlines, Zod contracts, encoded identifier validation, and sanitized failures. SSE retained 64 global/eight-per-service downstream responses, 32 global/four-per-service pending establishments, five-second establishment and 30-second blocked-write/final-flush deadlines, accepted-record cursor semantics, bounded replay, and reservation release only on physical closure. WebSockets retained fixed upgrades, exact Host/Origin, server bearer authentication, signed tickets, exclusive attachments, 96 KiB frames, 256 KiB gateway queues, heartbeat cleanup, and 16 pending/live leases.

Terminal output remains xterm data rather than HTML. OSC 52 is consumed without clipboard access, title output does not replace application identity, link activation is disabled, explicit clipboard actions require browser permission, multiline paste confirms, paste is capped at 65,536 UTF-8 bytes, and Ctrl+C retains native interruption behavior.

Filesystem review confirmed drive-absolute canonical paths, rejection of UNC/device/drive-relative forms, real-path containment against junction escape, and project-relative service validation. Managed execution retains structured executable/argument handling, PATH/PATHEXT resolution without a general shell, secret filtering, Job Object ownership, generation identity, and no numeric-PID-only termination. Port termination retains fresh listener/process identity checks, one-use confirmations, protected target rules, managed-generation delegation, and fail-closed partial inventory behavior.

### Dependency audit

`npm.cmd audit --json` on 2026-11-30 reported three high findings and no critical/moderate/low findings across 856 packages. They are one advisory propagated through three package entries: GHSA-7589-6fvf-x4pw, an Effect `Schema.TemplateLiteral` regular-expression denial of service affecting `effect <= 3.22.0`. The installed chain is `prisma@7.10.1 -> @prisma/config@7.10.1 -> effect@3.20.0`; Prisma CLI/config is used for generation, validation, migrations and build/development operations, not request-time application queries, but build/development exposure is still real.

Prisma 7.10.1 is the newest stable Prisma 7 version available from the registry. npm proposes Prisma 6.12.0, which is an incompatible major downgrade and inconsistent with the current Prisma 7 configuration/adapter. Prisma 8 was only a release candidate. No supported compatible fix existed, so no forced override, downgrade, or major prerelease migration was applied. Residual mitigation is to restrict who can modify schema/config inputs, run Prisma tooling only in the trusted local/build environment, and upgrade when Prisma publishes a compatible fixed stable release.

### PostgreSQL and database recovery

The read-only server inspection found PostgreSQL 18.3 at port 5432, `listen_addresses = '*'`, `ssl = off`, `max_connections = 100`, and an HBA file containing only loopback IPv4/IPv6 SCRAM-SHA-256 host rules. Current HBA limits remote authentication, but the wildcard bind should be changed to loopback and Windows Firewall confirmed under separate administrator approval. The shared service was not changed or restarted.

The application connection currently uses the `postgres` superuser. Dedicated least-privilege application and test roles are recommended. `devstation` and `devstation_test` remained isolated and migration-current. The process-scoped Prisma client, pool behavior, no-startup-migration policy, bounded shutdown, and one shared readiness probe were preserved. A readiness HTTP timeout is not described as driver cancellation; new probes remain suppressed until the original operation settles.

### Startup, shutdown, and recovery

Daemon configuration still rejects non-loopback hosts, invalid/mismatched URLs/ports, missing or weak tokens, and credential-bearing URLs. Port conflicts fail without killing the owner. The daemon starts no user projects and performs no migration. Web development and production both use the custom server, fixed SSE owner, terminal upgrade router, and loopback bind; development retains Webpack HMR.

Shutdown rejects new process/terminal work, closes pending/established SSE and WebSocket transports, waits for managed process and terminal ownership cleanup, closes the HTTP listener, and bounds Prisma disconnect. Native Job Object kill-on-close behavior was reverified for forced helper/control failure. Daemon replacement correctly loses ephemeral process/log/terminal registry state; the UI reports replacement/disconnection rather than inventing continuity. Web replacement retains daemon-owned state and allows supported reattachment.

### Resource-accounting inventory

| Resource | Owner and allocation | Bound/deadline | Cleanup and release condition |
| --- | --- | --- | --- |
| Web HTTP parsing | Node custom listener / fixed gateways | 100 headers, 5 s header threshold, 10 s request threshold, 500 ms sweep, 16 KiB JSON | server closes expired receptions and cancels the body stream on overflow |
| Daemon JSON | Hono middleware | 16 KiB; 5 s ordinary request | response/abort |
| Prisma readiness | one closure/process | one underlying probe; 1.5 s reported timeout | slot only after actual driver settlement |
| Prisma client | persistence module | one process-scoped client/pool | bounded disconnect during daemon shutdown |
| Managed execution | ProcessManager/native Job supervisor | active registry; 128 active log contexts; completed registry pruned to 256 | verified Job empty; unknown retains ownership state |
| Per-execution logs | LogManager | 2 MiB/5,000 records; three executions/service; 16 KiB record | eviction, service removal, shutdown |
| Aggregate logs | LogManager | 32 MiB/50,000 records; 256 completed contexts | oldest completed eviction |
| SSE lookup admission | LogAdmission | 32 global/four service; 5 s response deadline | actual non-cancellable lookup settlement |
| SSE subscribers/responses | daemon/web transport | 64 global/eight service; 256 KiB subscriber; 30 s blocked flush | actual downstream socket closure |
| Terminal sessions | TerminalManager/native ConPTY | 16 global/four project; four pending; 2 MiB/4,096 frames; 30 min detached | verified native exit; unknown retains capacity |
| Terminal input | daemon/native helper | 65,536-byte message; 64 frames/128 KiB native pending | native write receipt or job termination |
| Terminal gateway | custom web listener | 16 pending/live leases; 96 KiB frame; 256 KiB/direction | both upstream and downstream socket closure |
| Terminal browser | xterm viewer | 500–5,000 lines; one unacknowledged output; 128 KiB send threshold | unmount/disconnect disposes socket, xterm, timers, observers/listeners |
| Browser status query | shared TanStack client | one query key; 15 s connected polling, bounded retry | request cancellation/unmount/client lifecycle |

These are application/protocol budgets, not a hard process RSS ceiling. OS sockets, pipes, ConPTY, native allocations, PostgreSQL, dependency caches, and allocator retention remain separate.

### Controlled pressure and recovery observations

The final production Edge workflow ran a bounded 18,646 ms combined workload with continuous stdout/stderr, a live SSE log viewer, an actual PowerShell session and WebSocket attachment, API traffic, connection interruption/replay, service restart, web restart, daemon restart, and cleanup. During the simultaneous phase diagnostics confirmed at least one active managed service and terminal. Terminal output and service sequence both progressed. The observed web/daemon process set moved from approximately 161.2/94.2 MiB working set at baseline to 181.8/95.6 MiB while warm/combined, and replacement processes were approximately 186.8/101.9 MiB after recovery. The test assesses structural cleanup and responsiveness, not return to identical RSS or indefinite stability.

The physical TCP SSE fixture then held two non-reading responses in each of two cycles. They were destroyed after 30,270 ms and 30,289 ms; daemon slots recovered, a healthy viewer and replacement progressed, and managed Stop remained responsive. Daemon tests separately held terminal native input for two seconds, enforced the 128 KiB helper budget, kept another shell responsive, and reclaimed the blocked session. The combined and individual pressure evidence does not claim unlimited load capacity.

### Error handling, accessibility, and workflows

Existing typed gateway errors remain actionable for daemon/database disconnection, invalid projects/directories/services, port conflicts/protected targets, replay gaps, terminal limits/conflicts/input congestion/exit, and clipboard denial. New settings report unavailable persistence without claiming a save. No raw stack, credential, environment, native handle, or sensitive output is placed in diagnostics.

Rendered settings use labeled native selects/checkboxes, visible focus behavior, semantic status text, keyboard-operable retry, responsive one/two-column layouts, and wrapping runtime values. The production Edge workflow verified 320, 768 and 1440 px widths with no document overflow, theme persistence, dialog focus containment, and no browser console errors. No unrelated redesign was introduced.

Isolated final-source workflows registered a temporary project and service, persisted/reloaded configuration, started/stopped/restarted it, received stdout/stderr, searched/filtered/paused/copied/cleared/wrapped logs, observed replay and retention gaps, replaced web/daemon runtimes, created/reattached/terminated PowerShell sessions, exercised Unicode/Ctrl+C/resize/clipboard/multiline confirmation/alternate screen, and cleaned owned records/processes. Inherited final-source automated Windows fixtures covered port inventory, confirmation, protected targets, external fixture termination, listener release, Job ownership, and forced supervisor/helper failure. No user project, unrelated listener, shared PostgreSQL service, or existing development server was terminated.

### Production deployment and source inventory

Supported deployment is Windows x64, Node >=20.9 (tested 22.23.3), PostgreSQL, server-only `.env`, generated Prisma client, applied migrations, `.next` plus public/package runtime files, compiled daemon output, and `DevStation.JobSupervisor.exe`, `DevStation.PortManager.exe`, and `DevStation.TerminalSupervisor.exe` at their expected relative path. Use `npm.cmd run build`, `npm.cmd run daemon:build`, `npm.cmd run daemon:start`, and `npm.cmd run start`; standard Next output without the custom entry point and helpers is insufficient. Packaging, installer, service registration, auto-start/update, and public release remain future work.

No dependency version, lockfile, Prisma schema/migration, or native C# source changed. Source changes cover settings/preferences, diagnostic contracts/routes/gateway, manager count accessors, bounded gateway JSON parsing, web listener limits, isolated browser verification, tests, and operational documentation.

### Final verification totals

- Automated tests: **181 passed, zero failed, zero skipped** — 152 daemon/Windows tests, 16 persistence unit tests, and 13 PostgreSQL integration tests. The prior 175 baseline is preserved plus six new tests.
- Focused new/security contracts: 26 passed before the full suite.
- Frontend TypeScript, daemon TypeScript, ESLint: passed.
- Prisma schema validation and client generation: passed with Prisma 7.10.1.
- Application and test migration status: both current at three migrations.
- Database connectivity/schema verification: passed with zero remaining fixture projects/services.
- Next.js production build and daemon production build: passed; all native helpers compiled.
- Production Edge: passed settings persistence/diagnostics, themes, logs, combined SSE/terminal transport, responsive widths, web/daemon replacement, and secret non-exposure.
- Development Edge: passed the same settings/log workflow with Webpack HMR using an isolated build directory while the unrelated PID 10452 server remained running.
- Production terminal Edge: passed command/refresh/detach/termination; the visible final fixture passed OS clipboard copy/paste/Unicode/multiline denial and acceptance, permission failure, OSC 52 protection, alternate screen, refresh, and web restart.
- Production project Edge: passed directory browsing, registration/edit/removal, duplicate and missing-path rejection, persistence refresh, missing-directory recovery, source preservation, daemon recovery, and token non-exposure on isolated dynamic ports.
- Physical production TCP SSE: passed two stalled-socket cycles at 30,270/30,289 ms.
- `git diff --check`: passed on the final tracked diff; new files also contain no trailing whitespace.

### Cleanup, limitations, and readiness

Fixtures removed their test project/service rows, temporary project/profile/build directories, listeners, Edge processes, managed services, PowerShell sessions, supervisors, and terminal helpers. The shared PostgreSQL service and unrelated development server PID 10452 remained running. No clipboard transcript or generated native binary is tracked; the visible fixture restored the text clipboard during cleanup.

Residual risks are the unresolved Prisma/Effect advisory, wildcard PostgreSQL bind, superuser database credential, lack of OS-user isolation, PowerShell's intentional privilege, bounded rather than persistent replay, finite rather than indefinite pressure evidence, and absence of packaging/service supervision. PostgreSQL host/role remediation requires separate approval. None permits public remote exposure.

Final Git state is `feat/runtime-hardening` at unchanged HEAD `f9e6f93634915572067ac0ada22ed4a349b4ae8c`, whose merge-base with `origin/feat/powershell-terminals` is the same expected commit. The index is empty. The worktree contains 26 modified tracked files and six new files; all are source, tests, verification scripts, or documentation listed by `git status`, with no generated executable, database artifact, browser profile, fixture, or transcript.

The implementation is ready for final source review. It is not a public release and has not been staged, committed, pushed, merged, or released.

## File picker and form-control follow-up

The follow-up started on `feat/runtime-hardening` at `f9e6f93634915572067ac0ada22ed4a349b4ae8c`, matching the fetched `origin/feat/powershell-terminals` parent. The index was empty. The 26 modified and six untracked files from the original PR-10 work were preserved. Its 181-test result above is the historical baseline.

Project registration and project editing already shared `ProjectForm`. The project and service forms both used the daemon-backed `DirectorySelector`, and the executable input accepted manual names and paths. There was no executable Browse workflow in the source or product specification, so the fixed operation covers folders. No package, lockfile, schema, migration, credential or shared PostgreSQL configuration changed. The previous Prisma/Effect advisories, wildcard PostgreSQL binding with loopback SCRAM access, and superuser connection finding still apply.

### Implementation and Windows operation

- Settings uses the existing `devstation.preferences.v1` store. `filePickerMode` accepts `custom` or `native`. Missing or invalid picker values restore Explorer while preserving valid terminal and log preferences. Browse becomes available once the browser has read its preference.
- `FolderBrowse` owns explicit Browse, cancellation, focus restoration, and the Explorer fallback for all three folder workflows. Explorer continues to use the existing directory browser. Existing form values survive cancellation, invalid selection, and failure. The fallback leaves the saved preference intact. The controls preserve manual entry and existing save-time safeguards.
- The Windows helper uses the .NET Framework Windows Forms folder dialog on an STA thread. It disables the New Folder button and runs under the daemon user's desktop permissions. The dialog belongs to the helper and may appear behind Edge. The UI shows a waiting message and a cancel action. Deploy the fourth x64 helper, `DevStation.FolderPicker.exe`, under `dist/daemon/windows`.
- The fixed same-origin operation requires the configured Host, exact Origin and CSRF header. The daemon requires its loopback Host and bearer token. The request permits only a directory hint and optional registered project ID. The daemon validates both paths using canonical filesystem inspection. Service selection resolves the registered root server-side and enforces containment. Save and launch retain their own validation and existing project and service safeguards.
- One operation is admitted globally for up to 120 seconds with no wait queue. It reserves capacity before project lookup and releases it after actual helper close and any path validation settle. Browser cancellation, disconnect and daemon shutdown abort the operation. The helper watches its daemon-owned control pipe for EOF. Request timeout or cancellation never proves the underlying filesystem work has settled.
- The audit covered Projects, registration, project detail, Terminal, Ports, Settings and their forms and dialogs. Generated Radix Nova Select handles settings, service category, port strategy and log source. Switch handles boolean preferences. Textarea handles project descriptions and RadioGroup handles port-owner selection. Explorer lists existing folder navigation actions as shadcn Buttons and consumes Enter in its path input. xterm keeps its own input surface.

### Follow-up file inventory

- Settings and browser preferences: `components/settings/settings-panel.tsx`, `lib/preferences.ts`, `components/terminals/terminal-surface.tsx`.
- Shared folder UI and integrations: `components/projects/folder-browse.tsx`, `components/projects/directory-selector.tsx`, `components/projects/project-form.tsx`, `components/services/service-form.tsx`, `components/services/service-log-viewer.tsx`, `components/ports/kill-port-dialog.tsx`.
- Generated shadcn primitives: `components/ui/select.tsx`, `components/ui/switch.tsx`, `components/ui/radio-group.tsx`, `components/ui/textarea.tsx`.
- Protocol, gateway and runtime: `lib/contracts/folder-picker.ts`, `lib/projects/browser-client.ts`, `lib/daemon/client.ts`, `lib/daemon/project-gateway.ts`, `app/api/filesystem/select-folder/route.ts`, `daemon/src/app.ts`, `daemon/src/index.ts`, `daemon/src/services/folder-picker.ts`, `daemon/windows/FolderPicker.cs`, `scripts/build-windows-supervisor.mjs`.
- Tests and verifiers: `tests/persistence/preferences.test.ts`, `tests/daemon/folder-picker.test.ts`, `scripts/verify-logs-browser.mjs`, `scripts/verify-project-ui.mjs`.
- Documentation: `README.md`, `docs/ARCHITECTURE.md`, `docs/DAEMON.md`, `docs/DESIGN_SYSTEM.md`, and this record.

### Post-enhancement verification

- **189 passed, zero failed, zero skipped** in the final automated run. This includes 159 daemon and Windows tests, 17 persistence unit tests and 13 PostgreSQL integration tests. The inherited paused-TCP SSE test timed out in earlier concurrent runs, passed on its own, and passed in the final serial daemon run. The test and transport limits were preserved.
- Frontend and daemon TypeScript, ESLint, Prisma validation and generation, application and test migration status, database connectivity, the Next.js production build, and the daemon production build passed. The native build compiled all four helpers.
- Production and isolated Webpack development ran the Edge workflow, including preference refresh, terminal font and log wrapping persistence, Settings widths of 320, 768 and 1440 pixels, keyboard use, Explorer selection in registration, editing and service configuration, daemon diagnostics, and the existing log, theme and runtime-recovery checks. Both modes started the native helper, rejected a concurrent request as busy, cancelled via the browser, recovered capacity, and preserved the form path.
- Visible Windows acceptance passed with `node scripts/verify-logs-browser.mjs --native-desktop` against the production runtime. The verifier targeted the actual Windows dialog owned by the isolated daemon's helper. OK returned the canonical fixture path to the registration form. Windows Cancel preserved that value. The service dialog accepted a contained fixture directory and rejected a sibling directory selected in the Windows tree, preserving the previously accepted path. The run switched back to Explorer and exercised the shared form control again.

The native dialog requires an active interactive Windows desktop and can open behind Edge. Executables continue to use the existing manual field. The helper closes on cancellation or daemon shutdown, with one active operation and a two-minute limit. The prior dependency and PostgreSQL findings remain documented above.

Final cleanup found zero fixture projects and services in `devstation_test`, zero remaining DevStation helper processes, and zero matching temporary fixture or isolated Next.js directories. The independent development server and shared PostgreSQL service remained running. Generated Next.js verification entries were removed from the tracked TypeScript configuration. The branch still points to the expected parent, with 34 modified tracked files, 16 new files and an empty index. PR-10 is ready for final source review.

## HTTP reception deadline correction

The finalization review found that Node.js 22.23.3 used its default 30,000 ms connection sweep even though the custom listener configured header and request thresholds at 5,000 and 10,000 ms. An isolated single-connection loopback check measured server closure at 30,002 ms. An experimental 500 ms sweep closed the equivalent connection at 5,055 ms. The defect kept incomplete connections allocated before HTTP Host and Origin validation for longer than the configured threshold.

Both startup modes now construct their listener through `scripts/web-http-listener.mjs`, passing `headersTimeout: 5_000`, `requestTimeout: 10_000`, `connectionsCheckingInterval: 500` and the existing `keepAliveTimeout: 5_000` to Node at construction. The existing 100-header cap is retained. Node checks elapsed reception time on each sweep. Normal scheduling can add up to one sweep, and event-loop delays can add more. The keep-alive setting applies to an idle socket after a completed response. Node's general socket inactivity timeout remains disabled.

Reception covers headers and the complete incoming request. The configured thresholds leave established SSE responses, upgraded WebSockets and responses from a valid folder-picker request under their existing lifecycles. The SSE blocked-write and final-flush deadlines still use 30 seconds. The native picker still has one slot and a 120-second operation limit. See [Node.js 22.23.3 HTTP server options](https://nodejs.org/download/release/v22.23.3/docs/api/http.html#httpcreateserveroptions-requestlistener).

Real TCP probes measure with a monotonic clock and require HTTP 408 plus server-initiated socket closure. The focused automated tests use the production listener factory with controlled handlers. They checked that incomplete headers never reached a request handler and that a body-consuming handler was dispatched without receiving a complete body. The production and development Edge fixture checks exercise the actual filesystem validation POST, including accepted complete bodies before and after the timeout, an oversized body rejected at the existing gateway limit, and sequential successful status requests on a reused keep-alive socket.

| Run | Idle connection | Incomplete headers | Slowly sent headers | Incomplete body |
| --- | ---: | ---: | ---: | ---: |
| Focused listener test | 5,070 ms | 5,069 ms | 5,067 ms | 10,129 ms |
| Actual production web | 5,138 ms | 5,139 ms | 5,138 ms | 10,208 ms |
| Actual development web | 5,360 ms | 5,361 ms | 5,360 ms | 10,440 ms |

The production idle SSE viewer received a heartbeat after 15,180 ms. The two physical pressure cycles reclaimed both stalled responses after 30,239 and 30,293 ms. The healthy viewer remained connected, fresh viewers were admitted, daemon subscriber slots recovered, and managed Stop remained available. The combined Edge workflow also verified accepted-record replay and continuing service output. Its established terminal returned new PowerShell output on the same attachment after 16,181 ms. The visible Windows picker returned a canonical path after 13,390 ms, preserved the selected path on cancellation, and accepted and rejected the contained and outside service directory fixtures as expected.

The isolated development Edge run confirmed the Webpack HMR upgrade, rendered settings and project workflows, service output and replay, and recovery after web and daemon replacement. The same terminal attachment returned new PowerShell output after 16,081 ms. The visible Windows picker returned the canonical path after 12,989 ms. Native cancellation, admission recovery and service directory containment passed in both modes.

The separate production terminal fixture passed stalled WebSocket reclamation, continued output in an independent shell, invalid upgrade and ticket-reuse rejection, reattachment across a web restart, and verified native termination. Its first run timed out waiting for the independent shell after navigation. The rerun waited for the client-loaded terminal list before clicking New Terminal and preserved the transport assertions.

The inherited SSE timing finding remains recorded. In the earlier concurrent runs, the stalled connection had already closed when the healthy viewer's final marker timed out. After the correction the focused two-worker transport run passed all five selected tests, including the inherited fixture. This result does not establish general concurrent-suite stability.

The post-correction automated total was **191 passed, zero failed, zero skipped**. This includes 161 daemon tests run serially, 17 persistence unit tests and 13 PostgreSQL integration tests. The two added listener tests supplement the historical 189-test result. Frontend and daemon TypeScript, ESLint, Next.js production build, daemon build with all four Windows helpers, Prisma validation and generation, both migration status checks and database connectivity passed.

Correction inventory:

- Runtime listener: `scripts/web-server.mjs` and `scripts/web-http-listener.mjs`.
- Verification: `scripts/verify-http-reception.mjs`, `scripts/verify-logs-browser.mjs`, `scripts/verify-logs-tcp.mjs` and `tests/daemon/web-http-reception.test.ts`.
- Documentation: `README.md`, `docs/ARCHITECTURE.md`, `docs/DAEMON.md` and this report.

Dependency manifests, lockfile, Prisma schema, migrations, shared PostgreSQL configuration and native helper source are unchanged by the correction. The three existing Prisma/Effect findings, wildcard PostgreSQL listener, inspected loopback-only SCRAM host rules and superuser runtime role remain documented. External PostgreSQL reachability remains unverified.

Final cleanup found zero project and service fixtures in `devstation_test`, zero remaining DevStation helper processes, and zero matching temporary fixture or isolated Next.js directories. The independent development server remained running. Normal route declarations were regenerated after removing the test-generated TypeScript includes.

The repository remains on `feat/runtime-hardening`. HEAD and the merge base with the tracked parent remain `f9e6f93634915572067ac0ada22ed4a349b4ae8c`. The worktree has 35 modified tracked files and 19 new files. Whitespace checks passed and the index is empty. PR-10 is ready for final Git finalization.
