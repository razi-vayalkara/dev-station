# PR-15: Fix global tooltip interaction behavior

## Starting point

- Repository root: `E:\DEV\devstation\next`
- Branch: `fix/tooltip-interaction-behavior`
- Parent branch: `refactor/remove-standalone-terminal`
- Starting `HEAD` and expected parent commit: `f3740211d6bdb9f8d91541279abc53e4e32eb52f`
- The starting worktree was clean and the parent commit was an ancestor of `HEAD`.
- Automated baseline: 202 passing tests.

## Existing architecture and findings

DevStation uses the shadcn `radix-nova` tooltip wrapper in `components/ui/tooltip.tsx`, backed by `radix-ui` 1.8.1 and `@radix-ui/react-tooltip` 1.4.1. Before this change, four local providers supplied a 350 ms delay in the navbar, status bar, Terminal workspace, and Service Logs workspace. The shared wrapper itself defaulted to zero delay. Tooltip roots were uncontrolled Radix roots, and the theme selector nested a `TooltipTrigger` around a `DropdownMenuTrigger`.

The inventory found tooltips on Settings, Theme, the footer Terminal toggle, workspace Maximize/Restore and Collapse, terminal Refresh/list controls, session rename/terminate actions, and service-log toolbar controls. Native `title` attributes remain on data values, status text, disabled explanatory controls, and resize reset hints; none duplicates a Radix tooltip trigger. Dialog and popover primitives retain Radix focus management. The directory picker has one deliberate component-specific `onCloseAutoFocus` override that restores its browse button and is unrelated to a tooltip trigger.

## Reproduced defects and root causes

Source and event-lifecycle inspection confirmed two separate defects:

1. `TerminalPanelProvider.hidePanel()` explicitly restores focus to the footer Terminal toggle after the Collapse control unmounts. Radix treats that programmatic focus like keyboard focus and opens the footer tooltip, even when Collapse was activated with a pointer.
2. Radix Dropdown Menu restores focus to the Theme trigger after selection. After pointer selection, the tooltip trigger's short-lived internal pointer-down flag has already cleared, so restored focus can open the Theme tooltip.

Radix already closes an open tooltip on trigger pointer-down/click and normally remembers that a pointer move opened it until pointer leave. However, its delayed-open timer belongs to the tooltip root, and its focus handler cannot distinguish intentional keyboard focus from pointer-origin focus restoration. Provider timing alone cannot correct either focus-restoration defect.

A focused Microsoft Edge verifier was added to exercise initial hover, pointer leave, activation before delay, stationary-pointer suppression, collapse focus restoration, theme-menu selection, keyboard focus, Escape, and fresh hover. Visible Edge launched against the untouched development baseline, but the installed browser reproduced the documented PR-08 DevTools timing limitation before DOM assertions: `Page.enable`, direct page commands, and later `Runtime.evaluate` attempts stopped responding. The same limitation occurred after the correction in visible development and isolated production attempts. Those attempts are recorded as failed browser automation, not as interaction passes; no before/after visual result is claimed.

## Shared interaction policy

The application shell now owns one `TooltipProvider` with:

- `delayDuration`: 500 ms
- `skipDelayDuration`: 300 ms
- `disableHoverableContent`: true

The shared `Tooltip` wrapper preserves controlled and uncontrolled roots, `defaultOpen`, `onOpenChange`, portals, positioning, collision handling, animation, semantic styling, and accessible descriptions. `TooltipTrigger` remains ref-forwarding and `asChild` compatible and composes consumer handlers before its policy handlers.

Pointer-down closes the current tooltip and blocks later open requests for that trigger. The block is bounded to the trigger lifecycle and clears on pointer leave, so a stationary pointer cannot reopen the tooltip and a fresh entry can. This also invalidates a pending delayed open without adding per-control timers or document-wide listeners. Unmounting the root removes its Radix portal and pending timer through the existing primitive cleanup.

Focus-triggered opening is allowed only when the browser reports `:focus-visible`. Tab and Shift+Tab therefore preserve keyboard tooltip access and focus rings, while focus returned after a pointer-driven menu, dialog, or panel close does not open a tooltip. Enter and Space still reach the underlying controls, activation closes the tooltip, and Escape retains Radix dismissal behavior. No control is forcibly blurred and no Radix menu/dialog autofocus behavior was disabled.

