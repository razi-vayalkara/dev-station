# Local Station Architecture

## Smart service configuration

A fixed project-scoped directory discovery operation shares the saved-service scanner, canonical directory checks, worker isolation, deadlines and admission limits. The response includes directory identity, bounded structured command descriptors, read-only executable resolution status and category-specific recommendations. The browser keeps explicit edits and saved commands independent of scan results.

The service API saves pre-commands and main configuration in one transaction. Lifecycle admission captures the saved configuration, validated canonical directory and selected environment snapshot under the per-service lock. A preparation worker advances the admitted execution outside that lock. Each launch checks cancellation and its deadline immediately before publishing a child for the same logical execution.

## Service stack discovery (PR-21)

The daemon resolves service ownership and canonical paths before reading allowlisted manifests through a bounded reader. An ecosystem detector registry emits provenance and command descriptors into a validated, service-scoped response. The loopback gateway forwards a fixed authenticated request. TanStack Query keys include both record revisions. Scans are on demand and share only in-flight work. See [PR-21 discovery architecture](prs/PR-21-service-stack-discovery.md).

The stored canonical project root defines the boundary for discovery and project-scoped working directories. A live filesystem resolution must match that saved path under Windows path comparison. This guard applies before discovery, configured service directory inspection, project-scoped folder selection and project-scoped PowerShell startup.

The discovery coordinator uses a monotonic deadline. Python requirements use linear token scanning with cooperative yields. Because the installed TOML parser can block on some bounded inputs, the coordinator isolates TOML parsing from the daemon event loop and holds the scan slot through worker termination.

## Service environment profiles (PR-20)

`ServiceEnvironmentVariable` rows store Development and Testing variables encrypted with a dedicated AES-256-GCM key. The authenticated fixed gateway and daemon expose profile listing, transactional revision-checked saves, explicit reveal, and lock/unlock operations. On launch, the daemon reads one committed profile snapshot, overlays it on a filtered inherited environment, and passes the result through the existing Windows Job Supervisor. Runtime snapshots record the actual launch profile. Changing the browser's project-scoped selection does not restart an execution; Restart reuses the recorded profile. Legacy expected-port columns remain internally for conflict preflight until a separate reviewed removal can preserve that intent. System port inspection is independent of service environment variables.

## Home workspace

The root route redirects to `/projects`, which renders Home. `/projects/new` renders Home behind the shared create dialog; direct-link dismissal returns to `/projects`. The fixed primary rail uses Home for the Projects module and stays active on individual project routes. The contextual sidebar owns full collection navigation, while Home resolves recent links from the same `projectKeys.all` cache. Home does not maintain a second registry.

The browser-local validated `recentProjects` preference stores only a project UUID and last-opened timestamp. A successful detail-route query records an opening once per visit. Home resolves up to five entries against the authoritative collection and prunes missing registrations only after a successful collection query. Temporary query failures preserve stored history. No daemon or database schema participates in recent-history tracking. Home lives in the existing main scroll area; the integrated terminal and contextual Service Logs remain shell-owned siblings and retain session ownership across route changes.

Interactive PowerShell sessions are daemon-owned and ephemeral. The custom Next.js listener routes the fixed terminal WebSocket to the authenticated local daemon and owns the fixed service-log SSE route. The terminal helper uses Windows ConPTY and a kill-on-close Job Object. See [interactive PowerShell terminals](prs/PR-09-powershell-terminals.md).

Both startup modes use the same Node listener configuration. A 500 ms sweep enforces incomplete HTTP reception thresholds of five seconds for headers and ten seconds for the complete request. Once receipt completes, SSE write progress, terminal WebSocket heartbeats and native picker admission each follow their existing transport deadlines.

PR-10 adds a fixed authenticated `/system/diagnostics` daemon contract and extends the existing status gateway with sanitized web/daemon runtime facts. Diagnostics expose instance identity, versions, architecture, uptime, and authoritative active managed-service/terminal counts; they never expose the bearer token, environment, database URL, terminal output, or process handles. The settings UI consumes this existing bounded status query rather than creating a new polling loop.

Presentation preferences are browser-local and schema bounded. Terminal font size, cursor behavior, and client scrollback are applied when xterm is created; log timestamps and wrapping are shared across viewers. Client scrollback cannot exceed 5,000 lines and does not change daemon retention. Runtime endpoint configuration remains environment-managed and restart-required.

## Integrated terminal presentation

