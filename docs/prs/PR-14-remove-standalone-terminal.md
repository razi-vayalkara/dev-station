# PR-14: Remove standalone terminal page

## Objective

Remove the redundant standalone `/terminal` application page and make the integrated bottom workspace the only global terminal presentation. Preserve daemon-owned sessions, authenticated WebSocket transport, exclusive controlling attachments, project-root terminal creation, and contextual Service Logs.

## Starting point

- Branch: `refactor/remove-standalone-terminal`
- Parent branch: `feat/status-bar-terminal-access`
- Parent and starting commit: `dfd75826f2067085cfb5895a993b4026ec0b49eb`
- The starting worktree was clean and the parent was an ancestor of `HEAD`.
- Regression baseline: 201 automated tests.

## Existing route dependencies

| Consumer                  | Former dependency                                                          | Cleanup                                                                                     |
| ------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `app/terminal/page.tsx`   | Mounted `TerminalWorkspace` as a full route and supplied Terminal metadata | Remove the route file                                                                       |
| `IntegratedTerminalPanel` | Inspected `/terminal` and suppressed its Terminal surface                  | Remove pathname awareness; render whenever the controller is open                           |
| `MainScrollArea`          | Treated an open panel as unrendered on `/terminal`                         | Base maximize layout solely on controller state                                             |
| `StatusBar`               | Reported a disabled, page-current Terminal state on `/terminal`            | Use the same interactive toggle behavior on every supported page                            |
| `TerminalWorkspace`       | Carried `page` and `panel` header variants                                 | Keep only the integrated workspace header and controls                                      |
| Browser and source tests  | Navigated to or asserted special handling for `/terminal`                  | Assert standard not-found and exercise terminal lifecycles through the integrated workspace |

References under `/api/terminals`, `/api/terminals/connect`, daemon `/terminals` routes, terminal tickets, native helpers, contracts, and historical PR documentation are not standalone-page dependencies and remain unchanged.

## Implementation

- Removed `app/terminal/page.tsx`; no redirect or replacement route was introduced.
- Removed all `/terminal` pathname checks from shared presentation components.
- Simplified the status-bar Terminal control to reflect and toggle the integrated controller state only.
- Removed the unused full-page workspace variant, props, imports, and conditional toolbar rendering.
- Preserved the shared terminal workspace, session list, surface, toolbar, resize controls, and attachment lifecycle.
- Preserved contextual Service Logs and its single selected-service SSE subscription lifecycle.
- Preserved the 320 px open-lifecycle default, viewport clamping, maximize/restore, and independent list preferences.

## Runtime boundaries

This change does not modify dependencies, Prisma schema or migrations, daemon or native-helper source, terminal HTTP contracts, terminal WebSocket transport, SSE transport, authorization, or ownership checks. Exclusive controlling attachment remains daemon-enforced. Hiding the integrated workspace detaches its browser controller without terminating the native session.

## Verification

### Automated and build results

- Frontend TypeScript, daemon TypeScript, ESLint, changed-file Prettier, browser-script syntax, and Git whitespace validation passed.
- The complete regression finished with 202 passing tests: 171 daemon tests, 18 non-integration persistence tests, and 13 PostgreSQL integration tests. The baseline 201 increased by one route-removal/API-preservation test; no lifecycle coverage was deleted.
- The Next.js 16.4.6 production build compiled, type-checked, and generated 17 static pages without error.
- The generated application-page inventory is `/`, `/_not-found`, `/projects`, `/projects/new`, `/projects/[projectId]`, `/ports`, and `/settings`. `/terminal` is absent. Existing `/api/terminals`, `/api/terminals/[terminalId]`, and `/api/terminals/[terminalId]/attach` routes remain.
- Direct HTTP and visible-browser navigation to `/terminal` returned the standard 404 not-found response. No visible navbar or application link targets `/terminal`.

### Visible Edge results

The strengthened combined verifier passed in both production and development modes with visible Microsoft Edge. It used actual isolated PowerShell and managed-service processes rather than placeholder output and verified:

- status-bar Terminal-only open/toggle behavior, keyboard activation, 320 px reopen height, pointer and keyboard resizing, maximize/restore, and stationary navbar/status bar;
- native terminal command execution, project-root creation, session rename/selection, collapse/reopen and web-restart instance continuity, explicit termination, and Job Object cleanup;
- daemon-enforced exclusive controlling attachment rejection, stale ticket rejection, stalled-controller reclamation, and an independent healthy terminal;
- contextual Terminal and Service Logs tabs, correct project/service selection, live output, tab switching, sidebar preferences, service survival after collapse, and selected SSE unsubscription;
- Light, Dark, and System themes and daemon connected/disconnected colors;
- viewports 320×500, 375×667, 768×600, 1024×768, 1440×900, and 1920×1080 with document scroll `(0,0)`, no horizontal overflow, and exact maximized bounds between navbar and status bar.

### Cleanup and limitations

Each verifier removed its isolated browser profile, fixture directory, database records, services, terminals, web/daemon processes, streams, and listeners. No test-owned terminal supervisor or process supervisor remained. Unrelated existing Edge processes were not touched.

No new product limitation was introduced. Below 640 px the deliberate existing compact selectors replace independently resizable desktop sidebars. The historical standalone PR-08 DevTools `Page.enable` timing limitation remains documented; its essential viewer assertions continue to run in the stable combined workflow.
