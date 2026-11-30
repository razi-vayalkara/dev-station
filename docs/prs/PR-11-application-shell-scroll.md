# PR-11: Fixed application shell and scroll layout

## Existing issue

The shared shell used `min-h-svh`. Long route content could therefore increase the shell and document height, making the browser document scroll. Navigation and the status bar moved out of view with that document scroll. The terminal workspace also calculated its height from `100vh` and imposed a 32 rem minimum even though it lived below the navigation, page heading, shell padding, and status bar.

## Correction

- Constrain the shared shell to the dynamic viewport with a vertical `h-dvh` flex layout and hidden shell overflow.
- Keep the existing navigation and status bar as non-shrinking flex items.
- Make `main` the single route-content scroll owner with `min-h-0`, `min-w-0`, vertical auto overflow, and horizontal overflow prevention.
- Prevent `html` and `body` from becoming document scroll containers with `overflow: clip`, and pin the body to the viewport so programmatic document scrolling cannot displace the shell.
- Reset the main scroll container to its origin when the pathname changes. Query-only changes retain position; browser back/forward navigation to a different pathname follows the same predictable reset policy.
- Let the terminal route and workspace consume the height supplied by the shell instead of calculating another viewport-relative height.
- Bound the custom directory picker to the dynamic viewport and retain internal vertical scrolling in short windows.

Existing port dialogs, folder browsing, service logs, dropdowns, selects, tooltips, and terminal drawers retain their intentional internal scrolling and Radix portal behavior.

## Affected files

- `app/globals.css`
- `app/terminal/page.tsx`
- `components/app-shell/app-shell.tsx`
- `components/app-shell/main-scroll-area.tsx`
- `components/app-shell/global-navbar.tsx`
- `components/app-shell/status-bar.tsx`
- `components/terminals/terminal-workspace.tsx`
- `components/projects/directory-selector.tsx`
- `docs/ARCHITECTURE.md`
- `docs/DESIGN_SYSTEM.md`
- `docs/prs/PR-11-application-shell-scroll.md`
- `scripts/verify-shell-browser.mjs`
- `tests/daemon/application-shell-layout.test.ts`

## Acceptance criteria

- The document does not scroll vertically or horizontally.
- Navigation and the status bar remain visible at every application route and supported viewport size.
- Long route content scrolls inside `main`; short content does not create a scrollbar.
- Route navigation starts the new pathname at the top of `main`.
- The terminal fills available main content height while xterm retains its own scrollback and resize behavior.
- The project terminal drawer, log viewer, directory picker, dialogs, and port menus retain independent scrolling and portal layering.
- Automated checks, production build, development/production rendering, and Edge DOM measurements pass with no dependency or database changes.

## Verification

### Rendered Microsoft Edge

The source-built production runtime and the existing development runtime both passed the same DOM measurement workflow across `/projects`, `/projects/new`, `/projects/[projectId]`, `/terminal`, `/ports`, and `/settings` at 320x500, 375x667, 768x600, 1024x768, 1440x900, and 1920x1080. The project detail measurement uses a placeholder ID to exercise the shared shell on the dynamic route.

At 320 px the responsive navigation occupied 98 px and the status bar began at 445 px in the 500 px viewport. At widths of 768 px and above the navigation occupied 57 px. For example, the 900 px viewport placed main between 57 and 867 px. The verifier measures the natural scroll range before adding a spacer. It checks that main can reach its natural scroll limit and that content fits its available width. The separate spacer check scrolls main to 240 px and confirms that both window scroll offsets remain zero and both bars keep their positions. Direct attempts to scroll the document also leave both offsets at zero. Document width and height match the viewport.

At 320x500, the directory picker (8-312 px horizontally, 28-472 px vertically), theme menu, Kill Port dialog, and terminal drawer all remained within the viewport. Each opened and closed through rendered pointer/keyboard interaction, document scroll remained zero, and the directory picker retained internal scrolling. Radix portals remain outside the clipped shell node.

The terminal route had no natural outer main scrollbar at all tested sizes. Its workspace now follows the shell flex height; `TerminalSurface` retains the existing `min-h-0`, overflow boundary, `ResizeObserver`, xterm fit addon, WebSocket, session, and detach logic. The drawer retains its portal, bounded dynamic-viewport height, internal terminal, and resize behavior. Service log source was unchanged: its dialog remains viewport-bounded and its output region remains `min-h-0 flex-1 overflow-auto`, so SSE, search, pause, wrapping, auto-scroll, copy, and clear behavior retain their existing ownership and automated coverage.

### Automated and build checks

- Final automated total: **194 passed, zero failed, zero skipped** (164 daemon/Windows/layout, 17 persistence unit, and 13 PostgreSQL integration tests). This preserves the 191-test baseline and adds three layout checks.
- One earlier full run recorded 192 passes and one failure because the inherited slow-native-input fixture did not happen to reach backpressure. Its focused nine-test file passed immediately afterward, and two subsequent complete daemon runs passed 163/163 and then 164/164 after the third layout test was added.
- Frontend TypeScript, daemon TypeScript, ESLint, verifier syntax, and `git diff --check`: passed.
- Next.js production build: passed with all 18 application pages generated.
- Development: the existing unrelated server at port 7700 was preserved and passed the Edge workflow after HMR compilation.
- Production: an isolated source-built server at port 43111 passed the Edge workflow and was stopped after verification.

### Remaining limitations

- Pathname changes intentionally reset main scroll to the top. Query-only changes keep their position. Browser back/forward navigation across different pathnames also resets rather than restoring a historical element scroll position.
- The PR-specific browser run measured the terminal route and opened the global terminal drawer without attaching a live terminal. The service log viewer and populated project detail were reviewed in source. Live terminal and service-log transport evidence comes from the existing regression suite and prior PR-10 browser runs.

No dependencies, lockfile entries, Prisma schema, migrations, database data, daemon runtime behavior, or native helper source changed.
