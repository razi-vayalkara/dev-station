# PR-01 Frontend Foundation

## Branch and scope

The implementation branch is `feat/frontend-foundation` and its base is `main`. Both pointed to `ab24fff` at implementation start. This phase delivers the application shell, routes, theme control, shared states, and the Kill Port dialog interface.

Project registration, persistence, directory access, daemon integration, service execution, port operations, PowerShell, WebSockets, and real-time logs remain in their respective later phases. TanStack Query is deferred until there is an asynchronous API consumer. Zustand is deferred until shared client state requires it.

## Implementation

- `app/layout.tsx` retains Inter and Geist Mono and composes the existing theme provider with the shared shell. Theme preference uses next-themes storage and system detection. The theme menu keeps a stable trigger during hydration. The global `d` shortcut was removed.
- `components/app-shell/` owns navigation, the theme menu, viewport layout, and the bottom status bar. The desktop header is approximately 56px. On narrower screens, the destination links wrap to a second row. The shell includes a skip link, has one main scroll area, and allows individual routes to choose their content width.
- `components/shared/` provides the page header and empty or unavailable state used across routes. The project detail segment has a loading skeleton and the root route segment has a retryable error boundary.
- `components/ports/kill-port-dialog.tsx` uses the generated Radix dialog and input. It validates decimal whole numbers from 1 through 65535 and exposes validation feedback through the labeled input. The termination button is disabled and the dialog states that process lookup and termination require the daemon.
- `components/ui/` gained Dialog, Dropdown Menu, Tooltip, Input, and Skeleton via the existing shadcn CLI. These use existing dependencies. The Button, manifest, lockfile, shadcn configuration, and global theme tokens match the baseline.

## Routes

| Route | Behavior |
| --- | --- |
| `/` | Redirects to `/projects`. |
| `/projects` | Shows the projects empty state and links to Add Project. |
| `/projects/new` | Explains the requirements for directory selection and registration. |
| `/projects/[projectId]` | Shows an unavailable detail state with a return link. |
| `/terminal` | Provides a full-width PowerShell workspace foundation and explains the daemon requirement. |
| `/ports` | Explains that live port inspection requires the daemon. |
| `/settings` | Explains where to change the persisted theme preference. |

All destination routes include the shared shell and Kill Port trigger. Projects remains active on project detail and registration URLs. The bottom status bar displays Daemon not configured, Local workspace, and Frontend only.

## Verification

- `npm.cmd run lint` passed.
- `npx.cmd tsc --noEmit` passed.
- `npm.cmd run build` passed and included all seven requested routes.
- `git diff --check` passed for tracked changes. A separate whitespace check covered the new files.
- Headless Chrome against the production build confirmed the HTTP 307 redirect, all six destination routes with the shared shell and Kill Port, and the active Projects link on both nested URLs.
- Chrome confirmed Light, Dark, and System selection, persistence across reload, and response to system color changes.
- At 320px and 1440px, Chrome confirmed no horizontal overflow on the Projects shell and exercised keyboard opening, input focus, focus trapping, Escape dismissal, and trigger focus restoration. The dialog accepted ports 1 and 65535, rejected zero, out-of-range, decimal, exponent, and alphabetic input, and kept termination disabled.
- The Chrome run recorded zero console errors, uncaught exceptions, or API requests. Visual theme flashing, a screen reader pass, and the loading and error fallback paths were not exercised.
- Before a future commit, stage reviewed paths explicitly and inspect `git status`, `git diff --cached --stat`, and `git diff --cached --check`.
