# PR-13: Status-bar access and integrated service logs workspace

## Existing duplication

The global navbar exposed Terminal twice. Its destination list contained a `/terminal` link, while the right-side actions contained an icon-only `TerminalPanelToggle`. These controls did not have identical behavior: the link navigated to the full-page workspace, whereas the button toggled the shared integrated-panel presentation controller. Project `Open Terminal` actions separately and correctly supplied project context to that same controller.

## Correction

The navbar now retains only Projects and Ports as global destinations. Its separate terminal-panel action and associated imports are removed without changing Kill Port, theme, settings, product identity, or responsive navigation behavior. The `/terminal` route and terminal implementation remain available for direct navigation and compatibility.

The compact bottom status bar now contains the only global Terminal control. It uses the Lucide Terminal icon, a persistent text label, the existing Button and Tooltip primitives, semantic tokens, visible focus treatment, and the shared `TerminalPanelProvider`. On ordinary routes it toggles the integrated panel, exposes pressed and expanded state, and reflects panel changes initiated by project actions or panel toolbar actions.

Opening only changes presentation: it resets normal height to the existing clamped 320 px default and preserves selected/native sessions and list preferences. Closing resets the next-open height, restores main content space, and detaches without terminating native sessions. No additional controller, shell creation, backend, transport, dependency, or persistence mechanism is introduced.

On `/terminal`, the same status control has an active treatment, `aria-current="page"`, an accessible "Terminal workspace active" name, and an explanatory tooltip. It is intentionally non-interactive there so it cannot create a competing integrated surface. The provider's logical panel state is preserved, and the existing route suppression restores the prior presentation after leaving the full workspace.

## Affected components

- `components/app-shell/global-navbar.tsx`: removes both navbar access points.
- `components/app-shell/status-bar.tsx`: owns the single global toggle and full-route presentation.
- `components/terminals/project-terminal-drawer.tsx`: retains only contextual project access.
- Terminal provider, integrated panel, workspace, preferences, daemon sessions, and `/terminal` page retain their PR-12 responsibilities.

## Acceptance criteria

- No visible global Terminal link or button remains in the navbar or its responsive layout.
- One labeled global Terminal control remains available in the status bar at every supported width.
- Status state follows the shared controller; no duplicate visibility state or shell is created.
- Hide/reopen uses the existing default-height reset and preserves sessions and session-list preferences.
- Project actions still open the integrated panel with project context.
- `/terminal` continues to use daemon-owned sessions while suppressing a second integrated surface.
- Navbar/status layout, runtime information, independent main scrolling, themes, keyboard focus, and semantic accessibility remain intact.

## Verification results

The automated baseline remains **199 passed, zero failed, zero skipped**: 168 daemon/Windows/layout tests, 18 persistence unit tests, and 13 isolated PostgreSQL integration tests. Frontend and daemon TypeScript, ESLint, changed-file formatting, verifier syntax, `git diff --check`, and the Next.js production build passed; all 18 application pages compiled. A repository-wide Prettier audit still reports the inherited 117-file formatting baseline outside this PR, and those unrelated files were not rewritten.

Visible Microsoft Edge completed the isolated terminal workflow against both `next start` and `next dev`. Both runs confirmed zero Terminal controls in the navbar, exactly one labeled status-bar control, shared active/inactive state after project open and panel hide/reopen, keyboard-compatible button semantics, and active but non-interactive full-workspace presentation on `/terminal` with no integrated panel mounted.

The development verifier initially repeated PR-12's timing-sensitive Light-theme menu timeout while the streamed client boundary was not ready. The final harness waits for React hydration, foregrounds the visible Edge target, and uses trusted keyboard activation for the development theme trigger; the subsequent complete development run passed without weakening the theme-state assertions. Earlier failed attempts cleaned their owned fixtures; one attempt reported a generic cleanup retry error, but the follow-up audit found no matching fixture directory or listening verification port.

Each run created and attached to real global and project PowerShell sessions, executed harmless commands, verified the actual project working directory, and retained the same native terminal instance through detach, status-bar reopen, resize, route changes, and full-page suppression. The desktop panel measured 320 px initially, 400 px after pointer resize, 320 px after status-bar close/reopen, 320 px after double-click reset, and retained a separate 410 px height through maximize/restore. The 160 px resized session list survived panel height resets. No visibility change created a shell; fixture sessions were explicitly terminated.

At 320×500, 375×667, 768×600, 1024×768, 1440×900, and 1920×1080, document dimensions matched the viewport, scroll remained `(0, 0)`, no horizontal overflow was found, main content ended at the panel, and the session list switched to its compact selector below 640 px. The status bar measured about 53 px while wrapping at 320/375 px and about 33 px from 768 px upward, keeping Terminal and runtime information available. Light, Dark, and System themes passed in both browser modes.

