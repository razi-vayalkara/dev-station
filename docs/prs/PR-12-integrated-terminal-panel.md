# PR-12: Resizable integrated terminal panel

## Existing implementation

The application previously mounted `TerminalWorkspace` in a Radix dialog opened from either the global navbar or a project page. The dialog was positioned at the bottom of the viewport, trapped focus, overlaid route content, and kept separate local open/expanded state. The `/terminal` page reused the workspace, while daemon-owned sessions, creation/rename/termination APIs, attachment tickets, the exclusive WebSocket controller, xterm fitting, replay, clipboard controls, and native ConPTY ownership were already shared and remain unchanged.

## Architecture and behavior

`TerminalPanelProvider` is the shared presentation controller. It owns visibility, maximize state, selected session, explicit project context, normal height, session-list width, and list visibility. Only presentation preferences are browser-local; the daemon remains the sole native session registry.

The fixed `h-dvh` application shell now contains navigation, a flexible workspace column, and the status bar. Route content and the integrated panel are siblings inside that column. The panel is therefore non-modal: opening or resizing it reduces the main region instead of covering or disabling it. The status bar and navigation never participate in panel sizing. `/terminal` suppresses the bottom panel, so a session cannot have two controlling browser surfaces. Leaving that route restores the prior panel presentation without creating a shell.

The global navbar toggles the panel. A project `Open Terminal` action opens it with explicit project context. Rendering or navigation never creates a terminal; New Terminal uses the existing API, is disabled while creation is pending, selects the returned daemon session, and supports project-root or global creation where applicable. Hiding detaches the surface through ordinary React cleanup but never terminates the native session. Rename and Terminate remain distinct session actions.

## Resizing and responsive policy

The panel opens at a single shared default height of 320 px. The top separator supports pointer dragging and Arrow/Home/End keyboard resizing. Normal height is at least 180 px and leaves 120 px for route content when the workspace permits; short workspaces safely clamp the default or current height. Double-clicking the separator, or focusing it and pressing Enter, resets to the clamped 320 px default. Maximize consumes only the workspace between navigation and status, while Restore returns to the current open lifecycle's last normal height.

The right session list is independently resizable from 160–420 px while preserving at least 240 px for terminal output. At widths below the `sm` breakpoint the sidebar and divider are replaced by a toolbar session selector. Both separators prevent selection while dragging and remove global listeners/cursor state on pointer completion, cancellation, or unmount.

The existing xterm `ResizeObserver` coalesces fits by 75 ms. Both panel and list resizing change the observed terminal container, causing bounded row/column resize messages through the already-authorized controlling attachment. Hidden and zero-sized containers are ignored. Observer, timer, socket, attachment ticket request, and xterm disposables retain their existing cleanup.

## Persistence and lifecycle

The validated `devstation.preferences.v1` record includes panel visibility, list width, and list visibility. Panel height is intentionally in-memory for the current open lifecycle: manual resizing survives session operations, project-context updates, route navigation, maximize/restore, and `/terminal` suppression while the panel remains logically open. An explicit Hide action or global-toggle close resets height and maximized state, so the next opening uses the clamped 320 px default. Legacy stored `terminalPanelHeight` values are accepted as unknown input and discarded rather than overriding a fresh opening. Session selection and list preferences are preserved, and hiding never creates or terminates a native session.

## Accessibility

Toolbar icon controls have accessible names and tooltips. Session rows use a vertical tablist with Arrow Up/Down and Home/End navigation, preserve full names in titles, and expose runtime state. Separators expose orientation, current/min/max values and keyboard controls. Hiding the panel restores focus to the global toggle. The main route remains pointer- and keyboard-interactive while the panel is open.

## Acceptance criteria and verification

- No modal backdrop, focus trap, fixed overlay, document scroll, or viewport-offset arithmetic.
- Navigation and status remain visible during open, resize, maximize, restore, hide, and route navigation.
- Existing daemon ownership, PowerShell-only creation rules, capacity errors, exclusive attachment, replay, input/output bounds, clipboard/OSC security, Ctrl+C, and cleanup contracts are unchanged.
- The full terminal page and integrated panel reuse the same toolbar, session list, APIs, and terminal surface.
- Automated tests cover preference upgrade/bounds, sizing policy, non-modal shell integration, `/terminal` suppression, accessible resize lifecycle, and duplicate-create pending state.

## Verification results

- Automated regression: 167 daemon/Windows/layout tests, 18 persistence unit tests, and 13 isolated PostgreSQL integration tests passed: **198 passed, zero failed, zero skipped**.
- Frontend TypeScript, daemon TypeScript, ESLint, application/documentation formatting, verifier syntax, and `git diff --check` passed. The production build compiled all 18 application pages.
- The isolated visible Microsoft Edge workflow passed against both `next start` and `next dev`. It created real global and project PowerShell sessions, confirmed the actual project working directory, executed harmless commands, interrupted foreground work with Ctrl+C, renamed and switched sessions, changed native PTY rows and columns through both separators, maximized/restored, hid/detached/reopened the same instance, traversed `/terminal` without a duplicate controller, restarted the web gateway, explicitly terminated fixtures, and verified native cleanup.
- While the panel remained open, the populated project page stayed interactive: the fixture service was started, its live log dialog displayed real process output, the dialog closed, and the service stopped successfully.
- Edge measurements passed at 320×500, 375×667, 768×600, 1024×768, 1440×900, and 1920×1080. Document size matched the viewport, `scrollX`/`scrollY` stayed zero, the main region ended where the in-flow panel began, navigation/status remained fixed, no element overflowed horizontally, and the session sidebar changed to the compact selector below 640 px.
- The browser harness required visible Edge because headless Edge in this environment exited before its first CDP command with process code `2147483651`. The same isolated profile and CDP assertions passed in visible mode. Test-owned browser/web/daemon processes, terminal sessions, service process, database rows, profiles, and fixture directories were removed by the harness.

No dependency, lockfile, database schema, migration, daemon runtime, native helper, or transport-contract change was required. The remaining responsive limitation is deliberate: below 640 px the independently resizable desktop session list is represented by an accessible toolbar selector rather than consuming terminal width.

### Default-height reset follow-up

The historical 198-test result above was preserved before the final presentation correction. The completed follow-up adds one lifecycle regression: 168 daemon/Windows/layout tests, 18 persistence unit tests, and 13 PostgreSQL integration tests now pass for **199 passed, zero failed, zero skipped**.

Visible Edge passed the revised live workflow in both development and production. At the desktop verification viewport the panel opened at 320 px, dragged to 400 px, reopened at 320 px, returned to 320 px after an actual separator double-click, and preserved a second 410 px custom height through maximize/restore. Hiding while maximized reopened a normal 320 px panel. The independently resized 160 px session list survived every height reset. At 320×500 the default safely clamped to approximately 228 px while navigation, status, and zero document scrolling remained intact.

The verifier confirmed native PTY row changes after pointer resizing and the double-click reset, preserved the same terminal instance identifier, executed `HEIGHT_RESET_OK` after the reset sequence, switched sessions without changing panel height, and found exactly one record for the original native shell. Two earlier production attempts timed out in the inherited Light-theme menu wait before reaching panel assertions; the subsequent production run and the development run completed the entire workflow. All test-owned resources were cleaned after every attempt.