The terminal is an in-flow sibling of route content inside the viewport-constrained application workspace. A client presentation controller owns panel visibility, bounded normal height, maximize/restore state, bounded session-list width and visibility, selected session, and explicit project context. Visibility and session-list preferences are browser-local and schema validated; panel height is an open-lifecycle value that begins at 320 px and resets after explicit hide/reopen. Legacy stored heights are ignored. None of this state competes with the daemon's authoritative terminal registry.

Global terminal access is consolidated in a single compact status-bar control. It reads and updates the shared presentation controller, so project actions, panel toolbar actions, and the status bar always report the same visibility state. The control never navigates or creates a shell and behaves consistently on every supported application page. The former standalone `/terminal` page has been removed and resolves through the standard application not-found response.

The same in-flow presentation provides Terminal and contextual Service Logs surfaces. One controller owns visibility, active tab, shared height/maximize state, independent terminal and service selection, terminal-list preferences, and the service-list width. A global or project terminal opening has a Terminal-only header. An explicit project-service View Logs action establishes temporary service-log context and exposes keyboard-navigable Terminal and Service Logs tabs. Switching tabs or selected services never resets height. Explicit collapse clears that temporary log context, resets the next opening to 320 px, and preserves terminal selection and both list-width preferences.

The Service Logs tab mounts exactly one existing `useServiceLogs` viewer for the selected stable project/service identity. Switching service, switching to Terminal, or collapsing unmounts that viewer and triggers its existing abort cleanup, so the browser never subscribes to every sidebar row. Client retention remains bounded at 5,000 records and 2 MiB. The status bar exposes only Terminal; log availability never derives from arbitrary running services.

Project View Logs actions select their service and open the shared workspace rather than a modal. The right service list obtains configuration and authoritative runtime status through the existing project queries, is independently scrollable/resizable, and becomes a selector below 640 px. Removed services produce an unavailable state and are never replaced with an unrelated selection. Terminal and Service Logs switching remains inside the single integrated workspace.

Opening the panel never creates a process. Project context affects only subsequent explicit creation through the existing terminal API. Hiding unmounts and detaches the controlling xterm surface without terminating the daemon session. Removing the standalone page eliminates competing frontend mounts without changing the daemon's exclusive controlling-attachment authorization and ownership checks. Resize separators change container geometry; the existing debounced xterm fit observer converts that geometry into bounded native PTY dimensions.

## Management dialog presentation

Project create and edit presentation is owned once by a shell-scoped `ProjectManagementDialogProvider`. It exposes feature-specific create and edit commands rather than a universal modal registry. The provider renders one dialog tree and reuses `ProjectForm`, project browser operations, and TanStack Query keys. Sidebar and detail edit commands pass an explicit project identifier, so editing a nonselected project does not mutate route-derived selection. Project creation navigates only after success, using the identifier returned by the authoritative mutation.

The provider recognizes `/projects/new` as a compatibility presentation: that route renders Home and opens the same shared create dialog. Dismissal replaces the legacy URL with `/projects`; successful creation navigates to the new detail route. The application retains no standalone registration form.

Project forms report dirty and pending state to the dialog. Outside pointer dismissal is suppressed, pending submission blocks dismissal and duplicates, and dirty Escape/Cancel/close requests require discard confirmation. Nested directory selection retains its independent Radix focus scope and Browse focus restoration. Existing service configuration dialogs, the shared service environment dialog, destructive confirmations, Settings controls, and lifecycle controls keep their established ownership.

This provider is presentation-only. It adds no durable frontend registry and does not own project, service, terminal, or process state. Cache invalidation continues through `projectKeys`; PostgreSQL, daemon, native folder selection, runtime locks, WebSocket, and SSE responsibilities are unchanged.

## Current baseline

The repository contains one npm package with two independently started runtimes: the Next.js App Router application and a Node.js/Hono daemon. PostgreSQL/Prisma stores configuration. Fixed Next.js gateways cover status, project and service controls, directory browsing, and local port management. The daemon owns service runtime state, listener inspection, and confirmed termination.

The baseline versions and conventions are intentionally preserved:

- Next.js 16.4.6, React 19.3.1, and TypeScript 5 in strict mode.
- Tailwind CSS 4 through `@tailwindcss/postcss`.
- shadcn 4.23.1 using the generated `radix-nova` style from the b24 initialization, Radix UI, neutral OKLCH variables, and Lucide icons.
- npm with lockfile version 3.
- Hono 4.13.23 with the Hono Node server adapter 2.1.11, Zod 4.6.7, and TanStack React Query 5.108.4.
- App Router source in `app/`, `@/*` path aliases, reusable UI in `components/`, and utilities in `lib/`.
- Inter as `--font-sans` and Geist Mono as `--font-mono`. The existing unused `Geist` import should be cleaned only as a reviewed implementation change.