The browser harness removed its isolated browser profiles, fixture directories, database records, service process, web/daemon processes, and native terminal sessions after each run. No dependency, lockfile, database schema, migration, daemon runtime, native helper, or transport change is included. The remaining deliberate limitation is that the independently resizable session list is replaced by the compact selector below 640 px.

## Integrated Service Logs workspace extension

The former `ServiceLogViewer` modal combined a trigger, Radix Dialog presentation, and the existing `useServiceLogs` hook. The hook already owned the correct bounded transport lifecycle: snapshot loading, one selected-service SSE request, accepted-cursor replay, duplicate rejection, gap/reset handling, eight bounded retries, abort cleanup, and browser retention capped at 5,000 records and 2 MiB. The extension removes only the modal presentation and reuses that hook and viewer controls unchanged in purpose.

`TerminalPanelProvider` now generalizes its presentation state with an active `terminal | logs` surface and an independent stable service selection. The existing in-flow panel is the only bottom workspace. It retains one height/maximize lifecycle, terminal selection/project context, terminal list settings, and a separately persisted 160–420 px service-list width. Tab switches and service switches do not reset height. Explicit collapse resets normal height to the clamped 320 px default and clears temporary service-log presentation context without resetting terminal selection, either list width, or terminating a native terminal/service.

The compact shared header shows a Terminal title for global and project terminal-only openings. After an explicit service View Logs action establishes log context, it provides keyboard-navigable Terminal and Service Logs tabs. Shared Maximize/Restore and ChevronDown Collapse controls remain available in either context. The footer exposes only Terminal: selecting an already-active Terminal collapses the workspace, while selecting it from contextual Logs switches in place and retains the explicit service identity.

Service Logs queries only the selected project’s configured services and actual runtime inventory. Its right sidebar identifies the project, exposes queried runtime state, scrolls independently, resizes with the existing accessible separator behavior, and becomes a compact selector below 640 px. Removing the selected service yields an unavailable state; no unrelated service is silently selected. Only the mounted selected service owns an SSE viewer, so service changes, Terminal selection, and hide all execute the hook’s existing abort cleanup.

The read-only viewer preserves stdout, stderr, system records, search, source filtering, Pause/Resume, Copy, Clear View, Wrap, Time, auto-scroll/Jump to Latest, connection state, retained replay, gaps, and execution replacement. Clear View and Pause remain client-only and never modify daemon retention or service execution. View Logs never starts, stops, or restarts a service.

On `/terminal`, the integrated Terminal surface remains suppressed so the full page is the only controlling terminal surface. Already-established contextual Service Logs remains supported below the route without mounting a second terminal attachment; there is no global Logs footer entry point. Switching away from an integrated terminal unmounts/detaches xterm through the existing lifecycle without terminating its daemon-owned shell, and returning restores the selected native session.

## Extension verification

The historical **199 passed, zero failed, zero skipped** terminal-access checkpoint above is preserved. One focused shared-workspace regression was added. The final suite is **200 passed, zero failed, zero skipped**: 169 daemon/Windows/layout tests, 18 persistence tests, and 13 isolated PostgreSQL integration tests. Frontend TypeScript, daemon TypeScript, ESLint, verifier syntax, the 18-page Next.js production build, changed-file formatting, and Git whitespace validation passed.

Visible Microsoft Edge completed the expanded isolated workflow against both `next start` and `next dev`. Each successful run created two real managed services and a real project PowerShell session; verified live stdout/stderr, search, source filtering, Pause/Resume, Copy, Clear View, Wrap, Time, auto-scroll, execution replacement, correct cross-service selection, and no modal; resized the service list to 260 px; and confirmed the main page remained interactive. It switched to Terminal, executed harmless PowerShell, switched back, retained selection and shared height, and preserved the same native terminal identity without duplicate sessions or attachments.

The shared workspace measured 320 px initially, 400 px after pointer resize, 320 px after explicit hide/reopen, and 410 px through maximize/restore. The 160 px terminal list and 260 px service list survived height resets. At 320×500, 375×667, 768×600, 1024×768, 1440×900, and 1920×1080, document dimensions matched the viewport, scroll stayed `(0, 0)`, no horizontal overflow appeared, navigation/status remained stationary, and compact selectors replaced both sidebars below 640 px. Light, Dark, and System remained covered by the preserved workflow.

Timing findings are retained. One development attempt reached all new log assertions but timed out on the inherited `HEIGHT_RESET_OK` terminal marker after reattachment; the unchanged retry completed. The older broad PR-08 browser workflow could not pass its initial DevTools `Page.enable` step in this environment, in visible or headless Edge, even with a 60-second allowance; it failed before navigation. Its essential viewer assertions were therefore added to and passed in the stable combined workflow rather than claimed from that failed run.

Cleanup after successful and failed attempts removed the isolated projects/services, native terminal sessions, managed processes, web/daemon processes, browser profiles, fixture directories, and verification listeners. Shared PostgreSQL remained running. No dependency, lockfile, Prisma schema, migration, daemon/runtime contract, native helper, terminal transport, or service-log transport change was introduced.

