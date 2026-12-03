# PR-26 Smart Service Configuration

## Initial audit

The repository root is `E:/DEV/devstation/next`. The clean branch `feat/smart-service-configuration` and the live `feat/development-ports-workspace` ref both pointed to `e2f91b7a27133dbfef700842f2670fb0962e22ac`. The index was empty. Both configured databases reported four current migrations.

The product, architecture, design, timeline, workflow, database, and daemon guides describe the shared service dialog, the fixed web gateway, and daemon-owned filesystem and runtime checks. The PR-05 and PR-06 records cover structured arguments, legacy port substitution, native executable resolution and the lifecycle lock. PR-20 documents profile encryption and the Environment Variables editor. PR-21 documents the bounded scanner, manifest readers and workers. PR-24 and PR-25 define the existing Overview actions, compact rows, and Windows and Edge verification workflows.

Add and Edit share `ServiceFormDialog`, `FolderBrowse`, and the structured argument editor. The form retains legacy port data during edits. The UI library includes Select and the Radix primitives used by shadcn. The authenticated daemon resolves registered project paths and owns runtime state. Start, Restart, Start All, and configuration mutations already share service-scoped locking.

## Implementation and verification plan

Reuse the scanner and shared scan admission for unsaved directories. Keep registered-service discovery and its revisions. Report Windows executable resolvability for a fixed set of trusted names. Match recommendations to detected startup evidence in the selected working directory and preserve saved commands and user overrides.

Add a service-owned ordered table with a cascading foreign key and a unique service-position constraint. Save the entire collection in the service transaction, validating existing row ownership. Use the lifecycle lock to reject startup before allocation, including checking Restart before stopping an active process.

Verify migration state, persistence and lifecycle races, discovery containment and freshness, both application builds, and the existing Edge infrastructure for dialog interactions and responsive rendering.

## Directory discovery and command recommendations

The browser posts the selected directory to `/api/projects/[projectId]/services/discovery`. The fixed server gateway validates the loopback Host, Origin, CSRF header, path, and bounded JSON body. It sends a bearer-authenticated request to the matching Hono endpoint and validates the response and its directory identity. Form discovery is debounced by 350 ms and tied to the project, directory, and scan revision. Directory changes and dialog dismissal abort obsolete requests. A failed scan leaves custom configuration available.

The daemon loads the canonical root from the registered project and uses the existing Windows path helpers and manifest reader. The reader rejects path escapes, linked components, and canonical root replacement, and bounds ancestor workspace discovery, parser work, manifest reads, and response size. Both discovery flows share three in-flight scan slots, at most 16 waiters per slot and the existing deadline of at most 3,500 ms. The new route preserves the 256 KiB discovery response cap and the 80 KiB daemon and gateway request caps.

The daemon uses the existing managed launcher resolver for npm, npx, pnpm, Yarn, Bun, Node.js, Python, uv, Poetry, Flutter, Dart, Docker, Go, Cargo, .NET, Maven, Gradle and Composer. Resolution checks files using PATH and PATHEXT without invoking a command. The selector distinguishes manifest evidence, a resolvable native executable or recognized Node wrapper, a missing executable, and an unsupported or unverified launcher. Wrapper layouts outside the existing allowlist and general batch launchers such as `flutter.bat` remain unsupported by managed execution. Resolution describes the daemon's current PATH and wrapper layout. Launch success also depends on the selected environment, arguments and project.

The response supplies at most one command identifier per service category. Recommendations require an eligible structured command in the selected directory and a resolvable launcher. Node recommendations use the discovered manager and prefer declared `dev` or `start:dev` startup scripts before `start`, with framework evidence informing frontend and backend eligibility and ordering. Worker recommendations require worker-specific script names. Database services require manual selection. Flutter and Cargo are eligible only when their existing detectors provide an applicable run command. Package-manager conflicts, incomplete relevant evidence, and multiple eligible ecosystems suppress automatic selection. Python and other ecosystems without a detected runnable entry point remain manually configurable.

Add derives the automatic selection from the active scan and category until the user chooses a value. Edit loads the saved executable and ordered arguments. Manual changes stay in place when discovery changes, and applying a recommendation is explicit. The command options use compatible project declarations and detector templates. The pre-command editor also offers an explicit package installation suggestion when the package manager is established for that directory. The scanner returns script labels and structured descriptors while withholding script bodies and environment secrets.

## Form, persistence and runtime