## Target system boundaries

Local Station has three primary runtime boundaries:

1. **Web application:** Next.js renders the UI, exposes local application HTTP endpoints where appropriate, reads and writes durable product data, and connects to the daemon.
2. **PostgreSQL:** Prisma-backed durable configuration for projects, services, and preferences. It does not own live process or terminal handles.
3. **Process daemon:** an independent Node.js process that owns child processes, port inspection and termination, directory-picker integration, PowerShell pseudo-terminals, and real-time event streams.

Keeping the daemon independent prevents process lifecycles from being coupled to Next.js development reloads, route execution lifetimes, or web server restarts.

## Responsibility map

| Concern                       | Web application            | PostgreSQL/Prisma               | Process daemon                             |
| ----------------------------- | -------------------------- | ------------------------------- | ------------------------------------------ |
| Navigation and presentation   | Owns                       | None                            | None                                       |
| Project/service configuration | Validates and orchestrates | Durable source of truth         | Receives resolved run specifications       |
| Child process handles         | Displays reported state    | Never stores live handles       | Owns                                       |
| Port discovery/termination    | Requests and confirms      | Optional configuration only     | Owns OS interaction                        |
| Terminal rendering            | Owns browser emulator      | Optional session metadata only  | Owns PowerShell/PTY process                |
| Logs                          | Renders bounded stream     | Optional future retention       | Captures and streams                       |
| Directory selection           | Initiates and displays     | Stores confirmed canonical path | Opens trusted native picker/validates path |

## Web application structure

The shell's main scroll area supplies responsive internal padding. Project detail and Settings route content fills its available width. Ports uses a persistent context header above the shared bottom workspace. Home remains deliberately centered, while dialogs and individual controls keep their own width bounds. The project Services section renders configured services as flat rows with semantic dividers between adjacent rows. This changes neither runtime ownership nor the shell-owned Terminal and Service Logs workspace.

`/projects/[projectId]/services/[serviceId]` is a full-width, directly navigable service details page. It uses the existing project detail, project-scoped service detail, and project runtime queries; the service and route IDs must agree before data renders. The compact listing and details page share one service-control composition and the existing service form, removal confirmation, and contextual log opener. The shell parses the nested route for project highlighting and its Projects / Project / Service breadcrumb. A successful nested visit records the owning project in existing recent-project history once per visit; there is no separate service history. No new backend endpoint or runtime authority is introduced.

The planned frontend uses server components by default and introduces client boundaries only for providers, interactive controls, live subscriptions, dialogs, and the terminal.

The application shell is a viewport-constrained vertical flex layout. Its horizontal body contains a fixed 56 px primary navigation rail, an optional Projects contextual sidebar, and a flexible main workspace. The full-width status bar remains a non-shrinking sibling below the body. The main workspace has a fixed-height route header and a `min-height: 0` body containing independently scrollable route content and the integrated bottom workspace. When the bottom workspace is maximized, route content is removed from flex allocation and the workspace consumes the area between the workspace header and status bar; restore returns the prior normal height. `html` and `body` remain non-scrolling; project navigation, terminals, log output, directory listings, and portal-based overlays retain their own scroll boundaries.

The Projects sidebar is fixed at 256 px, including its semantic right border, and inline at widths of at least 1024 px; it opens in an accessible temporary Dialog drawer below that threshold. Its desktop collapsed state is a validated browser-local preference; responsive presentation does not overwrite it. The former width preference is ignored on load. Project rows, Home selector, and recent reconciliation observe the same `projectKeys.all` query. Only the selected project observes its per-project runtime query; other rows can display reliable fresh cached data but never start collection-wide polling. Missing, stale, disconnected, degraded, or unknown runtime is not classified as stopped. Ports uses the same geometry and drawer with a separate desktop collapse preference. Settings omits the contextual sidebar.

Proposed top-level paths:

```text
app/
  layout.tsx
  page.tsx
  loading.tsx
  ports/page.tsx
  projects/[projectId]/page.tsx
  settings/page.tsx
components/
  app-shell/
  projects/
  ports/
  terminal/
  shared/
  ui/
lib/
  api/
  daemon/
  query/
  schemas/
  utils.ts
providers/
types/
```

