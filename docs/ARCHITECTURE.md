# DevStation Architecture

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

DevStation has three primary runtime boundaries:

1. **Web application:** Next.js renders the UI, exposes local application HTTP endpoints where appropriate, reads and writes durable product data, and connects to the daemon.
2. **PostgreSQL:** Prisma-backed durable configuration for projects, services, and preferences. It does not own live process or terminal handles.
3. **Process daemon:** an independent Node.js process that owns child processes, port inspection and termination, directory-picker integration, PowerShell pseudo-terminals, and real-time event streams.

Keeping the daemon independent prevents process lifecycles from being coupled to Next.js development reloads, route execution lifetimes, or web server restarts.

## Responsibility map

| Concern | Web application | PostgreSQL/Prisma | Process daemon |
| --- | --- | --- | --- |
| Navigation and presentation | Owns | None | None |
| Project/service configuration | Validates and orchestrates | Durable source of truth | Receives resolved run specifications |
| Child process handles | Displays reported state | Never stores live handles | Owns |
| Port discovery/termination | Requests and confirms | Optional configuration only | Owns OS interaction |
| Terminal rendering | Owns browser emulator | Optional session metadata only | Owns PowerShell/PTY process |
| Logs | Renders bounded stream | Optional future retention | Captures and streams |
| Directory selection | Initiates and displays | Stores confirmed canonical path | Opens trusted native picker/validates path |

## Web application structure

The planned frontend uses server components by default and introduces client boundaries only for providers, interactive controls, live subscriptions, dialogs, and the terminal.

Proposed top-level paths:

```text
app/
  layout.tsx
  page.tsx
  loading.tsx
  ports/page.tsx
  projects/[projectId]/page.tsx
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

Route-specific files should remain near their routes; reusable domain UI belongs under named component folders. `components/ui/` remains reserved for shadcn primitives and carefully reviewed wrappers. No permanent sidebar is planned.

## Data and API design

Project registration uses the existing Project table and process-scoped Prisma client. The daemon owns project CRUD orchestration because it must validate the local directory and persist one confirmed normalized path atomically from the caller's perspective. Persistence functions remain framework-independent. Lists are ordered by name, creation time, and identifier; service counts come from relational counts rather than runtime inference. Root relocation and registration removal are rejected while services exist.

The filesystem service is daemon-only and read-only. It discovers accessible drive roots, validates one absolute path, or lists one immediate directory level with a 500-entry hard maximum. It does not return files, recurse, mutate, execute a shell, or follow directory-listing reparse entries. Registration resolves the selected directory through `realpath` before storing it.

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

`daemon/src/process/` separates executable discovery, child environment construction, port preflight, spawn/termination adaptation, bounded output, keyed locking, runtime registry, and lifecycle orchestration. The registry is process-scoped and keyed by service UUID. Each execution has a new UUID generation, so a delayed exit/error from an earlier child cannot overwrite a replacement. Handles and PIDs are never persisted.

Immediately before launch, the daemon reloads project/service configuration, revalidates realpath containment and directory access, resolves structured port arguments once, filters daemon/database secrets from a copied environment, resolves the executable, and performs a managed-port plus bounded loopback bind preflight. The bind result is advisory; it does not prove later application readiness. `ENVIRONMENT_VARIABLE`, `COMMAND_ARGUMENT`, `MONITOR_ONLY`, and no-port behavior remain distinct and never mutate `process.env` or project files.

Windows PATH resolution uses the configured `PATH` and an allowlisted `.COM`, `.EXE`, `.CMD`, `.BAT` subset of `PATHEXT`; batch targets are discovered only so unsupported wrappers fail explicitly. Native executables run with `shell: false`. npm/npx and supported Corepack pnpm/yarn command wrappers are translated to their JavaScript entry points plus a separately resolved `node.exe`; other command wrappers, including Flutter's batch launcher, are rejected. Arguments are always passed as an array. No generic shell, PowerShell expression evaluation, or constructed command line is used.

Service-scoped FIFO locks serialize start, stop, restart, update, and removal. Project Start All/Stop All reuse those operations and return per-service partial results. Active and unresolved executions reject configuration mutation. Shutdown closes the launch gate before draining owned processes and Prisma.

On Windows, a source-controlled Win32 supervisor creates an unnamed Job Object per execution with kill-on-close enabled. `CreateProcessW` assigns the root to the job at creation through `PROC_THREAD_ATTRIBUTE_JOB_LIST`. A separate handle allowlist gives the service NUL input and output pipes. Job and daemon control handles stay private to the supervisor. The job survives root exit, and the daemon releases the runtime entry only after the supervisor reports zero active job members and closes normally. Stop and restart act on the job through the private control pipe. PID is display data.

The supervisor exits on control-pipe EOF. Forced daemon death closes the daemon's endpoint, and forced supervisor death closes the job handle directly. An unexpected supervisor exit leaves a surviving daemon's record `UNKNOWN` when it has no verified job-empty result. Supported job membership covers ordinary CreateProcess descendants, including detached processes. Programs launched by external brokers, services, a container engine, or another process outside the job are outside ownership.

## Local port management

The daemon runs a source-built Windows x64 helper that reads IP Helper owner-PID tables for TCP LISTEN and UDP bound endpoints across IPv4 and IPv6. A numeric port can have several addresses, families, protocols, or owners. Snapshot counts describe the returned inventory and truncation is explicit. Process image paths are retained inside the daemon for protection policy.

The supervisor verifies the candidate's process creation time and membership against its live unnamed Job Object. A managed stop checks the same execution generation under the service lifecycle lock, revalidates the selected endpoint, and reuses Job termination and emptiness verification. External termination checks the selected endpoint and token boundary on a held process handle, waits for process exit, then reports endpoint release or a replacement separately. The daemon consumes an expiring single-use confirmation before attempting the stop.

The Ports page and navbar workflow use the fixed browser gateway with same-origin safeguards, CSRF proof for termination, and server-only bearer credentials. The IPv4 loopback TCP startup probe remains advisory. It can report a matching listener after a failed bind and the service card links to the live inventory. Listener snapshots and confirmations are ephemeral. PR-08 can build on the existing execution identifiers and lifecycle without adding log data to port snapshots.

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
9. Log retention, terminal scrollback limits, and restart recovery expectations.
