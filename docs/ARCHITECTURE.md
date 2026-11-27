# DevStation Architecture

## Current baseline

The repository contains a single Next.js App Router application with the shared frontend shell and a PostgreSQL/Prisma persistence foundation. The initial database schema stores Project and Service configuration. There is no API layer, process daemon, process execution, filesystem integration, or terminal integration yet.

The baseline versions and conventions are intentionally preserved:

- Next.js 16.4.6, React 19.3.1, and TypeScript 5 in strict mode.
- Tailwind CSS 4 through `@tailwindcss/postcss`.
- shadcn 4.23.1 using the generated `radix-nova` style from the b24 initialization, Radix UI, neutral OKLCH variables, and Lucide icons.
- npm with lockfile version 3.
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

Prisma will provide typed persistence access from server-only modules. Domain services should sit between route handlers/server actions and Prisma so validation, authorization, path normalization, and transaction semantics are not duplicated. Prisma models must not leak directly into client contracts when runtime state is combined with stored data.

The implemented persistence boundary uses Prisma ORM 7.10.1 with the PostgreSQL driver adapter. Generated client code lives outside `node_modules` and is recreated with `npm.cmd run db:generate`. `lib/persistence/` is framework-independent Node.js code shared by the web application and future daemon; `lib/server/database.ts` is the Next.js `server-only` entry point. Client creation is lazy, cached for a long-running process, and explicitly disconnected only by short-lived scripts.

Project path uniqueness uses two stored values: a normalized display path and a lowercase lexical comparison key with a unique constraint. The application normalizes drive casing, separators, dot segments, and trailing separators before writes. Filesystem identity such as junctions, symbolic links, subst drives, and network aliases must be canonicalized by the future trusted daemon before persistence.

Service commands use a separate executable and ordered argument array. Port behavior uses explicit strategies for environment variables, command arguments, and monitoring-only configurations. Database checks validate port range and strategy-specific fields. Deleting a Project cascades to its Services; runtime handles and PIDs are never persisted as evidence of live state.

Use explicit transport schemas for HTTP and WebSocket messages. A shared protocol package or directory should define versioned request, response, event, and error envelopes. Expected event families include daemon connection state, process lifecycle, service logs, port snapshots, and terminal data/exit/resize acknowledgements.

HTTP is suitable for commands and snapshots. WebSockets are suitable for ordered live events and terminal traffic. Each connection needs authentication, protocol/version negotiation, heartbeat handling, bounded queues, and reconnection/resynchronization rules. A snapshot followed by sequenced events is preferable to assuming all events were received.

## Process daemon

The daemon should be its own package or workspace once introduced, with a single entry point and clear adapters for Windows-specific operations. It should:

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

The bootstrap and key distribution mechanism must be decided together with packaging. A secret readable by arbitrary browser JavaScript does not provide the required protection.

## State model

Durable configuration comes from PostgreSQL. Ephemeral runtime state comes from the daemon. The UI composes both and labels stale or disconnected runtime data. TanStack Query is proposed for HTTP server-state caching and invalidation; a focused external store or subscription layer may later handle high-frequency terminal/log events to avoid pushing streaming bytes through the query cache.

Process commands should use operation IDs and return accepted/rejected results. The UI should reconcile against daemon events rather than treating a button click as final state. On reconnect, fetch a complete runtime snapshot before applying subsequent sequenced events.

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
2. Monorepo/workspace layout before adding the daemon; the current repository is a single package.
3. Native directory picker mechanism.
4. Local authentication/key distribution and daemon endpoint discovery.
5. PTY library and terminal emulator, including licensing and accessibility fallback.
6. Windows process-tree and port-inspection implementation, including elevation behavior.
7. PostgreSQL distribution/configuration for a local-first product and Prisma migration workflow.
8. Runtime protocol schema/versioning library and validation dependency.
9. Log retention, terminal scrollback limits, and restart recovery expectations.