The application route inventory intentionally excludes `/terminal`. Paths containing `terminals` under `/api` and the fixed terminal WebSocket transport remain runtime contracts, not application pages.

Route-specific files should remain near their routes; reusable domain UI belongs under named component folders. `components/ui/` remains reserved for shadcn primitives and carefully reviewed wrappers. No permanent sidebar is planned.

## Data and API design

Project registration uses the existing Project table and process-scoped Prisma client. The daemon owns project CRUD orchestration because it must validate the local directory and persist one confirmed normalized path atomically from the caller's perspective. Persistence functions remain framework-independent. Lists are ordered by name, creation time, and identifier; service counts come from relational counts rather than runtime inference. Root relocation and registration removal are rejected while services exist.

The filesystem service is daemon-only and read-only. It discovers accessible drive roots, validates one absolute path, or lists one immediate directory level with a 500-entry hard maximum. It does not return files, recurse, mutate, execute a shell, or follow directory-listing reparse entries. Registration resolves the selected directory through `realpath` before storing it.

Project registration, project editing, and service working directories share the `FolderBrowse` control. Its browser-local preference chooses the existing Explorer or the fixed native folder selection operation. The operation validates its initial and selected paths and resolves a service's project root from its registered ID. Save and launch still apply their existing path and lifecycle checks. The service executable field accepts typed names and paths.

Browser traffic uses explicit `/api/projects`, `/api/projects/[projectId]`, and `/api/filesystem/{roots,directories,validate}` mappings. The server-only client builds authenticated upstream requests and validates responses. Browser-facing handlers accept local loopback Host values, reject cross-origin requests, require `X-DevStation-CSRF: 1` for POST/PATCH/DELETE operations, validate bodies/query/identifiers, and never forward browser-selected routes or headers.

Prisma will provide typed persistence access from server-only modules. Domain services should sit between route handlers/server actions and Prisma so validation, authorization, path normalization, and transaction semantics are not duplicated. Prisma models must not leak directly into client contracts when runtime state is combined with stored data.

The implemented persistence boundary uses Prisma ORM 7.10.1 with the PostgreSQL driver adapter. Generated client code lives outside `node_modules` and is recreated with `npm.cmd run db:generate`. `lib/persistence/` is framework-independent Node.js code shared by the web application and future daemon; `lib/server/database.ts` is the Next.js `server-only` entry point. Client creation is lazy, cached for a long-running process, and explicitly disconnected only by short-lived scripts.

Project path uniqueness uses two stored values: a normalized display path and a lowercase lexical comparison key with a unique constraint. The application normalizes drive casing, separators, dot segments, and trailing separators before writes. Filesystem identity such as junctions, symbolic links, subst drives, and network aliases must be canonicalized by the future trusted daemon before persistence.

Service commands use a separate executable and ordered argument array. Port behavior uses explicit strategies for environment variables, command arguments, and monitoring-only configurations. Database checks validate port range and strategy-specific fields. Deleting a Project cascades to its Services; runtime handles and PIDs are never persisted as evidence of live state.

Use explicit transport schemas for HTTP and WebSocket messages. A shared protocol package or directory should define versioned request, response, event, and error envelopes. Expected event families include daemon connection state, process lifecycle, service logs, port snapshots, and terminal data/exit/resize acknowledgements.

HTTP is suitable for commands and snapshots. WebSockets are suitable for ordered live events and terminal traffic. Each connection needs authentication, protocol/version negotiation, heartbeat handling, bounded queues, and reconnection/resynchronization rules. A snapshot followed by sequenced events is preferable to assuming all events were received.

## Service configuration

Service configuration follows the daemon-orchestrated project boundary. Framework-independent operations in `lib/persistence/services.ts` scope every read and mutation to a verified parent, preserve deterministic ordering and ordered argument arrays, and translate uniqueness/not-found failures into stable domain errors. Removing a service deletes only its PostgreSQL row.

The daemon resolves both the registered root and proposed working directory with `realpath` before a path-aware relative containment check. The root and accessible descendants are accepted; missing paths, files, outside or sibling-prefix paths, and junction/symlink escapes are rejected. Stored configurations remain readable and report availability if a directory later disappears.

Executables and bounded ordered arguments are stored separately. Validation neither searches for nor invokes executables. Human-readable previews are not shell-safe commands. Optional ports use environment-variable, structured command-argument, or monitoring-only strategies. Command-port arguments are a text array with exactly one literal `{{port}}`; resolution substitutes into a fresh array without parsing, interpolation, or mutation. No strategy writes source or `.env` files, changes the daemon environment, checks availability, or executes a command.