## Integration impact

- Theme: opening the dropdown dismisses the trigger tooltip; pointer selection cannot reopen it through restored focus. Keyboard selection and focus restoration remain available.
- Terminal workspace: footer toggle, Collapse, Maximize/Restore, Refresh, list visibility, rename, terminate, and creation controls use the shared policy. Collapse still restores focus to the footer control without leaving an obsolete tooltip portal.
- Service Logs: the toolbar uses the same root provider and retains its selected-service SSE mount/unmount lifecycle.
- Dialogs, popovers, and dropdowns: existing Radix modal focus management and triggers are unchanged. Pointer-origin restored focus is filtered only at tooltip triggers.
- Touch: touch pointer-down follows the activation block and cannot create a persistent hover tooltip; Radix continues to ignore touch pointer movement for hover opening.
- Responsive layout, themes, collision handling, the 320 px terminal default, native terminal sessions, service processes, and transport lifecycles are unchanged.

## Automated verification

Final passing totals are **203 passed, zero failed, zero skipped**:

- 172 daemon, Windows-native, layout, and source-policy tests
- 18 persistence tests
- 13 isolated PostgreSQL integration tests

One shared-provider regression was added, increasing the baseline from 202 to 203. The first full daemon run had three unrelated Windows-native timing failures under concurrent load; all three files passed in isolation (52/52), and the complete daemon suite then passed 172/172.

Frontend TypeScript, daemon TypeScript, ESLint, focused browser-verifier syntax, changed-file Prettier validation, Git whitespace validation, and the isolated Next.js 16.4.6 production build pass. The first sandboxed build could not fetch Google Fonts; the approved network-enabled retry compiled, type-checked, and generated all 17 pages. The build used `.next/verification-7815` so it did not disturb the already-running development server.

## Browser verification limitation

The focused verifier uses waits longer than the 500 ms hover delay and contains behavioral assertions for positive hover/keyboard behavior and negative post-activation behavior. In this environment, visible Edge's DevTools connection accepted browser-target commands but stopped responding to page-domain/evaluation commands before interaction assertions in both development and production. This is consistent with the historical PR-08 `Page.enable` limitation, although the failure now also affects direct evaluation fallback attempts.

Consequently, automated browser interaction results are **zero passed, two failed before assertions, zero skipped** (development and production). The source correction, automated suite, and production build are ready for review, but PR-15 should not be described as fully browser-verified until the focused script completes in an Edge environment with a responsive DevTools target.

### Follow-up verification attempt

The established `verify-logs-browser.mjs --terminals --headed` workflow completed in visible development Edge, including its normal terminal and contextual Service Logs interactions. It used an isolated web server, daemon, database fixtures, and browser profile and cleaned them afterward. This proves that the existing CDP route can work on this machine. A dedicated `--tooltip-only` mode was then added to that same verifier to exercise real pointer movement, clicks, tooltip DOM, collapse focus restoration, theme selection, and keyboard focus. Two visible development attempts reached Edge target discovery but timed out on `Page.enable` before the tooltip assertions. The original blocked attempts remain separate above; these new attempts are also failures before assertions. Production tooltip verification has not yet been recovered.

Review found that a later intentional keyboard focus could inherit a pointer activation block until pointer leave. The shared trigger now clears that block on `:focus-visible` focus while still suppressing pointer-origin focus restoration. Static checks pass for this correction, but interactive validation is still required. PR-15 is **not ready for final Git review** under the browser readiness gate. No tooltip behavior is claimed as browser verified by these attempts.

### Integrated verifier recovery and final-source checks

The tooltip-only startup mode was replaced by a reusable tooltip assertion function inside the established `--terminals` workflow. It runs after the existing Edge page connection, CDP domain initialization, navigation, and hydration check, sharing the same page target and profile. The redundant standalone tooltip script was removed. The initial integrated run reached real hover assertions; its immediate absence check encountered the portal's closing animation. The verifier now waits for portal cleanup and then checks sustained absence beyond the 500 ms delay. This retains the delayed-reopen assertion.