Both forms share the executable and command popovers, custom input, and structured argument editor. Each preparation row has its own independent stable key. The editor has one outer border, transparent rows, no horizontal dividers, and a centered ghost Add pre-command action. Pointer dragging and Up or Down Arrow on the reorder handle change the saved order. Removing a row restores focus to a remaining handle or the Add action. The read-only preview follows row order and shows the main invocation with its existing port argument substitution.

The `ServicePreCommand` table stores a UUID, service UUID, position, executable and text-array arguments. `20261203120000_service_pre_commands` adds the table, a cascading foreign key, a unique service-position index and a position constraint. The application allows up to 12 rows and 32 arguments per row, reuses existing executable and argument validation and caps the encoded collection at 16 KiB. Service create uses a nested write. Service update locks its owning row, verifies any supplied command IDs against that service, and replaces the collection atomically while retaining surviving UUIDs. An omitted collection preserves the rows and an explicit empty collection clears them. Existing services begin with zero rows, and duplicate command contents are valid.

The daemon checks persisted configuration under the per-service lifecycle lock before acquiring port ownership or creating an execution. A blocked Restart leaves an active execution running. Start All returns a per-service error and starts eligible services in the same request. Compact rows and Overview disable Start and Restart for blocked services, with the block reason visible. Stop, retained logs, and the existing edit/remove rules remain available as applicable. Configuration shows the ordered saved commands and provides a copy action.

Record revisions use the owning service's modification time. The child rows carry configuration identity and order. Future execution will use the owning service's working directory and selected environment profile. The directory scan reads manifests and launcher metadata without loading encrypted profiles.

## Verification

| Suite                  |  Passed | Failed | Skipped |
| ---------------------- | ------: | -----: | ------: |
| Daemon                 |     237 |      0 |       0 |
| Persistence unit       |      23 |      0 |       0 |
| PostgreSQL integration |      15 |      0 |       0 |
| **Total**              | **275** |  **0** |   **0** |

The daemon count includes all 36 baseline discovery tests and one new discovery identity test. The discovery route tests cover real manifests, root and child directory discovery, workspace evidence, bounded shared admission, escaped and missing paths, canonical root replacement, fixed gateway security, recommendation eligibility, and stale responses. The authenticated startup fixture uses persisted configuration and a real managed Windows child. It covers blocked Start and Restart, a running process surviving a rejected Restart, Stop, bulk partial results, clearing pre-commands, and a Start queued behind a configuration write. The focused discovery and startup tests passed again as a group of 38 after the final queue assertion was added.

Frontend and daemon TypeScript, ESLint, browser-verifier syntax, the frontend and daemon production builds, Windows helper builds, Prisma generation and schema validation, Git whitespace, and database connectivity passed. Both databases now report five applied migrations. Changed-file Prettier checks report the same five documented inherited warnings in `components/ports/kill-port-dialog.tsx`, `daemon/src/logs/manager.ts`, `docs/DAEMON.md`, `lib/services/log-browser-client.ts`, and `tests/daemon/log-manager.test.ts`. The package manifest and lockfile are unchanged.

## Browser verification

The focused scenario runs from `scripts/verify-project-ui.mjs --smart-service` using a unique synthetic project in the dedicated test database. It exercises the Explorer's nested selection and focus return, automatic discovery and recommendation, a delayed previous-directory response, a simulated discovery failure, executable and command search, custom arguments, ordered save and reload, keyboard and pointer moves, removal and focus restoration, the Configuration display, Start and Restart rejection, and running an eligible service through Start All. It also starts and stops an ordinary service after the saved collection is cleared.

Development and production passed in headless Microsoft Edge 158.0.4370.45, including keyboard focus and Escape in the executable popover at 375 px. The geometry checks exercised empty, single-row and three-row editors at 320 × 500, 375 × 667, 768 × 600, 1023 × 768, 1024 × 768, 1440 × 900 and 1920 × 1080 in Light, Dark and System with an emulated light preference. All 63 layout combinations per mode contained the dialog and selectors and recorded zero horizontal document overflow. The editor used a 12 px grid gap, a 1 px outer border, transparent borderless rows, and a centered borderless Add action within 0.01 px of the editor midpoint. The handle and removal action aligned with row tops. Representative Light measurements matched in both modes for the three-row fixture.

| Viewport    | Dialog (px) | Editor width (px) |
| ----------- | ----------: | ----------------: |
| 320 × 500   |   288 × 468 |               241 |
| 375 × 667   |   343 × 635 |               296 |
| 1024 × 768  |   672 × 736 |               625 |
| 1440 × 900  |   672 × 868 |               625 |
| 1920 × 1080 |  672 × 1048 |               625 |