Browser traffic is limited to explicit `/api/projects/[projectId]/services` and `/api/projects/[projectId]/services/[serviceId]` handlers. They preserve Host, Origin, CSRF, strict contract, no-store, deadline, sanitized-error, and server-only token boundaries. Project-scoped TanStack Query keys are invalidated with project queries so durable service counts reconcile after mutations.

## Process daemon

The implemented foundation lives under `daemon/src/` without creating a workspace or monorepo. `app.ts` builds a testable Hono application, while `index.ts` is the independent executable entry point. A dedicated TypeScript configuration emits ESM JavaScript to `dist/`; production startup runs that output with Node. The daemon imports the framework-independent persistence client directly and imports no Next.js module.

The daemon currently exposes authenticated `GET /health/live`, `GET /health/ready`, and `GET /system/info` endpoints. Liveness reports process responsiveness without touching PostgreSQL. Readiness runs a bounded database query and returns `503` when the required dependency is unavailable. System information is limited to daemon version, Node platform identifier, and process uptime.

Startup validates loopback host, port, daemon URL, and a high-entropy bearer token before listening. Lifecycle management reports port conflicts, installs SIGINT/SIGTERM handlers, closes the HTTP server, and disconnects the process-scoped Prisma client exactly once. Starting the daemon performs no migration, data write, project discovery, or process launch.

The root `.env` is intentionally shared as local process configuration: Next.js loads it natively and the daemon loads it through `dotenv`. The daemon can still be launched and stopped independently of Next.js.

### Web gateway and status state

The browser calls only `GET /api/daemon/status`. That fixed Next.js route validates browser origin when supplied, accepts no target/query selector, forwards no browser headers, builds the daemon authorization header server-side, applies a deadline, validates Zod response contracts, sanitizes upstream failures, and disables caching. `DAEMON_AUTH_TOKEN` is never public or serialized into the status response.

TanStack Query owns the client polling lifecycle, cancellation, bounded retry, focus/reconnect behavior, and manual retry. The global status item derives only these states from actual gateway results: Not configured, Connecting, Connected, Degraded, and Disconnected. Connected requires successful liveness and database readiness; Degraded means the daemon answered but PostgreSQL readiness failed.

See `docs/DAEMON.md` for setup, startup, endpoint, and troubleshooting details.

Later daemon capabilities should keep clear adapters for Windows-specific operations. The daemon should eventually:

- Bind to a configurable loopback address and ephemeral or explicitly configured local port.
- Authenticate the web application before accepting commands or subscriptions.
- Spawn commands with an explicit executable, argument strategy, working directory, and environment.
- Track process trees and use Windows Job Objects or a proven equivalent when termination semantics require descendants to stop.
- Reconcile unexpected exits and emit structured lifecycle events.
- Discover listeners and resolve process ownership using Windows APIs/tools behind an adapter.
- Host PowerShell sessions through a Windows-compatible pseudo-terminal implementation.
- Apply resource limits, input validation, timeouts, and graceful shutdown behavior.

Shell command representation needs an explicit decision. Storing a single PowerShell command string is user-friendly but has quoting and injection consequences. The daemon must never interpolate untrusted values into a larger shell command.

## Local security model

Loopback is a network boundary, not an authentication boundary: malicious websites can attempt localhost requests. The architecture therefore requires:

- loopback-only binding by default;
- a high-entropy bootstrap secret or equivalent paired-session mechanism with restricted file permissions;
- strict `Host` and `Origin` validation for HTTP and WebSocket upgrades;
- CSRF protection for cookie-authenticated commands, or authorization headers unavailable to ambient cross-origin requests;
- short-lived connection/session tokens where practical;
- capability checks separating read state, process control, terminal access, filesystem selection, and process termination;
- redaction and structured audit events for privileged actions;
- no permissive CORS and no secret-bearing URL parameters.

The current foundation uses a generated local bearer secret shared only by the two server processes. It rejects unexpected `Host`, any direct browser `Origin`, missing/invalid bearer credentials, wildcard binding, and oversized or overlong requests. It emits no CORS allowlist because browsers never call it directly. The packaging phase must add restricted-file provisioning or an equivalent bootstrap/session exchange; a secret readable by arbitrary browser JavaScript would not provide the required protection.

## State model

