# PR-03 Daemon Foundation

## Objective and dependency

Establish an independently executable Node.js daemon for DevStation, an authenticated loopback-only HTTP boundary, shared runtime-validated contracts, a fixed Next.js gateway, and a real global daemon connection indicator. This branch is `feat/daemon-foundation`, created from the unmerged `feat/persistence-foundation` parent at commit `a55766f`.

PR-03 does not add process execution, filesystem access, WebSockets, port operations, project APIs, or terminal behavior. Those remain in later stacked phases.

## Existing architecture findings

- The repository is one npm package using Next.js 16.4.6, React 19.3.1, strict TypeScript, ESM, and the App Router. It is not a monorepo or npm workspace.
- `lib/persistence/` is framework-independent and already provides a lazy process-scoped Prisma 7.10.1 client. `lib/server/database.ts` is the Next.js-only boundary.
- The browser shell is server-rendered except for focused interactive components. The status bar is currently static and says `Daemon not configured`.
- There is no API, daemon, shared transport contract, query provider, or daemon environment configuration.
- Next.js route handlers are public HTTP endpoints and are uncached by default. The installed Next.js guidance recommends keeping internal systems behind route handlers and preventing server-only modules from entering client bundles.
- Node.js 22.23.3 and npm 10.9.9 are installed. Local ports 7700 and 7701 were free during planning. The ignored `.env` contains database URLs but no daemon settings.

## Daemon architecture

The daemon remains inside the existing package under `daemon/src/`; introducing a workspace would add structure without a second independently versioned package. Application construction is separate from startup:

- `app.ts` creates a Hono application from injected dependencies and contains no listener startup.
- configuration, security middleware, routes, database readiness, and lifecycle behavior are small focused modules.
- `index.ts` loads local environment values and starts the daemon.
- lifecycle code owns the Node HTTP server, signal handlers, idempotent shutdown, HTTP cleanup, and Prisma cleanup.
- daemon code imports no Next.js module.

The daemon build uses a dedicated strict TypeScript configuration and emits executable ESM JavaScript to `dist/`. The existing generated Prisma client is included in the compiled dependency graph. Production verification must run the emitted entry point with `node`, not `tsx`.

## Runtime and dependency decisions

- Hono provides the Fetch-style application and testable request handling.
- `@hono/node-server` adapts the Hono app to Node's HTTP server and returns the underlying server for explicit cleanup.
- Zod defines runtime schemas and inferred TypeScript contracts shared by daemon, gateway, and browser client.
- TanStack React Query owns polling, cancellation, bounded retry behavior, and focus/reconnect refetching for live daemon state.
- Existing `dotenv`, `tsx`, Prisma, PostgreSQL adapter, Node test runner, React, and Lucide packages are reused.
- No WebSocket, PTY, global client-state, process-management, or CORS package is introduced.

Versions are selected from current stable npm metadata and checked against Node 22 and React 19 before installation.

## HTTP transport architecture

The daemon serves only these version-foundation routes:

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/health/live` | Process responsiveness; independent of PostgreSQL |
| `GET` | `/health/ready` | Bounded PostgreSQL readiness check |
| `GET` | `/system/info` | Safe daemon version, platform, and uptime |

All other routes return a stable error envelope. Known routes reject unsupported methods. The Next.js application exposes one fixed same-origin route, `GET /api/daemon/status`, which performs approved liveness/readiness calls. It is not an arbitrary proxy and forwards neither browser headers nor caller-selected URLs.

Live responses use `Cache-Control: no-store`. Daemon and gateway fetches are bounded by timeouts. Request bodies are size-limited even though the foundation endpoints are GET-only, establishing a safe default for later routes.

## Authentication and security design

- The daemon binds only to validated loopback addresses. The default is `127.0.0.1:7701`.
- Every daemon route, including health, requires `Authorization: Bearer <token>`.
- Tokens must be high-entropy base64url secrets and are compared through fixed-length cryptographic digests with `timingSafeEqual`.
- The daemon validates the exact expected `Host`, rejects requests carrying an `Origin`, emits no permissive CORS headers, and returns sanitized errors without stack traces.
- A repository script generates a 32-byte base64url token using Node cryptography. No default token exists.
- The browser never receives the daemon token. Only a server-only gateway client reads it.
- The gateway exposes a fixed read-only operation, validates a supplied browser `Origin` against its own origin, constructs its own upstream headers, applies abort timeouts, validates upstream payloads, and sanitizes upstream failures.
- This phase trusts processes able to read the local secret and the same local user account. Secret file ACL automation and packaged bootstrap/session exchange remain packaging work.

## Environment configuration

| Variable | Required | Rule |
| --- | --- | --- |
| `DAEMON_HOST` | No | Defaults to `127.0.0.1`; loopback only |
| `DAEMON_PORT` | No | Defaults to `7701`; integer 1-65535 |
| `DAEMON_AUTH_TOKEN` | Yes | High-entropy base64url secret; never public or logged |
| `DAEMON_URL` | Yes | Absolute `http:` loopback URL whose host/port match daemon configuration |
| `DATABASE_URL` | Yes for daemon readiness | Existing validated `devstation` PostgreSQL URL |

Next.js automatically loads the root `.env`; the independent daemon loads the same ignored root `.env` through the existing `dotenv` package. `.env.example` contains placeholders only. No secret uses a `NEXT_PUBLIC_` prefix.

## API contracts

Shared contracts live under `lib/contracts/` and define Zod schemas plus inferred types for:

- `{ ok: true, data }` success envelopes;
- `{ ok: false, error: { code, message, details? } }` error envelopes;
- liveness, readiness, system information, and browser-facing connection status;
- stable error codes without phase or PR identifiers.

The typed daemon client validates response bodies rather than trusting upstream JSON. Structured validation issues are permitted only where safe; secrets and internal exception details are never included.

## Database lifecycle management

The daemon reuses `lib/persistence/client.ts`. Readiness requests share one database probe and its 1.5-second response deadline. A failed or timed-out check returns `503` while liveness remains `200`. After a timeout, requests continue to receive that result until the underlying probe settles. The next readiness request then starts a fresh probe. Shutdown closes HTTP before disconnecting the process-scoped Prisma client. Startup performs no migrations or data writes.

## Proposed file paths

```text
daemon/src/
  app.ts
  index.ts
  config/environment.ts
  middleware/security.ts
  routes/health.ts
  routes/system.ts
  services/readiness.ts
  lifecycle/server.ts
