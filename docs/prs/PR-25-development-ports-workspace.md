# PR-25 Development Ports Workspace

## Starting point

The repository is at `E:/DEV/devstation/next` on `feat/development-ports-workspace`. HEAD, the local parent and its remote-tracking ref resolve to `171bad3198dd7bdff40e42d5de2c472b1d822686`. The worktree and index started clean. A read-only query to GitHub confirmed the live parent at the same commit. The recorded baseline is 265 tests, including 36 discovery tests.

## Architecture and verification plan

The native helper enumerates TCP LISTEN and UDP bound endpoints via the IPv4 and IPv6 IP Helper tables. It checks process image, session, creation time and local-user boundaries with bounded native calls. The process manager resolves a root or descendant using the same live Job Object and creation-time verification. Configured service ports support conflict checks. The termination flow continues to issue and consume endpoint-bound confirmations against the full inventory.

The shell already owns the navigation rail, contextual sidebar, drawer and integrated terminal. Ordinary maximize hides route content. The Ports presentation keeps a compact header above the existing workspace and pins Service Logs to the selected managed execution. Verification covers classification, ownership and output using test-owned Windows processes, the existing termination suite and both Edge startup modes.

## Classification and security

The running list requires a verified process creation time and native boundary checks. The daemon first excludes Windows and DevStation infrastructure. A managed listener belongs to a verified active Job Object execution, including a surviving descendant after the root exits. The registered project and service names are taken from that execution. The port itself provides no ownership evidence. Relevant managed TCP and UDP endpoints both appear.

