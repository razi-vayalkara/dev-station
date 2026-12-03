# PR-19: Full-width workspace and flat service listing

## Repository and source audit

The repository root is `E:/DEV/devstation/next`, on `refactor/workspace-content-layout`. Initial `HEAD` and the merge base with `feat/home-welcome-workspace` were both `ed437ef1245625075f8123702d8c5c0b0eaae5fa`. The starting worktree and index were empty.

`MainScrollArea` owns responsive `px-4 sm:px-6` and independent vertical scrolling inside the fixed shell. The project detail, project loading, Ports, Settings, and route error wrappers each imposed `mx-auto max-w-*` limits. Home's `max-w-2xl` is a deliberate welcome composition. Project and service dialogs, directory pickers, confirmation dialogs, individual Settings controls, and readable text retain their own appropriate limits. The project `ServicesSection` used `rounded-xl border p-5`; each `ServiceCard` used `rounded-lg border p-4`.

## Initial presentation changes

The five management route wrappers now use `w-full min-w-0`, relying on the shell's existing padding. No primary rail, contextual sidebar, header, status bar, scroll ownership, drawer, or bottom workspace dimensions changed. The Services section remains a semantic section without an enclosing border or redundant card padding. The initial `ServiceRow` retained the existing data and actions in a multi-line article; the later compact refinement below moved detailed fields to a dedicated route. Its parent applies `divide-y divide-border`, producing one semantic rule between adjacent rows and none after the last. Rows retain vertical spacing. Long names wrap; command previews keep local horizontal scrolling on the details page.

The Services heading, counts, bulk actions, loading, empty, error, and disconnected states remain in the same component. Start, Stop, Restart, edit, remove, View Logs, Inspect Port, Open Application, and quick port edit retain their existing handlers, pending/disabled states, confirmations, and accessible names. No service data or lifecycle code changed. Ports filters and table, Settings sections and controls, Home, dialogs, terminal sessions, and Service Logs stay in their existing architecture.

## Verification

The full automated suite passed: 187 daemon/source tests, 20 persistence unit tests, and 13 isolated PostgreSQL integration tests, totaling **220 passed, zero failed, zero skipped**. Frontend and daemon TypeScript checks, ESLint, changed-source Prettier, frontend and daemon production builds, browser-verifier syntax, and Git whitespace validation passed. The production build generated 17 static pages.

The existing development server at `localhost:7700` and an isolated production server at `127.0.0.1:3102` both served `/projects` with HTTP 200. Initial Edge launches timed out at DevTools initialization in this environment. An opt-in `DEVSTATION_BROWSER_NO_SANDBOX=1` verifier flag allowed isolated Edge profiles to run; normal launches retain their prior flags. The shell verifier then passed in both development and production: 42 route/viewport checks each at 320×500, 375×667, 768×600, 1023×768, 1024×768, 1440×900, and 1920×1080. It checked document scroll ownership, no document overflow, responsive drawer geometry, create dialog, directory picker, theme menu, Kill Port dialog, terminal panel geometry, and expanded/collapsed sidebar bounds. The development collapsed-sidebar check initially raced hydration; it now waits for the actual React click handler before pointer activation.

At 1920×1080 in both modes, the project route's main column was `[left=312,width=1608]` and content `[left=336,width=1560]`; Ports was `[56,1864]` and `[80,1816]`; Settings was `[56,1864]` and `[80,1801]`. Settings' vertical scrollbar accounts for the 15 px difference from the 24 px right padding. At 1440×900 with the Projects sidebar collapsed, the project main column was `[56,1384]` and content `[80,1336]`. The project route used by this shell matrix is an unavailable-project route, so its measurements validate the route wrapper and shell geometry, not populated service content.

An isolated production project UI fixture passed registration, service creation/edit, quick port edit, removal, project safeguards, Home, theme checks, responsive widths, and cleanup. With two configured services, Edge measured zero border on the outer Services section, a 1 px bottom divider on the first row, zero outer borders on the last row, and visible Start, Stop, Restart, and View Logs controls on both rows. The fixture originally expected the divider on the second row's top edge; the rendered Tailwind `divide-y` rule correctly applies it to the first row's bottom edge, so the assertion was corrected. The production native fixture passed actual PowerShell output, contextual Service Logs, service start/stop/restart, log output, panel resizing, 320 px reopen, maximize/restore, and seven viewport layouts. Its headless run required an explicit desktop viewport before testing the inline sidebar and a corrected 320 px post-collapse height expectation.

