# PR-17: Modal-based create and edit workflows

## Scope and starting point

PR-17 is a frontend presentation change stacked on `feat/dual-sidebar-workspace` commit `1a9fba49b8b01a31c4db4072a963d51d7605b2f5`. The working branch is `feat/modal-management-workflows`. The starting worktree was clean and the index empty; `HEAD` and the merge base with the parent both matched the expected commit. The inherited automated baseline is 208 passing tests.

The implementation keeps Projects, project details, Ports, and Settings as pages. It does not change persistence, API contracts, daemon/native behavior, database schema, service execution, WebSocket transport, or SSE transport.

## Workflow audit

| Workflow                                    | Starting presentation                                                     | PR-17 decision                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Create project                              | Standalone `/projects/new` page containing `ProjectForm`                  | Shared shell-scoped Create Project dialog                      |
| Edit project                                | Detail-owned dialog; overview/sidebar actions navigated through `?edit=1` | Shared shell-scoped Edit Project dialog targeted by project ID |
| Add/edit service                            | Existing `ServiceFormDialog`                                              | Retained; already an appropriate complex modal                 |
| Quick configured-port edit                  | Inline `QuickPortEditor`                                                  | Retained inline as the fastest lightweight interaction         |
| Remove project                              | Existing destructive Alert Dialog                                         | Retained unchanged                                             |
| Remove service                              | Existing destructive Alert Dialog                                         | Retained unchanged                                             |
| Kill/inspect port                           | Existing dialog plus destructive confirmation                             | Retained unchanged                                             |
| Directory selection                         | Nested DevStation Explorer dialog or native Windows picker                | Retained and reused from project/service forms                 |
| Ports filters, Settings, lifecycle controls | Inline/page controls                                                      | Retained; these are not multi-field create/edit workflows      |

There were no standalone service create or edit pages. Converting or renaming those forms would duplicate settled functionality without improving presentation.

## Shared project form and dialog architecture

`ProjectManagementDialogProvider` is scoped to the application shell, inside the existing terminal presentation provider. It exposes only `openCreateProject()` and `openEditProject(projectId)`. One provider instance renders one project management dialog, so distant shell, overview, empty-state, and detail entry points do not mount competing dialog trees or introduce an application-wide modal framework.

The existing `ProjectForm` remains the single create/update implementation. It continues to use the existing browser client, directory validation, project mutation contracts, `projectKeys`, error sanitization, and directory picker. It now reports dirty and pending lifecycle state to its dialog owner and reports the authoritative stored project on completion. Successful create and edit operations invalidate the project list and stored-project detail keys before the dialog completes.

Edit opens by explicit project ID and independently queries `projectKeys.detail(id)`. A sidebar or overview action therefore edits its associated project without changing the current route or selection. Project-detail edit uses the same shared path. The historical `?edit=1` detail link remains compatible when reached directly, but normal entry points no longer create that query navigation.

## Entry points and route compatibility

Create Project opens from:

- the fixed contextual Projects sidebar;
- the responsive Projects drawer;
- the Projects overview action;
- the Projects empty state.

Opening or cancelling from a normal route does not navigate. When initiated inside the responsive drawer, the drawer closes before the management dialog opens so two modal focus traps and overlays do not overlap.

`/projects/new` remains a real App Router page for direct-link and refresh compatibility. It renders the Projects overview, while the shell provider recognizes the pathname and opens the shared Create Project dialog. Cancelling, closing, or discarding from that compatibility presentation replaces the URL with `/projects`. A successful creation navigates directly to `/projects/{authoritative-returned-id}`. The old standalone form is not rendered and no second registration implementation exists.

## Form lifecycle and dismissal policy

- Every create opening receives a new keyed `ProjectForm` with blank values.
- Every edit opening is keyed by the explicit project ID and dialog instance, preventing values from leaking between projects or reopenings.
- API and validation failure leave the form mounted, retain entered values, and expose the existing sanitized error.
- Pending state disables form actions, guards the submit handler, prevents Escape dismissal, disables the close control, and prevents duplicate submission.
- Outside pointer dismissal is disabled for project management dialogs.
- Escape, Cancel, and the close button close untouched forms. If fields are dirty, they open an explicit discard confirmation. Keeping the form returns to the entered values; confirming discard closes it.
- Successful mutation closes only after cache invalidation. Create then navigates to the returned project ID; edit preserves the current route and selection.

The dialog is viewport constrained to `calc(100dvh - 2rem)`, uses local vertical scrolling, and has a content-appropriate `sm:max-w-xl` width. The existing Radix title, description, focus containment, and semantic Nova surfaces remain in use.

## Nested directory selection and safety