app/api/daemon/status/route.ts
components/providers/query-provider.tsx
components/app-shell/daemon-status.tsx
lib/contracts/api.ts
lib/contracts/daemon.ts
lib/daemon/client.ts
lib/daemon/gateway.ts
scripts/generate-daemon-secret.ts
tests/daemon/
tsconfig.daemon.json
```

Exact grouping may be tightened during implementation; empty or speculative modules will not be retained.

## Implementation sequence

1. Create this plan and update the timeline wording to keep WebSockets out of PR-03.
2. Install only the four required runtime dependencies and add build/test scripts.
3. Add shared contracts and validated daemon/gateway configuration.
4. Implement security middleware, app factory, endpoints, readiness service, and lifecycle.
5. Implement the fixed Next.js gateway and typed browser client.
6. Add the stable Query Client provider and replace only the static daemon status item.
7. Add configuration, security, contract, health, gateway, and lifecycle tests.
8. Build and run both runtimes, exercise healthy and failure states, and update this document with actual results.

## Testing strategy

- Node test runner through `tsx --test` for fast unit and HTTP contract tests.
- Hono's in-memory request path for route, middleware, authentication, host/origin, envelope, and method tests.
- Injected readiness dependencies for deterministic available, unavailable, and timeout cases without stopping PostgreSQL.
- Isolated OS-assigned ports for lifecycle startup, conflict, shutdown, and repeated-shutdown tests.
- Fixed-client/gateway tests for allowlisted routing, origin checks, timeouts, upstream validation, and error sanitization.
- Existing persistence unit/integration suites remain unchanged and run against `devstation_test` where writes occur.
- Production daemon output is started with Node for a real HTTP smoke test. Next.js is built and browser-checked with the daemon running and stopped.

## Acceptance criteria

- The daemon starts independently, listens only on configured loopback, and shuts down safely.
- Missing/invalid configuration fails before listening and never logs secrets.
- Unauthorized, cross-origin, and unexpected-host daemon requests fail with stable sanitized envelopes.
- Liveness is independent of PostgreSQL; readiness is bounded and reports dependency failure with `503`.
- The browser calls only the same-origin fixed gateway and receives no daemon credential.
- The status bar truthfully displays Not configured, Connecting, Connected, Degraded, or Disconnected, with accessible text and manual retry.
- Existing theme, shell, routes, persistence behavior, lint, typecheck, and production build remain green.
- The compiled daemon starts with Node and generated Prisma code is available.

## Out of scope

Project/service CRUD, filesystem browsing or selection, process execution/control, port inspection/termination, WebSockets, logs, PowerShell, terminals, Windows service installation, automatic startup, Git/Docker operations, database schema changes, and all PR-04 work are excluded.

## Implementation results

### Repository and branch verification

- Verified root `E:\DEV\devstation\next`, remote `origin` at `razi-vayalkara/dev-station`, and a clean starting worktree on `feat/persistence-foundation` at `a55766f`.
- Fetched and pruned `origin`; the parent branch and local head matched. `origin/feat/persistence-foundation` was not an ancestor of `origin/main`.
- GitHub pull refs showed PR #2 head at `a55766f` and GitHub advertised its merge ref. GitHub CLI was unavailable and the connected GitHub app had no access to the private repository, so the exact open/closed state and base metadata could not be queried directly; the supplied stacked-PR context, matching remote head, merge ref, and ancestry were consistent with the expected parent.
- Created local `feat/daemon-foundation` from exactly `origin/feat/persistence-foundation`. The local branch initially tracked the parent during implementation and verification.

### Implemented architecture and dependencies

- Kept the single npm package. Added the independent `daemon/src/index.ts` entry point, Hono app factory, configuration/security middleware, readiness service, and lifecycle controller.
- Added pinned runtime dependencies: Hono 4.13.23, `@hono/node-server` 2.1.11, Zod 4.6.7, and TanStack React Query 5.108.4. Each is compatible with the installed Node 22.23.3/React 19.3.1 baseline.
- Added a dedicated NodeNext build with TypeScript 5.9 relative-import rewriting. The build regenerates Prisma Client, includes its source dependency graph in the emitted daemon, and runs through Node without `tsx`.
- Reused the existing process-scoped Prisma client. Added an idempotent disconnect function and changed reusable persistence imports to explicit TypeScript source extensions so both Turbopack and the Node build resolve the same implementation.

### Configuration and security

- Final defaults are `127.0.0.1`, daemon port `7701`, and Next.js port `7700`. Both ports were free at planning time.
- `DAEMON_AUTH_TOKEN` and `DAEMON_URL` are required; host and port have safe defaults. URL, port, host, credential shape, and loopback binding are validated before listener startup.
- `npm.cmd run daemon:secret` uses `randomBytes(32)` and base64url output. `.env.example` contains placeholders only; integration verification used ephemeral generated tokens without changing the user's ignored `.env`.
- All daemon routes validate exact Host, reject Origin-bearing browser requests, require Bearer authentication, compare fixed-length SHA-256 token digests with `timingSafeEqual`, limit bodies and request time, add secure/no-store headers, and sanitize errors.
- The fixed Next.js gateway accepts no target or query selector, validates supplied browser Origin, constructs its own minimal upstream headers, applies a deadline, validates upstream Zod contracts, and never serializes the daemon credential.
- npm audit reports three high-severity entries for one inherited advisory, [GHSA-7589-6fvf-x4pw / CVE-2026-121707](https://github.com/advisories/GHSA-7589-6fvf-x4pw). The installed path is `prisma@7.10.1` (CLI) → `@prisma/config@7.10.1` → `effect@3.20.0`. The advisory covers Effect through 3.22.0 and is rated CVSS 4.0 8.7. The two Prisma entries reflect dependency propagation.
- The affected chain is used by Prisma CLI tooling for development, CI, migrations, and client generation at build time. The daemon imports the generated Prisma client and PostgreSQL adapter. Review found no path from the compiled daemon or Next.js production route traces into the affected config/schema code. `npm audit --omit=dev` still reports the chain, so package classification alone is insufficient to establish runtime reachability.
- Effect 3.22.1 fixes the advisory, but `@prisma/config@7.10.1` pins Effect 3.20.0. Registry metadata showed no later stable Prisma 7 release. The current Prisma 8 release candidate also declares Effect 3.20.0 through its config package. npm proposes Prisma 6.12.0, which is outside the project’s supported version. Residual denial-of-service risk remains wherever tooling invokes the affected schema with untrusted input. Reassess during runtime hardening when Prisma publishes a compatible updated dependency.

### Endpoints, contracts, and persistence

- `GET /health/live`: authenticated process liveness and daemon version, independent of PostgreSQL.
- `GET /health/ready`: authenticated bounded database probe; `503 DATABASE_UNAVAILABLE` on query failure or deadline.
- `GET /system/info`: authenticated daemon version, Node platform, and rounded process uptime only.
- Shared Zod contracts implement success/error envelopes, stable uppercase error codes, response validation, safe validation detail shape, and browser-facing connection states.
- No schema, migration, or application data was changed. Startup performs no migration or write. The failure-state integration changed only the daemon process's test-controlled connection port and did not stop PostgreSQL.

### Lifecycle and frontend behavior

- Startup returns only after the loopback listener is active and reports `EADDRINUSE` without killing another process. HTTP runtime errors have a sanitized reporting hook.
- SIGINT/SIGTERM share an idempotent shutdown path. HTTP close is bounded, remaining connections can be closed after the grace period, and Prisma disconnect runs once.
- The app now has one stable TanStack Query client under the existing theme provider. Status fetches receive an AbortSignal, use bounded retry, poll at controlled state-dependent intervals, and refetch on focus/reconnect.
- The original status-bar layout is preserved. Its daemon item now renders real Not configured, Connecting, Connected, Degraded, or Disconnected state with Lucide icons, accessible live text/tooltips, and a manual retry for degraded/disconnected state.

### Created files

- `daemon/src/{app,index}.ts`
- `daemon/src/config/environment.ts`
- `daemon/src/lifecycle/server.ts`
- `daemon/src/middleware/security.ts`
- `daemon/src/services/readiness.ts`
- `app/api/daemon/status/route.ts`
- `components/app-shell/daemon-status.tsx`
- `components/providers/query-provider.tsx`
- `lib/contracts/{api,daemon}.ts`
- `lib/daemon/{browser-client,client,gateway,server}.ts`
- `scripts/{generate-daemon-secret.ts,verify-daemon-browser.mjs}`
- `tests/daemon/{configuration,gateway,http,lifecycle}.test.ts`
- `tsconfig.daemon.json`
- `docs/DAEMON.md`
- `docs/prs/PR-03-daemon-foundation.md`

### Modified files

- `.env.example`, `.gitignore`, `package.json`, `package-lock.json`, and `tsconfig.json`
- `app/layout.tsx`
- `components/app-shell/status-bar.tsx`
- `lib/persistence/{client,projects}.ts`
- `docs/ARCHITECTURE.md`
- `docs/IMPLEMENTATION_TIMELINE.md`

### Final verification

- Prisma schema validation and client generation: passed with Prisma 7.10.1.
- Database connectivity verifier: passed against `devstation` with zero projects and services.
- Development and integration migration status: both databases have two migrations and are current.
- Persistence unit tests: 8/8 passed.
- PostgreSQL integration tests: 9/9 passed against `devstation_test`; fixtures were cleaned by the existing suite.
- Daemon/config/security/contract/gateway/lifecycle tests: 30/30 passed, including three new readiness regressions.
- Total automated Node tests: 47/47 passed.
- Next.js TypeScript validation and daemon-specific TypeScript validation: passed.
- ESLint: passed.
- Daemon production build: passed; emitted ESM starts with Node.
- Next.js production build: passed, including dynamic `/api/daemon/status` and all existing routes.
- Compiled daemon smoke: authenticated liveness `200`, unauthorized liveness `401`, Origin rejection `403`, real database readiness `200`, and safe Windows system metadata. The listener was gone after shutdown.
- Headless Chrome used one page with one top-level navigation. It observed Connecting, then Connected about 1.45 seconds after browser launch. The first stop and restart took 14.87 seconds to display Disconnected and 5.25 seconds to display Connected. The repeat took 15.03 and 5.26 seconds. Both cycles recovered through polling.
- A daemon configured with an unreachable PostgreSQL port produced Degraded in 15.15 seconds. Manual retry issued a status request in about 0.01 seconds. Restarting with the normal database configuration produced Connected in 10.10 seconds. The shared PostgreSQL service stayed running.
- Chrome observed exactly eight status requests, including the manual retry, with no overlap or extra polling loop. Poll gaps matched the 15-, 5-, and 10-second intervals. The full visible status sequence matched expectations, Chrome recorded zero console errors, and the token was absent from the DOM. Four existing routes returned 200, dark system theme applied, and the daemon listened on IPv4 loopback.
- Offline lockfile consistency check: passed. Online audit remains the pre-existing Prisma advisory described above.
- Git tracked-diff whitespace check and a source/docs trailing-whitespace scan: passed.

### Remaining limitations and readiness

- The original readiness implementation could start a fresh driver operation on every request after a timeout. The shared probe now caps outstanding database work at one operation per daemon app. The HTTP deadline does not cancel the driver operation. If the driver never settles, readiness stays degraded until process restart. Shutdown invokes Prisma disconnect once, and a permanently stalled driver's disconnect duration was not verified.
- Local `.env` secret provisioning and file ACLs are manual development steps. Packaged secure provisioning, rotation, and Windows service startup remain future distribution work.
- The Windows browser verification exercised IPv4 loopback. Final review found that the IPv6 host comparison rejects the bracketed hostname returned by URL parsing, so the documented setup uses IPv4.
- The browser database recovery check restarted the daemon with the healthy connection settings. Recovery without restart after a stalled probe settles is covered by an injected-probe regression test.
- WebSockets and every privileged operational capability remain out of scope.
- At the end of targeted verification, the working tree had 11 modified tracked files and 24 untracked implementation and documentation files. The index was empty and ports 7700 and 7701 had no listener. The parent branch tip at `a55766f` remained the merge base.

Subject to review of the unstaged diff and the documented pre-existing Prisma advisory, PR-03 is implementation-complete and ready for review against `feat/persistence-foundation`.