The development native fixture also passed end to end after verifier corrections. The first development attempts exposed an ANSI assertion that expected one xterm span for a colored word, a long PowerShell path clipped by the narrow headless viewport, a Jump to Latest control expected when the log output did not overflow, and desktop sidebar checks attempted at a narrow viewport. The final verifier checks the combined red spans in one terminal row, uses desktop width for the long path and sidebar checks, and tests Jump to Latest only when the log viewport actually overflows. No application or daemon runtime code changed to address these verifier assumptions. Next development mode attempted to download Inter and Geist Mono but used its fallback fonts because the environment blocked the Google Fonts connection.

## Scope and limitations

No dependency, schema, migration, backend API, daemon, native helper, WebSocket, or SSE changes were made. Existing historical PR documentation is preserved. Isolated browser fixtures remove their temporary projects, services, native sessions, processes, profiles, and directories. The pre-existing development server and shared PostgreSQL remain untouched. At this initial stage, the shell matrix used a missing project and did not independently measure populated services at every viewport or theme. The compact follow-up below closes this gap in production Edge.

At the end of the initial stage, checks found no surviving test fixture folders or isolated production listener. No staging, commit, push, merge, or PR creation had occurred. The branch and parent merge base remained at the expected commit. `tsconfig.json` had the same Git blob as `HEAD` after removing Next development mode's temporary includes; the later Git metadata refresh resolved its apparent dirty status.

## Compact service control center follow-up

The PR-19 branch also includes a compact service-control-center refinement. The project Services list keeps its full-width, unbordered section and semantic divider between adjacent rows. Each row shows a service name, category icon and label, configured port when present, honest runtime status, and a wrapped group of service-specific icon actions. Start All and Stop All remain separate visible header actions using the existing bulk operation API and partial-failure feedback. Failed runtime output remains visible in the row. Missing runtime data is labelled unavailable and lifecycle controls are disabled; configuration edits and removal are also disabled until authoritative runtime data is known. Existing process ownership, port checks, and confirmation semantics remain daemon-owned.

The new full-width `/projects/[projectId]/services/[serviceId]` route uses existing `projectKeys.detail`, `serviceKeys.detail`, and `runtimeKeys.project` queries. It validates route and response identities before rendering. Overview shows current status, configured port, PID, uptime, available runtime diagnostics and errors. Configuration shows working directory, executable, structured arguments, port strategy and arguments, command preview, and quick port editing. The shared service controls reuse the existing form, removal confirmation, runtime operations, and contextual Service Logs opener. Successful service edits and quick port edits invalidate the detail query; successful removal from this route returns to the owning project. Direct invalid service URLs show a recovery action. The shell breadcrumb reads Projects / Project / Service and the contextual sidebar highlights the owning project. A successful nested visit updates existing recent-project history once; there is no recent-service history.

This prepares a suitable page for later read-only stack and manifest discovery, available-command display, and reviewed integrated command execution. PR-19 does not implement scanning, discovered commands, or command execution.

The populated production Edge fixture used two configured services, one with a long name. It passed service creation, edit, quick port edit, details navigation and refresh, invalid-service presentation, details-page removal and return, icon accessibility, flat divider geometry, theme changes, and 42 project/service route measurements (seven viewports across Light, Dark, and System). At 320 px both populated routes measured a 264 px main workspace and 217 px content width after 16 px left/right padding and a 15 px local scrollbar; document width was 320 px. At 1920 px both measured a 1608 px main workspace and 1560 px content width after 24 px padding; the inline sidebar remained 256 px. All measured routes had no document or main horizontal overflow. The isolated production native fixture passed real PowerShell output, service-detail navigation and return with unchanged terminal instance and panel height, View Logs from the details page, real Start All and Stop All, individual lifecycle controls, contextual logs, resizing, maximize/restore, and seven viewport layouts.

## Follow-up final verification and Git state

The final full suite passed **187 daemon/source, 20 persistence unit, and 13 isolated PostgreSQL integration tests: 220 passed, zero failed, zero skipped**. The count stayed at 220 after the compact refinement because existing source tests were updated to assert the new details location and route behavior, while the populated browser verifiers gained the interaction and identity checks. No regression test was removed. Frontend and daemon TypeScript, ESLint, changed-source Prettier, browser-script syntax, Git whitespace validation, frontend production build, and daemon production build passed. The frontend build generated 17 static pages and includes `/projects/[projectId]/services/[serviceId]` among its dynamic routes. There is no standalone `/terminal` page route.