Durable configuration comes from PostgreSQL. Ephemeral runtime state comes from the daemon. The UI composes both and labels stale or disconnected runtime data. TanStack Query is proposed for HTTP server-state caching and invalidation; a focused external store or subscription layer may later handle high-frequency terminal/log events to avoid pushing streaming bytes through the query cache.

Process executions use UUID generations and return authoritative accepted/rejected snapshots. The UI never treats a button click as a running state: one project-scoped query reconciles daemon snapshots after mutations and polls while executions are active. A daemon restart begins with an empty registry and never adopts a process from a persisted PID or matching port.

## Service process controls

`daemon/src/process/` separates executable discovery, child environment construction, port preflight, spawn/termination adaptation, bounded output, keyed locking, runtime registry, and lifecycle orchestration. The registry is process-scoped and keyed by service UUID. Each attempt has a new execution UUID, shared by its preparation and main jobs. Native events are scoped to their child handle, so a delayed exit or error cannot overwrite a replacement. Handles and PIDs are never persisted.

Admission reads the stored project and service configuration and environment. Every launch revalidates realpath containment and directory access and resolves its own executable. Main launch resolves the structured port arguments and performs managed-port and bounded loopback bind preflight. The bind result is advisory; it does not prove later application readiness. `ENVIRONMENT_VARIABLE`, `COMMAND_ARGUMENT`, `MONITOR_ONLY`, and no-port behavior remain distinct and never mutate `process.env` or project files.

Windows PATH resolution uses the configured `PATH` and an allowlisted `.COM`, `.EXE`, `.CMD`, `.BAT` subset of `PATHEXT`; batch targets are discovered only so unsupported wrappers fail explicitly. Native executables run with `shell: false`. npm/npx and supported Corepack pnpm/yarn command wrappers are translated to their JavaScript entry points plus a separately resolved `node.exe`; other command wrappers, including Flutter's batch launcher, are rejected. Arguments are always passed as an array. No generic shell, PowerShell expression evaluation, or constructed command line is used.

Service-scoped FIFO locks serialize start, stop, restart, update, and removal. Project Start All/Stop All reuse those operations and return per-service partial results. Active and unresolved executions reject configuration mutation. Shutdown closes the launch gate before draining owned processes and Prisma.

On Windows, a source-controlled Win32 supervisor creates an unnamed Job Object per child command with kill-on-close enabled. `CreateProcessW` assigns the root to the job at creation through `PROC_THREAD_ATTRIBUTE_JOB_LIST`. A separate handle allowlist gives the service NUL input and output pipes. Job and daemon control handles stay private to the supervisor. The job survives root exit, and the daemon releases the runtime entry only after the supervisor reports zero active job members and closes normally. Stop and restart act on the current job through its private control pipe. A verified exit code of zero and an empty job are required before preparation advances. PID is display data for the main service.

The supervisor exits on control-pipe EOF. Forced daemon death closes the daemon's endpoint, and forced supervisor death closes the job handle directly. An unexpected supervisor exit leaves a surviving daemon's record `UNKNOWN` when it has no verified job-empty result. Supported job membership covers ordinary CreateProcess descendants, including detached processes. Programs launched by external brokers, services, a container engine, or another process outside the job are outside ownership.

## Local port management

The daemon runs a source-built Windows x64 helper that reads IP Helper owner-PID tables for TCP LISTEN and UDP bound endpoints across IPv4 and IPv6. A numeric port can have several addresses, families, protocols, or owners. Snapshot counts describe the returned inventory and truncation is explicit. Process image paths are retained inside the daemon for protection policy.

The supervisor verifies the candidate's process creation time and membership against its live unnamed Job Object. A managed stop checks the same execution generation under the service lifecycle lock, revalidates the selected endpoint, and reuses Job termination and emptiness verification. External termination checks the selected endpoint and token boundary on a held process handle, waits for process exit, then reports endpoint release or a replacement separately. The daemon consumes an expiring single-use confirmation before attempting the stop.

The Ports page and navbar workflow use the fixed browser gateway with same-origin safeguards, CSRF proof for termination, and server-only bearer credentials. The IPv4 loopback TCP startup probe remains advisory. Listener snapshots and confirmations are ephemeral.

The development projection shares the full native enumeration and applies verified Job Object membership or a narrow native development-server check. Explicit numeric inspection has a separate read-only response and can display excluded or ambiguous owners. A selection identifies a port, PID, process creation time and managed generation where applicable through an opaque hash. The response retains endpoint-level protocol, family, address and scope. The shared log snapshot and SSE routes accept an optional validated execution UUID and remain scoped to the authorized project and service. See [PR-25](prs/PR-25-development-ports-workspace.md).