Visible **development Edge passed** the integrated tooltip assertions: footer hover and pointer leave; click before delay; stationary-pointer suppression; fresh hover; Collapse tooltip cleanup and focus restoration to the footer without an unwanted tooltip; pointer Theme hover, dismissal, and Light/Dark/System selection without tooltip reopening; keyboard focus tooltip and Escape dismissal. The same run completed the existing native terminal and contextual Service Logs workflow. It used isolated fixture services, terminal sessions, browser profile, daemon, and web server, which its cleanup removed.

The final-source full regression passed **203/203 tests** (172 daemon/native/layout, 18 persistence, 13 PostgreSQL integration), with zero failed or skipped. The isolated production build generated 17 pages. A visible **production Edge** run failed at `Page.enable` before navigation or tooltip assertions. The same CDP method had succeeded in development, so the remaining production limitation is intermittent CDP page-domain startup rather than an observed tooltip failure. Production interactive behavior and the broader keyboard, dialog, controlled-tooltip, and touch scenarios remain unverified. PR-15 **does not meet the final Git review readiness gate**.

### Production acceptance handoff

The unchanged final application source was rebuilt into `.next/verification-7815` and launched through the supported `scripts/web-server.mjs start` listener on loopback at `http://127.0.0.1:7815` (process 40416). HTTP requests to `/settings`, `/projects`, `/ports`, and `/api/daemon/status` returned 200. This establishes production runtime availability, not interactive tooltip acceptance. No browser-control tool independent of the failing CDP initialization was available in this session. The instance remains running so the following checks can be completed manually in visible Edge:

1. On `/settings`, hover footer Terminal; confirm the tooltip appears. Click, keep the pointer still for two seconds, confirm no tooltip returns, then leave and hover again.
2. Hover Collapse panel, click it, and confirm neither its old tooltip nor a footer tooltip appears after focus returns. Reopen and confirm the normal 320 px height and any existing native session.
3. Hover Change theme, open its menu, select Light, Dark, then System by pointer; confirm the tooltip stays closed after each selection and fresh hover still works.
4. After clicking a tooltip trigger, Tab away and Shift+Tab back; confirm the intentional focus tooltip appears. Activate with Enter or Space, then use the theme menu and Escape with keyboard focus restoration intact.
5. Open and cancel Kill Port without entering a port or terminating a process; confirm focus returns appropriately and no tooltip unexpectedly appears.

Configured timing remains 500 ms initial hover and 300 ms skip delay. Precise timing and adjacent-control behavior were not measured in production. Until the manual results are recorded, the production acceptance outcome is **pending**, and PR-15 is **not ready for final Git review**. The temporary production build and process should be removed only after that review; shared PostgreSQL and the existing development server were not changed.

### Final manual production acceptance

The user subsequently confirmed **18 of 18 manual checks passed** in visible production Edge at `http://127.0.0.1:7815`, with zero failures and zero outstanding checks. This is user-reported manual acceptance, not an automated Edge run. The completed checks were: footer intentional hover, click dismissal, two-second stationary-pointer suppression, and fresh-hover reopening (4); Collapse tooltip cleanup, no footer tooltip on restored focus, native terminal-session preservation, and 320 px reopening height (4); Light, Dark, and System pointer selection without unwanted tooltip reopening, plus fresh theme hover (4); Tab/Shift+Tab focus tooltip after a prior click, Enter/Space dismissal, keyboard theme selection, and Escape menu dismissal with focus restoration (4); Kill Port dialog opening and cancellation without an unwanted tooltip or process termination (2).

The isolated production listener returned HTTP 200 for `/settings`, `/projects`, `/ports`, and `/api/daemon/status`, and the production build generated 17 pages. The automated production Edge run remains historically failed at `Page.enable` before navigation; no screenshot or automated interaction result is claimed. The configured 500 ms initial hover and 300 ms skip delay were not independently timed in a browser. The final-source regression remained **203 passed, zero failed, zero skipped**. Manual production acceptance satisfies the remaining user-facing gate for this PR, so it is ready for final source review and Git finalization.

## Runtime, dependencies, and cleanup

No dependency, lockfile, Prisma schema, migration, backend API, daemon runtime, native helper, WebSocket, SSE, terminal runtime, or service runtime change is included. The verifier stops only processes it creates and removes its isolated Edge profile. Test-owned database records and native process fixtures were cleaned by their existing suites; shared PostgreSQL and the pre-existing development server were not stopped. The isolated production output is removed after verification.
