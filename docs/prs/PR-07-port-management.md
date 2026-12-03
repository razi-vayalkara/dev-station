# PR-07: Port management

## Objective and dependency

Implement real local Windows TCP/UDP listener inspection, verified ownership, a dedicated Ports page, and an explicit inspect-confirm-terminate workflow. This branch is stacked on `feat/service-process-controls` at `32562087864a7f2ee336bcd03d360698dd1d629c`; it does not begin PR-08 logging or terminal work.

## Existing architecture findings

The Hono daemon owns service processes through the PR-06 x64 .NET Framework Job Object supervisor. Its in-memory runtime registry retains execution generations after a root exits while descendants remain. Next.js exposes only fixed server-side gateways with exact loopback Host checks, same-origin validation, CSRF proof for mutations, server-only daemon credentials, response validation, deadlines, and `no-store`. The current port preflight is an advisory IPv4 bind probe. `/ports` and the global Kill Port dialog are placeholders. TanStack Query already owns browser server state.

## Windows inspection strategy

Use a small source-controlled x64 C# helper built by the existing .NET Framework compiler workflow. It calls `GetExtendedTcpTable` with `TCP_TABLE_OWNER_PID_LISTENER` and `GetExtendedUdpTable` with `UDP_TABLE_OWNER_PID`, separately for `AF_INET` and `AF_INET6`. This provides structured endpoint rows and owning PIDs without localized text parsing, PowerShell policy dependencies, or administrator privileges. TCP rows are accepted only from the listener table and with the documented LISTEN state; UDP rows are represented as bound endpoints rather than connections.

`Get-NetTCPConnection`/`Get-NetUDPEndpoint` were rejected because starting PowerShell per inspection is slower and its object serialization and availability add another runtime dependency. `netstat` parsing was rejected because output is textual/localization-sensitive. Node socket probing cannot enumerate UDP, IPv6, bindings, or owning PIDs. No npm dependency or downloaded executable is required.

The helper emits a bounded machine protocol with addresses, IPv6 scope, ports, PIDs, process creation FILETIME, image metadata, and session where verified. The daemon keeps executable paths private, sorts deterministically, and caps the published inventory at 4,096 endpoints. Incomplete inventories do not issue confirmation IDs. Enumeration errors have their own failure state.