Measurements captured during viewport transitions varied within the containment bounds. Synthetic screenshots remain outside the source tree under `verification/smart-service-screenshots`, with a 375 × 667 Dark and a 1440 × 900 Light capture for each mode.

Early headed attempts at the broader project verifier stopped in inherited Explorer checks at the 320 px layout and drive selection. The focused headless runs are the recorded feature interaction results.

The headed Windows desktop verifier exercised the System Default folder picker through the current registration dialog and the service form. It confirmed canonical folder selection, native cancellation, selection of an in-project service directory, and rejection of an out-of-project directory with the previous service directory intact. The same run passed HTTP reception and request-body limits. Its later registration re-open check timed out waiting for the picker request, so the remainder of that combined run has no result.

Final review added the focused headed `scripts/verify-logs-browser.mjs --native-picker` scenario. It passed reopening the service picker after selection, containment rejection, native cancellation, and dismissal of the parent service dialog during an active pick. It also reopened native selection from a blank project registration and verified cancellation preserved the blank path. The scenario used the real picker helper and verified the daemon admission slot transitioned from busy to available after each operation. Discovery reported the selected directory's technology. The focused run reached blank registration by bringing Edge forward and activating the registration action with the keyboard after a pointer attempt stalled at that action. The earlier combined-run timeout was not conclusively attributed to a single cause. No application picker change was needed.

## Development Ports regression

The existing `scripts/verify-process-browser.mjs --headed` verifier passed against the production build. It exercised verified managed roots and descendants, same-port replacement and execution-pinned logs, delayed selection responses, external listener identification and confirmation, the Ports sidebar and compact header, maximized logs, native terminal continuity, daemon recovery, and safe fixture listener cleanup. All 42 Light, Dark and System combinations passed across the managed and external selections. The two-listener inventory request took 162.7 ms through the production gateway. The automated Windows port and log tests also passed, including the 8 MiB response-boundary coverage.

## Changed files

- Form and service presentation — `components/services/command-selector.tsx`, `components/services/pre-command-editor.tsx`, `components/services/service-controls.tsx`, `components/services/service-details.tsx`, `components/services/service-directory-discovery.tsx` and `components/services/service-form.tsx`.
- Discovery and runtime — `daemon/src/discovery/discovery.service.ts`, `daemon/src/discovery/evidence.ts`, `daemon/src/process/errors.ts`, `daemon/src/process/executable.ts`, `daemon/src/process/manager.ts`, `daemon/src/routes/discovery.ts` and `daemon/src/routes/services.ts`.
- Contracts and gateways — `app/api/projects/[projectId]/services/discovery/route.ts`, `lib/contracts/discovery.ts`, `lib/contracts/services.ts`, `lib/daemon/client.ts`, `lib/daemon/runtime-gateway.ts` and `lib/daemon/service-gateway.ts`.
- Services and persistence — `lib/persistence/services.ts`, `lib/services/browser-client.ts`, `lib/services/configuration.ts`, `lib/services/discovery-browser-client.ts`, `lib/services/recommendations.ts`, `prisma/schema.prisma` and `prisma/migrations/20261203120000_service_pre_commands/migration.sql`.
- Verification — `scripts/verify-project-ui.mjs`, `scripts/verify-logs-browser.mjs`, `tests/daemon/discovery.test.ts`, `tests/daemon/service-pre-commands.test.ts`, `tests/persistence/postgresql.integration.ts` and `tests/persistence/service-configuration.test.ts`.
- Documentation — `docs/ARCHITECTURE.md`, `docs/DAEMON.md`, `docs/DATABASE.md`, `docs/DESIGN_SYSTEM.md`, `docs/IMPLEMENTATION_TIMELINE.md`, `docs/PRODUCT_SPECIFICATION.md` and this implementation record.

## Cleanup and review status

The test database returned to zero projects, services, environment rows and pre-command rows. The development database retains its project and service. Verification removed temporary project directories, browser profiles, listeners, native processes, isolated builds and generated TypeScript includes. Four screenshots remain in the workspace verification directory.

Final review verified the clean index before explicit staging and matched the live `feat/development-ports-workspace` ref to the approved direct parent `e2f91b7a27133dbfef700842f2670fb0962e22ac`. The reviewed inventory contains 39 files. The five formatting warnings reproduce at that parent. The application and build inputs stayed unchanged during final review, so the recorded production builds and service and Ports browser results remain applicable.
