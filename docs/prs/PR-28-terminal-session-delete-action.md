# PR-28 Terminal Session Delete Action

## Starting point

The repository root is `E:/DEV/devstation/next` on `fix/terminal-session-delete-action`. The starting worktree and index were clean. HEAD, the local parent, the remote-tracking parent, the merge base, and the live GitHub branch `feat/service-pre-command-execution` all resolved to `fc6e322cd78ba56d25b8d5523ccc4dd7c1cf29c8`. The parent recorded 292 passing tests and five migrations.

The integrated bottom workspace mounts the terminal workspace and contextual Service Logs. Desktop terminal rows used separate select, rename, and Square termination buttons. The Square button already called the termination mutation directly. The approved parent contained no terminal termination confirmation dialog. The compact dropdown only selected sessions. The mutation already blocked termination while another request was pending, displayed errors inline, and invalidated the list on success. The daemon kept completed sessions in its bounded registry so detail lookups could report exit information. The frontend fell back to the first session when its selection disappeared.

The source audit included the integrated panel, workspace provider, terminal surface, browser client, authenticated gateway, daemon routes, terminal manager and native adapter. It also covered the shared Tooltip and the implementation records for PR-09, PR-12, PR-13, PR-14 and PR-15.

## Behavior

- Desktop rows use the Lucide Trash2 icon and the compact selector offers the same ghost icon action beside each session. Both use **Delete terminal** as the accessible name and shared tooltip. Select, rename, and delete are distinct controls. Enter and Space activate Delete through the native button or Radix menu item.
- Delete sends the row's session ID immediately through the existing authenticated DELETE gateway. The existing single-pending-delete policy applies across both controls and across workspace remounts. A retryable error appears through the existing inline alert and leaves the session available to retry. A session whose ownership remains unresolved stays listed under the existing authoritative state policy.
- The daemon excludes an explicitly deleted session from subsequent lists only after it verifies native cleanup. Individual detail reads still expose the bounded exit record. The frontend removes the confirmed row from the query cache and invalidates the list. A natural exit retains its existing presentation.
- Deleting a background session keeps the active selection, including a newer valid selection made while the request is pending. Deleting the selected session prefers the next surviving row in the original ordering and falls back to the nearest surviving previous row. The final deletion leaves the workspace open on its existing empty state with New terminal available. The desktop restores focus from a removed delete button to the selected tab or New terminal. The compact menu restores focus to its selector.
- The existing native ConPTY control path, Windows Job Object ownership, owned descendant termination, verification and unresolved ownership protections still govern DELETE. The route retains identifier validation, gateway authentication and the existing error contract. WebSocket attachment controls still govern detach and reattach.

## Verification

| Automated suite           | Passed | Failed | Skipped |
| ------------------------- | -----: | -----: | ------: |
| Daemon and native Windows |    255 |      0 |       0 |
| Persistence unit          |     23 |      0 |       0 |
| PostgreSQL integration    |     15 |      0 |       0 |
| Total                     |    293 |      0 |       0 |

The new native regression drives the daemon route with real Windows PowerShell sessions. It checks that a pending deletion remains listed, confirmed native cleanup removes the record from the list, and forced helper loss produces HTTP 409 and retains the unresolved record.

Frontend and daemon TypeScript, ESLint, changed-file Prettier, browser-verifier syntax, frontend production build, daemon build and Git whitespace validation passed. The Windows helper build ran with the daemon build and regression suite. Both databases reported five applied migrations. The seven inherited Prettier warnings documented in PR-27 reproduced on their existing files.

The initial implementation passed in headed Edge. Final production and development verification passed in headless Edge after the headed session dropped pointer input. On Windows build 26300 with Edge 158.0.4370.45, the verifier exercised desktop and compact deletion at 1440×900 and 375×667 in Light, Dark and System. It checked document width, tooltip dismissal, focus restoration, Enter and Space, both adjacent-selection directions, the final empty state after reload, and the retained New terminal action. It also covered rename, resize, maximize, collapse, reattachment to the same instance, live Service Logs and managed-service Square Stop.

The browser injects a delayed, retryable DELETE failure to check duplicate prevention and retry. It also holds real requests to verify that a newer valid selection survives the response and that removing an adjacent session through the authenticated API still leaves the correct next selection. Subsequent deletes reach the real daemon. The verifier checks the daemon's cleanup acknowledgement and confirms that the test-owned PowerShell PID has exited. The native regression separately covers unverified cleanup through forced loss of a fixture's helper. Browser coverage is limited to these two viewport sizes and the tested Windows and Edge versions.

## Cleanup and Git status

The isolated Edge profiles and development build directories were removed. The test database returned zero project, service, pre-command and environment-variable records, and the native supervisor process count was zero. The shared PostgreSQL service remained available. The development server's generated TypeScript configuration edits were restored.

The final source review covered six modified and two new files on `fix/terminal-session-delete-action`. Before staging, HEAD matched the approved parent and the Git index was empty.

## Changed files

| File                                               | Change                                                                                              |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `components/terminals/terminal-workspace.tsx`      | Desktop and compact Delete terminal controls, mutation handling, selection and focus reconciliation |
| `components/terminals/terminal-panel-provider.tsx` | Functional session selection updates                                                                |
| `daemon/src/routes/terminals.ts`                   | Route explicit deletes through the manager's verified list removal                                  |
| `daemon/src/terminals/manager.ts`                  | Exclude explicitly deleted records after verified cleanup and retain bounded detail metadata        |
| `tests/daemon/terminal-delete.test.ts`             | Native route regression for pending, confirmed and unverified cleanup                               |
| `scripts/verify-logs-browser.mjs`                  | Focused Edge workflow and updated labels in existing terminal workflows                             |
| `docs/IMPLEMENTATION_TIMELINE.md`                  | Record PR-28 and move Integrated Discovered Command Execution to PR-29                              |
| `docs/prs/PR-28-terminal-session-delete-action.md` | Audit, implementation and verification record                                                       |