## Windows-first constraints

- Canonical path comparison must account for drive letters, separators, case-insensitive behavior, UNC paths, junctions, and inaccessible targets.
- Command invocation must define PowerShell edition/version and quoting rules.
- Port ownership may require OS-specific APIs and elevated permissions.
- Stopping a parent PID may not stop its child tree without Job Object semantics.
- PTY behavior, resize, encoding, Ctrl+C, and process exit handling require Windows-focused integration tests.
- Native directory selection cannot be implemented by a normal browser file input while retaining an unrestricted canonical directory path.

Windows-specific code should sit behind interfaces so future cross-platform adapters are possible without weakening the first release.

## Testing strategy

- Unit tests for validation, path normalization, state reducers, protocol schemas, and command construction.
- Component/accessibility tests for navigation, dialogs, states, and keyboard behavior.
- Contract tests between web and daemon for protocol versions and error envelopes.
- Integration tests with disposable PostgreSQL data for persistence behavior.
- Windows integration tests for process trees, ports, PowerShell PTY behavior, disconnect/reconnect, and permissions.
- End-to-end flows for registration, service control, conflict resolution, logs, and terminals.

## Architectural decisions still required

1. Packaging and bootstrap lifecycle for the web app, database, and daemon.
2. Whether distribution needs a future workspace/package boundary; the daemon foundation intentionally remains in the single package.
3. Native directory picker mechanism.
4. Packaged local secret provisioning, restricted file ACLs, rotation, and endpoint discovery beyond configured `.env` values.
5. PTY library and terminal emulator, including licensing and accessibility fallback.
6. Port-inspection elevation behavior and packaged supervisor distribution across Windows architectures.
7. PostgreSQL distribution/configuration for a local-first product and Prisma migration workflow.
8. WebSocket protocol versioning and capability negotiation for later streaming phases; HTTP foundation contracts use Zod.
9. PTY terminal scrollback limits and terminal-session restart recovery expectations.

## Real-time service logs

The supported web entry point owns the Node HTTP server. A single fixed log SSE path is dispatched before handing all other requests to Next.js. The fixed gateway still validates loopback Host and Origin, scopes the request, and supplies the daemon credential. The App Router SSE fallback returns 503 so a plain Next.js server cannot provide an alternate transport.

The web server limits pending, live, draining, and closing SSE responses together to 64 globally and eight per service. It reads one chunk at a time and waits for Node's `drain` after `write()` reports backpressure. A blocked write or incomplete final flush has a 30-second deadline. Expiry cancels the daemon request and destroys the specific socket. The slot is released on normal response `finish` or on socket `close` after forced destruction. Healthy idle streams have no blocked-write timer. The upstream establishment and daemon limits below remain independent.

Log history and stream establishment share a daemon admission gate with 32 pending operations globally and four per service. Admission follows authentication and route validation and precedes runtime lookup. The lookup runs outside the lifecycle lock. A synchronous idle check and registration protect the final handoff. Busy services return a retryable response immediately, so log requests add no waiter to the lifecycle queue. Successful deletion invalidates pending reads and closes existing subscribers within the mutation lock.

The five-second establishment deadline, transport disconnect, deletion, and shutdown can end the HTTP wait. The Prisma reads used here do not accept an abort signal. Their admission slots remain charged until the actual operation settles, and their late results cannot start another read or register a viewer. Subscriber limits take over at registration. The Next.js gateway uses a separate 64-operation global and eight-operation per-service pending cap to bound local fetch work. Log requests on both sides remain subject to configured loopback Host and Origin checks.

The daemon is the sole authority for managed-service output. The Windows Job supervisor keeps service stdout and stderr on separate anonymous pipes and relays bounded base64 `O` and `D` records over its private, validated control stdout. Service bytes can therefore never become lifecycle protocol records. The Node adapter reconstructs separate readable streams; the process manager attaches consumers immediately, preserves the existing diagnostic tail for ownership regression tooling, and also sends each source to the execution-aware log manager.

Every launch creates a log context before spawn. It uses the same execution UUID as runtime state and owns independent streaming UTF-8 decoders for stdout and stderr. LF, CRLF, carriage-return progress output, split multibyte characters, incomplete final content, and long lines are converted into bounded text records. Sequence identifiers are positive integers scoped to one execution and describe daemon observation order; they do not claim an unknowable ordering between independent OS pipes. Trusted daemon lifecycle messages use the `system` source. Root exit is not completion: decoding remains open while owned descendants can hold the pipes, and the execution is completed only after the supervisor verifies job emptiness or ownership is explicitly lost.