The final populated production Edge run passed after adding the Remove tooltip. It measured both project and details routes at 320, 375, 768, 1023, 1024, 1440, and 1920 px in Light, Dark, and System modes, with no document overflow. The development shell Edge matrix passed on the existing local development server. The isolated development native fixture also passed real PowerShell command output after project-to-details-to-project navigation, unchanged terminal identity and panel height, contextual logs, managed-service lifecycle and bulk actions, responsive panel geometry, maximize/restore, restart recovery, and fixture cleanup. Its first isolated development attempt timed out during settings hydration while Next retried unavailable Google Fonts; allowing 90 seconds for the initial development compilation resolved the startup race. Production and development used the verifier's opt-in no-sandbox Edge launch flag for this environment.

The changed-file inventory is: route wrappers in `app/error.tsx`, `app/ports/page.tsx`, `app/projects/[projectId]/{loading,page}.tsx`, and `app/settings/page.tsx`; new `app/projects/[projectId]/services/[serviceId]/page.tsx`; shell header and route parser; service list, controls, details, form, quick-port editor, log opener, and removal dialog; three browser verifiers; three daemon/source tests; this PR record plus `ARCHITECTURE.md`, `DESIGN_SYSTEM.md`, `PRODUCT_SPECIFICATION.md`, and `IMPLEMENTATION_TIMELINE.md`. Before finalization, all changes were unstaged on `refactor/workspace-content-layout`; the direct parent and merge base remained `ed437ef1245625075f8123702d8c5c0b0eaae5fa`.

Next development runs had automatically appended `.next/verification-*` includes and reformatted `tsconfig.json`. Its exact HEAD bytes were restored after the final development run; `git hash-object tsconfig.json` and `HEAD:tsconfig.json` both equal `470837e9234929c72485f6b6dabed7abac34ac79`, and the file is absent from final Git status. The temporary isolated service, project, native terminal, process, browser profile, and server were removed by the verifiers. Shared PostgreSQL and the pre-existing development process were preserved. The older shell matrix uses an unavailable project, while the new populated production fixture covers both routes across the required viewport and theme matrix. The populated matrix was not independently repeated in development. Native terminal continuity verifies the session instance and fresh output, not uninterrupted WebSocket or SSE connection identity.

## Finalization review inventory

The source audit found 26 intentional paths. The first five route wrappers remove page width caps; the new nested route presents details. The shared controls keep start, stop, restart, details, logs, inspect port, open application, edit, and remove, while quick port editing is on the details page. The existing project bulk handlers and daemon safety rules remain authoritative. The following are the exact intended commit paths:

```text
app/error.tsx
app/ports/page.tsx
app/projects/[projectId]/loading.tsx
app/projects/[projectId]/page.tsx
app/projects/[projectId]/services/[serviceId]/page.tsx
app/settings/page.tsx
components/app-shell/main-workspace-header.tsx
components/services/quick-port-editor.tsx
components/services/remove-service-dialog.tsx
components/services/service-form.tsx
components/services/service-log-viewer.tsx
components/services/services-section.tsx
components/services/service-controls.tsx
components/services/service-details.tsx
lib/app-shell/sidebar-presentation.ts
scripts/verify-logs-browser.mjs
scripts/verify-project-ui.mjs
scripts/verify-shell-browser.mjs
tests/daemon/application-shell-layout.test.ts
tests/daemon/modal-management-workflows.test.ts
tests/daemon/sidebar-presentation.test.ts
docs/ARCHITECTURE.md
docs/DESIGN_SYSTEM.md
docs/IMPLEMENTATION_TIMELINE.md
docs/PRODUCT_SPECIFICATION.md
docs/prs/PR-19-workspace-content-layout.md
```

The source diff contains no dependency, Prisma, database configuration, API, daemon, native helper, WebSocket, or SSE contract changes. It adds no stack detection, manifest scanning, command execution, or scaffolding. Native browser checks verify terminal instance continuity and fresh command output after navigation; they do not assert uninterrupted transport connection identity. The development run did not repeat the populated seven-viewport, three-theme matrix; production Edge did. The older development shell matrix used an unavailable project. The browser verifiers preserve their behavioral assertions while accounting for actual hydration, xterm span segmentation, overflow-dependent controls, and terminal reattachment.