API references: [IP Helper TCP inventory](https://learn.microsoft.com/en-us/windows/win32/api/iphlpapi/nf-iphlpapi-getextendedtcptable), [IP Helper UDP inventory](https://learn.microsoft.com/en-us/windows/win32/api/iphlpapi/nf-iphlpapi-getextendedudptable), [Job membership](https://learn.microsoft.com/en-us/windows/win32/api/jobapi/nf-jobapi-isprocessinjob), and [critical process status](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-isprocesscritical).

Microsoft documents the owner-PID IP Helper tables as diagnostic endpoint inventories, not a capability handle. Therefore destructive use additionally holds a process handle, verifies its creation time, re-enumerates the exact endpoint immediately before termination, waits on that same handle after `TerminateProcess`, and reinspects afterward. This substantially protects against PID reuse and stale UI state but cannot guarantee that another process will not bind immediately afterward.

## Managed ownership

Extend the existing single-execution supervisor protocol with bounded membership queries. The supervisor opens the candidate process with query-only rights and calls `IsProcessInJob` against its live unnamed Job Object. The daemon asks each active generation and classifies a listener as managed only after one supervisor proves membership. This covers roots, descendants, and descendants retained after root exit. A membership error remains unresolved; configured ports, executable names, and parent-PID guesses are never proof. Managed termination reacquires the existing service lifecycle lock, verifies the execution generation and membership, and calls the existing complete-job Stop path. There is no PID fallback.

## Ownership and protected-process policy

Ownership values are `MANAGED`, `EXTERNAL`, `PROTECTED`, and `UNKNOWN`. Protected identities include the daemon, the owners of the configured DevStation daemon and web listeners across all of their endpoints, the native helpers, PostgreSQL, session-zero service processes, and Windows infrastructure images. The native policy requires a successful non-critical check and matching Windows user SID, session, integrity, and elevation. Inaccessible or incomplete identities are ineligible. Set `DEVSTATION_WEB_PORT` to the actual Next.js port when it differs from 7700. This configured-port mapping conservatively protects any process that owns a visible bind on that numeric port.

## Inspection, confirmation, and termination

The port manager separates OS collection, classification, confirmation storage, and termination. `GET /ports` returns the bounded inventory. `GET /ports/inspect/:port` reports matching TCP and UDP endpoints and creates opaque, single-use confirmation IDs for eligible selections. The browser groups endpoints by identity and requires an explicit selection when multiple owners appear. Confirmations bind protocol, family, address, scope, port, PID, process creation time, and managed execution generation. Confirmations expire after 30 seconds. The daemon rejects parallel stops against the same verified process or managed generation and caps simultaneous stops.

`POST /ports/terminate` accepts only an opaque confirmation identifier. It rejects forged, expired, reused, changed-owner, changed-identity, protected, unknown, and ambiguous requests with stable error codes. Duplicate confirmation requests are serialized and destructive operations are never retried automatically.

For a managed owner, termination stops the complete current execution through `ProcessManager`, verifies job emptiness through the existing supervisor completion contract, then reinspects. For an external owner, the native helper requests only query, terminate, and synchronize rights; holds the verified handle; compares creation FILETIME; verifies the exact endpoint; calls forced process termination; waits; then the daemon reinspects. It does not kill a tree or claim graceful shutdown. Results distinguish process termination, selected-listener disappearance, and replacement rebinding.

## API contracts and gateway security

Shared Zod contracts define protocol/family, process identity, ownership, eligibility, listener, inventory/inspection, termination input, and verified result. Daemon routes remain behind existing bearer authentication, exact Host enforcement, Origin rejection, body limit, timeout, and `no-store` middleware. Fixed Next.js routes map only inventory, validated numeric-port inspection, and termination; mutations require same-origin Host/Origin checks, `X-DevStation-CSRF: 1`, JSON validation, and the server-only daemon token. Browser-provided routes, PIDs, process identities, commands, and headers are never forwarded.

## Frontend

The Ports page uses TanStack Query with manual refresh and conservative stale time. It shows last inspection time, listener/unique-port/process counts, search, protocol and ownership filters, responsive endpoint records, partial/error/disconnected/empty/no-match states, and eligible actions. Ports, PIDs, addresses, and paths use the mono font.

The navbar Kill Port dialog validates `1..65535`, inspects without side effects, groups multiple endpoints by verified owner, requires explicit selection where needed, explains managed whole-execution versus external forced-process consequences, and uses a separate destructive confirmation. Editing the port invalidates the prior inspection. Protected/unknown entries show reasons without an override. Success and ambiguity are followed by fresh inspection and query invalidation.

Service cards link configured ports to `/ports?port=...`. The preflight preserves the existing service reservation and IPv4 loopback bind probe, then uses native inventory to add TCP owner details when a bind fails and a matching IPv4 listener is available. UDP and unrelated interface or family matches are not proof of a conflict.

## Proposed files and implementation sequence

1. Add `lib/contracts/ports.ts`.
2. Add `daemon/windows/PortManager.cs` and extend the reproducible native build script.
3. Extend `JobSupervisor.cs` and the process adapter/manager for membership and generation-safe managed stop.
4. Add `daemon/src/ports/` adapters, policy, confirmation store, and manager; register fixed daemon routes.
5. Add daemon client, secure gateway, and fixed App Router endpoints.
6. Replace the Ports page/dialog placeholders and add service-card navigation.
7. Integrate advisory conflict inspection without automatic action.
8. Add deterministic unit, route, gateway, native integration, and rendered-browser verification.
9. Update architecture/daemon documentation with actual results and limitations.

## Testing strategy and acceptance criteria

Unit tests inject listener/process/ownership adapters and cover TCP/UDP, IPv4/IPv6, wildcard/loopback, shared numeric ports, sorting, truncation/failure, process disappearance, managed root/descendant/generation ownership, protection, identity loss, expiration/reuse/forgery, changed endpoint/identity, concurrency, and replacement listeners. Route/gateway tests cover authentication, Host, Origin, CSRF, methods, schemas, sanitized failures, and token non-disclosure. Windows integration fixtures cover TCP, UDP, IPv4/IPv6 where supported, managed descendants, external termination, stale confirmation, multiple owners, and protection, cleaning only fixture-owned resources. Production typechecks, lint, builds, supervisor/helper builds, Prisma checks, existing tests, browser verification, whitespace, and cleanup are reported as run rather than presumed.

Acceptance requires actual listener data, authoritative managed membership, conservative protection, single-use identity-bound confirmation, no arbitrary PID path, verified termination, functional Ports UI/dialog, unchanged daemon/gateway trust boundaries, no leaked secrets, and a clean test-fixture cleanup. PR-07 is not ready if process identity, protected-process enforcement, or stale termination safety is unresolved.

## Out of scope

Remote scanning/process management, arbitrary PID killing, privilege elevation, shell execution, firewall/packet features, automatic conflict killing/reassignment/restart, a general task manager, CPU/memory dashboards, persistent or real-time logs, WebSockets, terminals/PTYs, Windows startup, Git/Docker management, and PR-08 are excluded.

## Implementation and verification results

The branch was clean at the verified remote parent commit after fetch. GitHub search could not access the parent pull request. The implementation uses the existing x64 compiler and npm dependencies. It adds no migration or persistence state. All changes are unstaged.

| Test suite | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Daemon, gateway, and Windows integration | 89 | 0 | 0 |
| Persistence and configuration unit tests | 14 | 0 | 0 |
| PostgreSQL integration | 13 | 0 | 0 |
| **Total** | **116** | **0** | **0** |

The Windows suite exercised real TCP and UDP on IPv4 and IPv6 loopback, native Job membership after root exit, a managed restart invalidating a previous confirmation, external forced stop, and an actual stale confirmation against a replacement fixture. Injected tests covered empty versus failed and partial inventory, multi-protocol ownership, protection across a process's endpoints, confirmation expiry and reuse, duplicate stops, and replacement reporting. API tests covered direct daemon credentials, origin, wrong web Host port, accepted methods, strict confirmation bodies, fixed upstream routing, CSRF, and sanitized error handling.

Passed Next.js and daemon production builds, both native builds, frontend and daemon TypeScript, ESLint, Prisma Client generation, schema validation, migration status for both databases, database connectivity, and Git whitespace checks. Existing Prisma advisories and the bounded-but-uncancelled Prisma readiness probe remain documented in earlier PRs. The native outputs are ignored build artifacts.

An initial Edge run inside the command sandbox could not initialize DevTools. The final sandbox-enabled Edge run outside the command sandbox passed against the compiled runtimes. It verified the dashboard, managed descendant and external stop paths, cancellation, actual process exit and port release, frontend and daemon protection, IPv4 and IPv6 rendering, multi-owner selection, unrelated fixture preservation, search and filters, refresh, empty and invalid port handling, theme switching, keyboard focus, layouts at 320/768/1440 px, and same-page daemon recovery. DevTools detected zero browser console errors, unhandled exceptions, and daemon token exposures. Enumeration failure was tested through an injected adapter and gateway response. The browser run did not inject a native enumeration failure or attempt to terminate real Windows infrastructure.

The Windows and browser runners checked owned fixture exits and selected endpoint release. Their cleanup removed the fixture registrations and temporary directories. A separate query found zero projects in `devstation_test`. The branch remains at the fetched parent commit with 19 modified and 14 new files, all unstaged. PR-07 is ready for review on `feat/port-management`.

### File inventory

- Native and daemon: `daemon/windows/PortManager.cs`, `daemon/windows/JobSupervisor.cs`, `daemon/src/ports/{manager,native}.ts`, `daemon/src/routes/ports.ts`, `daemon/src/app.ts`, `daemon/src/config/environment.ts`, `daemon/src/process/{adapter,errors,manager,port,registry}.ts`, and `scripts/build-windows-supervisor.mjs`.
- Contracts and gateways: `lib/contracts/ports.ts`, `lib/daemon/{client,port-gateway,server}.ts`, `lib/ports/browser-client.ts`, and the fixed handlers under `app/api/ports/`.
- UI: `app/ports/page.tsx`, `components/ports/{kill-port-dialog,ports-dashboard}.tsx`, and `components/services/services-section.tsx`.
- Tests and documentation: `tests/daemon/{port-gateway,port-manager,process-manager}.test.ts`, `scripts/verify-process-browser.mjs`, `.env.example`, `docs/ARCHITECTURE.md`, `docs/DAEMON.md`, and this document.

Windows listener tables are successive snapshots. Socket owners can change between system calls, and Windows exposes endpoint bind observations separately from process handles. A verified exit and a reported release describe different observations. The feature relies on documented APIs and conservatively denies access where identity, criticality, ownership, or the required process rights cannot be established. PR-08 should keep ordered service logs keyed to execution generation and maintain the existing daemon-only process/output boundary.