Output is plain text. A stateful decoder removes ANSI CSI, OSC, DCS, clipboard, device-control, and unsupported C0 sequences across chunk boundaries while preserving Unicode, tabs, whitespace, and line structure. The browser uses React text nodes and never inserts log HTML, evaluates output, follows output links, or interprets terminal control actions.

Retention is in memory only. Each execution is limited to 2 MiB and 5,000 records, with at most three contexts per service. The daemon caps retained record accounting at 32 MiB and 50,000 records, with 128 active and 256 completed contexts globally. The retention service map has at most 384 entries. Record accounting includes UTF-8 text and a fixed metadata allowance. This is an accounting budget, and JavaScript heap usage also includes indexes, objects, decoder state, and transient transport data. Completed contexts release both decoders after flushing, and completed empty contexts and empty map entries are reclaimed. Indexed eviction prefers completed output and uses deterministic insertion order. The daemon stores no eviction tombstones.

The transport is fetch-based SSE. The JSON snapshot is optional for replay correctness. A cursorless subscription starts before sequence one of the selected execution. The daemon synchronously captures a replay boundary and registers the subscriber. It then reads retained records on demand through that boundary before delivering queued live events. Eviction during replay produces an explicit gap. The browser keeps the advertised latest sequence separate from its accepted cursor. Metadata and heartbeats leave that cursor unchanged. Accepted records, a validated gap, or an explicit reset determine the next resume point. When no execution exists, an instance-scoped empty cursor preserves detection of daemon replacement during idle periods.

Subscribers use independent 256 KiB live queues. There are at most 64 daemon-wide and eight per service. Ingestion never awaits a subscriber. Overflow or a 30-second stalled write closes that subscriber. Heartbeats run every 15 seconds. Request abort, downstream cancellation, service deletion, shutdown, and overflow remove subscriber state and timers. At 128 active logging contexts, the service still launches and its pipes are drained. The execution keeps its normal ownership and reports unavailable logs for that run.

The daemon exposes authenticated fixed `GET /projects/:projectId/services/:serviceId/logs` and `/logs/stream` routes. They enforce exact Host validation, bearer authentication, Origin checks, project and service ownership, cursor validation, no-store behavior, and sanitized pre-stream errors. The browser uses the App Router for the JSON snapshot and the custom HTTP owner for SSE. Both use the fixed web gateway, which supplies the bearer token server-side, applies a bounded upstream establishment deadline, and validates upstream status and content type. The HTTP owner forwards bytes incrementally and propagates cancellation throughout the lifetime of the stream.

The frontend hook validates every event with Zod, deduplicates execution/sequence pairs, batches updates, retains at most 5,000 records and 2 MiB, reconnects with bounded exponential backoff, and holds one abortable subscription per mounted viewer. The responsive read-only dialog follows the latest execution and provides source filters, literal search, timestamps, wrap, follow/jump-to-latest, viewer-local pause and clear, and explicit copy-visible-output. Pause and Clear View never affect daemon capture, the service, another viewer, or sequence identifiers.

## Interactive terminal input and restoration

The browser sends UTF-8 input only from the controlling xterm viewer. A single input frame is at most 65,536 bytes, and a browser WebSocket with more than 128 KiB queued refuses new input with a visible unsent-input error. The web gateway limits each forwarding socket to 256 KiB buffered data. The daemon reserves at most 128 KiB and 64 input frames until the native helper reports a successful ConPTY input-pipe write. The helper applies the same 128 KiB/64-frame cap across its pending queue and blocked write. Native pipe receipts do not assert foreground application consumption. The browser does not automatically replay input after reconnect. Terminal termination remains independent of a blocked native input worker, with a forced-helper fallback.

Xterm renders bounded raw VT replay when history remains available. A retention gap resets the display and tells the viewer to request redraw; arbitrary truncated ANSI history cannot reconstruct a full-screen application. The normal and alternate buffers were exercised in Edge with a real ConPTY fixture, including explicit redraw after resize, refresh, drawer reattachment, and web restart. Copy uses selected xterm text and a user-initiated Windows clipboard write; Paste reads only on a user action, limits UTF-8 bytes, and confirms line breaks. OSC 52 is consumed without clipboard access, terminal links cannot navigate the browser, and terminal title output cannot replace the application's identity.