The deliberate narrow-screen limitation remains: below 640 px, independently resizable desktop sidebars are represented by accessible selectors. The project-scoped service list does not aggregate unrelated projects; it preserves the last explicitly selected project/service context instead of opening arbitrary subscriptions.

## Contextual workspace UX refinement

The global status bar now exposes Terminal only; service logs cannot be opened without an explicit service View Logs action. Global and fresh project-terminal openings use a Terminal-only compact header. View Logs establishes temporary service context, selects the requested stable project/service identity, activates Logs, and exposes the keyboard-navigable Terminal and Service Logs tabs. Switching tabs or services preserves height, maximized state, terminal selection, and independent list widths. The selected service alone mounts `useServiceLogs`.

The shared collapse action now uses Lucide ChevronDown with the accessible name and tooltip “Collapse panel.” Explicit collapse resets normal height/maximized presentation and clears service-log context, aborting the obsolete SSE viewer through its existing cleanup. It does not terminate a native session, stop a managed service, erase retained output, or reset terminal/list selection preferences. Reopening from the footer therefore starts at the clamped 320 px default in Terminal-only context; reopening through View Logs re-establishes contextual tabs.

Maximization now removes route content from the application workspace’s flex allocation. At the desktop verification viewport, both Terminal and Service Logs measured from navbar bottom `56.8 px` to status-bar top `720.8 px`, a `664 px` available workspace; the route main measured `0 px` with `display: none`. Restore returned the prior `410 px` custom height. Production Edge also measured exact available bounds at 320×500, 375×667, 768×600, 1024×768, 1440×900, and 1920×1080. At 320×500 the maximized workspace ran from `97.6 px` to `447.2 px`. Every measured document matched its viewport, stayed at scroll `(0, 0)`, and had no horizontal overflow.

The refinement adds one focused source/lifecycle regression. The final automated total is **201 passed, zero failed, zero skipped**: 170 daemon/Windows/layout tests, 18 persistence tests, and 13 isolated PostgreSQL integration tests. Frontend and daemon TypeScript, ESLint, verifier syntax, targeted TypeScript/document formatting, Git whitespace validation, and the 18-page production build pass. The inherited repository-wide 117-file formatting baseline remains untouched.

Visible production Edge passed the complete strengthened workflow, including footer/header availability, contextual tabs, live output and all viewer controls, service survival after collapse, terminal identity preservation, exact maximized bounds at all representative viewports, `/terminal` exclusivity, themes, and cleanup. Visible development Edge completed the full contextual workflow successfully before the final cross-viewport assertion expansion. Later unchanged development runs passed all new contextual and desktop-bound assertions but reproduced timing variability at the inherited `HEIGHT_RESET_OK` reattachment marker; another reached that area and timed out earlier at Jump to Latest. No browser errors were reported, assertions were not weakened, and every failed attempt cleaned its owned fixtures. The previously documented standalone PR-08 `Page.enable` limitation also remains.

## Final status-bar refinement

The status bar now keeps daemon connectivity and local-workspace information on the left and places its unchanged Terminal button at the far right through the existing flex layout. The redundant visible “Local control plane” label and its dedicated icon import are removed. Terminal retains its compact styling, shared controller handler, pressed/expanded/current semantics, tooltip, keyboard behavior, contextual-Logs switching policy, and `/terminal` suppression behavior.

Daemon status continues to use the existing query, five authoritative states, icons, labels, connecting animation, polling intervals, and retry action. Only foreground presentation changes: Connected uses theme-aware emerald, Connecting and Degraded use theme-aware amber, Disconnected uses the existing destructive foreground, and Not configured inherits the neutral muted status-bar foreground. Both icon and text inherit the same color, while the existing icon and readable label ensure status is not communicated by color alone.

The historical **201 passed, zero failed, zero skipped** refinement baseline is preserved: 170 daemon/Windows/layout tests, 18 persistence tests, and 13 PostgreSQL integration tests pass. Frontend and daemon TypeScript, ESLint, targeted formatting, verifier syntax, Git whitespace validation, and the 18-page production build pass.

Visible Microsoft Edge passed the complete isolated workflow in both production and development. At 320×500, 375×667, 768×600, 1024×768, 1440×900, and 1920×1080, DOM bounds confirmed daemon status to the left of Terminal, Terminal within 20 px of the footer’s right edge, no Logs control, no “Local control plane” text, zero document scroll, and no overflow. Footer height remained approximately 53 px at 320 px and 33 px from 375 px upward after removing the redundant label. Connected rendered with the emerald foreground across Light, Dark, and System. The harness then stopped only its isolated daemon and observed the actual destructive-colored Disconnected state before restarting it. Connecting, Degraded, and Not configured mappings are additionally enforced by the focused source regression. Terminal mouse/keyboard activation, active state, contextual View Logs, collapse, maximize/restore, session preservation, and `/terminal` exclusivity all passed unchanged.