External recognition currently supports verified `python.exe` or `python3.exe` running `-I -m http.server <port> --bind <address>` in that argument order. The accepted bind addresses are `127.0.0.1`, `::1`, `0.0.0.0` and `::`. The reported TCP endpoint must match the explicit bind address and port. Wildcards map to the same-family loopback destination. Isolation avoids ordinary module shadowing from the working directory and environment. Other Python forms, TLS/CGI options, runtime names alone, unrecognized servers, terminal output and arbitrary HTTP protocols are outside this classifier. There are no network probes. Classification describes the visible Windows executable and invocation, which is also the limit of that evidence. See the [Python standard library documentation](https://docs.python.org/3.14/library/http.server.html).

The helper queries command lines only for eligible named Python images, caps calls at 64 unique processes and each query at 8 KiB, and parses locally with the Windows argument parser. Unsupported APIs, access denial and process exit omit the evidence. The command-line check returns only a loopback host marker. Full command lines, arguments and environment values never reach the daemon response or logs. Native inventory already caps rows at 8,192 and subprocess output at 4 MiB, with a three-second deadline. The manager caps browser candidates at 4,096 and batches Job Object queries eight verified identities at a time within the existing soft time budget. The adapter also checks endpoint address family, creation-time syntax, and the HTTP marker against the matching verified TCP endpoint. The name, IDs, local endpoint fields and optional loopback HTTP URL are validated using the shared allowlisted contract. The gateway caps the development response at 8 MiB before JSON parsing and rejects browser URLs with the wrong port or address family.

## Selection and presentation

The selection hash covers numeric port, PID, creation time and managed execution. Per-endpoint hashes also cover transport, family, address and scope. An owner can appear once per numeric port with multiple endpoints. Same-port owners stay distinct. An explicit `/ports?port=N` lookup resolves fresh candidates, pins a sole unambiguous verified selection in the address bar, and offers a chooser if there are multiple owners. Unknown and protected candidates can be inspected through Details. The PR-24 source contains no service caller for Inspect Port, so the existing numeric deep-link contract remains the compatibility entry point.

A single visible-tab TanStack query refreshes the running sidebar every five seconds, with focus and reconnect refetches. Explicit numeric inspection uses one additional scoped query. Running and explicit requests share one in-flight native scan and one ownership classification. The completed result has a running list and a numeric-port index, so explicit lookups reuse the same identity evidence. Each batch admits up to eight ownership checks. The ownership budget stops new batches after 900 ms, and each in-flight supervisor membership request has a 750 ms timeout. One disconnected HTTP caller leaves the shared scan available to other callers. The native helper and gateway retain their own deadlines. Errors clear confirmed live rows, and a selected observation is held in memory for that visit. A truncated native scan or unresolved verified ownership marks the running list incomplete. Explicit inspection can still show unknown ownership as read-only details. A vanished selection keeps its compact header and retained execution output while the new owner requires an explicit selection. Reloading a vanished identity shows an unavailable selection.

The existing terminal and log components follow scoped panel state while a selected port has captured output. The compact header stays outside the maximized panel's flex allocation. The log snapshot and SSE subscription are scoped to the selected execution, including retained history. The shared viewer still handles replay, search, copy, pause, wrapping and all prior controls. Switching execution unmounts the previous stream. The log gateway checks the returned project, service and pinned execution before forwarding snapshots. The browser verifier held an older numeric inventory response while selecting a newer listener and verified that the URL, header and captured output stayed on the newer selection. View logs reopens the pinned panel after collapse. Terminal sessions retain their existing native ownership and selected session ID. External listeners show Logs unavailable. Browser and copy-address actions require a live selection. View service is available for verified registered ownership.

The Ports-only Kill port ghost action can prefill the active port. The existing dialog remains editable and obtains fresh inspection and confirmation before the operable owner is selected. The 30-second confirmation lifetime, single-use token consumption, endpoint and creation-time binding, managed lifecycle locking, Job Object stop, external handle checks and fresh post-stop inventory all remain in place.

## Verification and measurements

The final automated run passed 235 daemon tests, 22 persistence unit tests and 14 PostgreSQL integration tests. The total was 271 passed, zero failed and zero skipped, including all 36 discovery tests. The Windows process-manager tests verified root and surviving descendant listeners, executed a restart on the same numeric port, checked the replacement identity, replayed the original captured stdout and exercised confirmation-bound stop. The native tests also exercised external process termination, PID changes, TCP/UDP and IPv4/IPv6. The live Job fixture now keeps the root alive until membership is checked, then releases it and checks the surviving descendant. A slow ownership fixture submits 24 overlapping numeric requests across two ports and confirms one scan, one set of ownership checks, conservative handling of unresolved ownership, and recovery on the next scan.

An isolated live Windows run recognized Python's real loopback HTTP listener, excluded an unrelated Node listener on port 8080 and a protected internal-port owner, and returned a distinct identity after replacement on the same port. Windows denied the test bind on port 3000, which remains covered by a fixture test. Twelve successive development inventory scans with those live processes took 146.7–174.6 ms, with a 159.2 ms median. This measures daemon-side native inventory and projection on the verification machine before the final hardening. Final headed requests with two managed listeners measured 169.7 ms in production and 172.0 ms in development end to end through the gateway. These are observations for the fixture workload.

Frontend TypeScript, daemon TypeScript, ESLint, browser-verifier syntax checks, the frontend and daemon production builds, the Windows helpers, Prisma schema validation, and Git whitespace validation passed. Both PostgreSQL databases were current on all four migrations. No dependency, lockfile or migration changes were made. `cross-spawn` still resolves to 7.1.2. The prior dependency audit record still applies. A new dependency audit was outside this run.

## Browser verification

Headed Edge passed the full workflow against both the development server and the production build. The verifier exercised local search, no-selection state, execution-pinned captured output, browser history and reload, Port Details, ordinary and Ports-specific maximize, service navigation, terminal session continuity, the Ports-only ghost action, safe confirmation for managed and external fixtures, numeric inspection, listener replacement, and daemon disconnect and recovery. It opened a new browser tab at the verified fixture endpoint. The copy check captured the exact argument to the browser Clipboard API and checked visible confirmation. Host clipboard readback timed out in the initial runs.

Initial sandboxed headless Edge timed out at DevTools initialization. The final isolated headless retry passed `Page.enable`, started the production application and loaded the verified listener inventory, then timed out waiting for simulated numeric input to filter the list. The same input assertion passed in headed Edge. The final source retained the Clipboard API invocation and UI feedback check. Repeating native clipboard writes on the shared Windows desktop would have changed user clipboard contents. Representative screenshots for development and production are in the workspace's `verification/ports-screenshots` directory.

## Responsive measurements

Headed Edge completed 42 layout checks in development and 42 in production across Light, Dark and System with managed and external selections. The primary rail measured 56 px throughout. The sidebar was inline at 256 px from the 1024 px breakpoint and used the existing drawer below it. The selected header stayed visible, the managed log panel touched its lower edge and filled all remaining workspace height, and horizontal document overflow measured zero. External selections had the same header height and showed the unavailable-output message.

Dark theme measurements for the managed fixture matched in both modes.

| Viewport    | Header (px) | Managed logs (px) | Inline sidebar (px) |
| ----------- | ----------: | ----------------: | ------------------: |
| 320 × 500   |       120.8 |             274.4 |                   0 |
| 375 × 667   |       120.8 |             461.6 |                   0 |
| 768 × 600   |        92.8 |             422.4 |                   0 |
| 1023 × 768  |        92.8 |             590.4 |                   0 |
| 1024 × 768  |        92.8 |             590.4 |                 256 |
| 1440 × 900  |        92.8 |             722.4 |                 256 |
| 1920 × 1080 |        92.8 |             902.4 |                 256 |

## Formatting and cleanup

Changed-file Prettier validation flagged five inherited formatting baselines. The approved parent reproduces the warnings in `components/ports/kill-port-dialog.tsx`, `daemon/src/logs/manager.ts`, `docs/DAEMON.md`, `lib/services/log-browser-client.ts` and `tests/daemon/log-manager.test.ts`. None of the remaining Prettier violations intersects changed lines.

The verifiers stopped their fixtures and removed their recorded registrations, temporary browser profiles and isolated Next.js build directories. The test database returned to zero projects, services and environment variable rows. The development database retained its one project and one service. The generated TypeScript include paths were removed. The four screenshots are retained as verification artifacts.

Final review began on `feat/development-ports-workspace` with an empty index. The approved direct parent and live parent were `171bad3198dd7bdff40e42d5de2c472b1d822686`. The reviewed implementation is confined to the paths below.

## Changed files

```text
 M app/ports/page.tsx
 M components/app-shell/app-shell.tsx
 M components/app-shell/main-workspace-header.tsx
 M components/ports/kill-port-dialog.tsx
 D components/ports/ports-dashboard.tsx
 M components/services/service-log-viewer.tsx
 M components/services/service-logs-workspace.tsx
 M components/terminals/integrated-terminal-panel.tsx
 M components/terminals/terminal-panel-provider.tsx
 M daemon/src/logs/manager.ts
 M daemon/src/ports/manager.ts
 M daemon/src/ports/native.ts
 M daemon/src/routes/logs.ts
 M daemon/src/routes/ports.ts
 M daemon/windows/PortManager.cs
 M docs/ARCHITECTURE.md
 M docs/DAEMON.md
 M docs/DESIGN_SYSTEM.md
 M docs/IMPLEMENTATION_TIMELINE.md
 M docs/PRODUCT_SPECIFICATION.md
 M lib/contracts/logs.ts
 M lib/contracts/ports.ts
 M lib/daemon/client.ts
 M lib/daemon/log-gateway.ts
 M lib/daemon/port-gateway.ts
 M lib/ports/browser-client.ts
 M lib/preferences.ts
 M lib/services/log-browser-client.ts
 M scripts/verify-process-browser.mjs
 M scripts/verify-shell-browser.mjs
 M tests/daemon/application-shell-layout.test.ts
 M tests/daemon/log-manager.test.ts
 M tests/daemon/port-gateway.test.ts
 M tests/daemon/port-manager.test.ts
 M tests/daemon/process-manager.test.ts
 M tests/daemon/terminal-panel-presentation.test.ts
?? app/api/ports/development/[port]/route.ts
?? app/api/ports/development/route.ts
?? components/ports/ports-workspace-provider.tsx
?? components/ports/ports-workspace.tsx
?? docs/prs/PR-25-development-ports-workspace.md
```