The project dialog reuses `FolderBrowse` unchanged. DevStation Explorer remains a nested Dialog with its own viewport bound and explicit close-autofocus restoration to Browse. Its controls are `type="button"`, and Enter in manual directory navigation prevents and stops parent submission. Native System Default selection retains its abort/cancel controller, previous-value behavior, authorized daemon route, and focus restoration.

All backend project safeguards remain authoritative: duplicate registration, supported/accessible directory validation, and the configured-service restriction on root relocation/removal. Service active-state restrictions, directory containment, process ownership, lifecycle locks, port handling, daemon authentication, project/service removal confirmations, and terminal/log ownership are unchanged.

## Shell, terminal, tooltip, and responsive integration

The provider adds no layout wrapper and therefore does not alter the 56 px rail, fixed 256 px bordered sidebar, responsive breakpoint, status bar, route-content scroll owner, or dark-mode base. Opening a dialog changes no sidebar preference or terminal presentation state. Terminal and Service Logs components remain mounted in the same shell hierarchy, so management presentation does not create, detach, terminate, or resize daemon-owned sessions and processes.

The root remains the sole TooltipProvider. Management controls use normal buttons and Radix focus restoration; no nested provider, forced blur, timer, or tooltip policy was added. The dialog and nested picker use existing keyboard/focus primitives.

## Verification record

The full automated regression passed: 182 daemon/native/source tests, 19 persistence unit tests, and 13 isolated PostgreSQL integration tests, totaling **214 passed, zero failed, zero skipped**. Frontend and daemon TypeScript, ESLint, changed-source Prettier, browser-verifier syntax, frontend and daemon production builds, and Git whitespace checks passed. The production build generated 17 static pages and retained `/`, `/_not-found`, `/projects`, `/projects/new`, `/projects/[projectId]`, `/ports`, and `/settings`. `/terminal` remains absent.

The isolated production Microsoft Edge project workflow passed with actual create, edit, duplicate and invalid directory errors, nested Explorer drive/manual/parent/child navigation and focus, service configuration, quick port editing, project safety restrictions, removal, Light/Dark/System theme checks, daemon recovery, and token absence. The fixture used `devstation_test`, temporary folders, isolated web/daemon processes, and a fresh Edge profile; its cleanup ran after completion. Responsive layout assertions covered 320×500, 375×667, 768×600, 1023×768, 1024×768, 1440×900, and 1920×1080 for long-path picker, overview cards, and details. The verifier did not independently measure every dialog footer/action at every size.

The earlier development `verify-shell-browser.mjs` attempt failed its Create Project overlay assertion after the route matrix. A diagnostic run captured `/projects` at 320×500, active Projects rail, no drawer, no dialog or overlay, and a visible enabled overview Add Project button. The verifier's route readiness check had only established DOM presence; React had not yet attached the button's click handler. The correction waits for that specific visible overview button's hydrated `onClick` property, then uses actual CDP pointer input. It also waits for the form's dirty-state marker before testing Escape. The corrected development run passed 42 route/viewport measurements across the seven requested sizes, Create Project opening, dirty discard, `/projects/new` compatibility, nested Explorer, theme menu, Kill Port, and terminal workspace geometry. The previous failed attempts remain historical failures, not Edge `Page.enable` failures.

The existing isolated native `--terminals --headed` Edge workflow passed in both production and development after focused modal continuity assertions were integrated. It created a real PowerShell session, recorded its authoritative ID/instance, executed a location command and post-dialog output commands, and checked the same instance and unchanged panel height after Create and Edit dialogs. Focus belonged to the management dialog while open, not xterm. The terminal viewer legitimately reports `DETACHED` while Service Logs is selected; returning to Terminal reattaches it before the next command. The verifier also confirmed a running managed service, actual log output, contextual tabs and service identity, log continuity/replay, workspace resizing/maximization and seven viewport layouts, tooltip interactions, and cleanup. Existing later checks exercised the nested Explorer picker. The first added assertion incorrectly expected DevStation Explorer while System Default was selected; the second incorrectly treated the supported `DETACHED` presentation state as terminal termination. Those verifier assumptions were corrected before the passing runs.

This follow-up changed only browser verifiers and this PR note. No application, daemon, native helper, database, dependency, or transport source changed after the 214-test and build pass above. The development verifier temporarily added isolated build includes to `tsconfig.json`; they were removed after its completed cleanup. Test-owned projects, services, terminals, processes, browser profiles, listeners, and fixture directories were cleaned by the verifiers. The existing shared PostgreSQL and development listeners were not stopped. PR-17 is ready for final source review with the limits noted above: the focused modal checks do not independently test every entry point and every terminal height state, and a separate subjective visual review is not claimed.
