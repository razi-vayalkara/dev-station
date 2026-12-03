# PR-22 Workspace UI Refinements

## Baseline and architecture

The Git root is `E:/DEV/devstation/next`. The initial branch was `refactor/workspace-ui-refinements` with a clean worktree and empty index. Its HEAD, merge base, and local `feat/service-stack-discovery` tip all resolved to `2d3103b34cf7b6d10590bbd650130c1d9226f5c9`. The parent recorded 265 passing automated tests, including 36 discovery tests.

The audit covered the product, architecture, design system, timeline, development workflow, and PR-16, PR-19, PR-20, and PR-21 design records. The app shell owns navigation, the route heading and breadcrumbs, and the integrated terminal workspace. The project details client view owned an inline action group ahead of the existing Root Directory section. Services used compact flat rows with adjacent-only separators. Nested service details and compact rows share service controls, including the Environment Variables dialog. The editor previously used separately outlined inputs and a sensitivity checkbox. The repository has shared shadcn buttons, inputs, dialogs, dropdowns, and tooltips. A native table with column headers and a full-width footer supplies table semantics.

## Workspace layout

Root Directory keeps the registered path, availability, Created and Modified formatting. Edit and Remove are compact ghost icons in the top right. The action menu replaces both below 360 px of content width, equivalent to 402 px of outer width with 20 px padding and 1 px borders. With both desktop buttons and the heading gap, that threshold leaves 280 px for the directory label and path. The menu uses existing destructive styling and calls the shared dialogs. Focus returns to a visible entry point when a dialog closes. Open Terminal and Copy Path are labeled ghost actions below the metadata. The former passes the current project identity into the integrated terminal provider. The latter uses the complete saved path and announces the result.

Services shares the Root Directory border, radius, and background. The outer boundary encloses the header, bulk actions, Add Service, and all loading, error, empty, and populated states. One divider separates the header from the content. Subsequent compact rows use a single divider and the last row meets the outer border. Existing runtime status and service controls remain in the rows.

## Environment editor and security

The existing shared modal keeps its 820 px desktop cap, viewport-limited height, service context, profile tabs, and Save Changes and Cancel actions. The Variable, Value, and Actions columns use a fixed-layout semantic table with flexible key and value widths, 36 px editable input height, visible keyboard focus, and field-associated validation. Long values stay within the inputs. The table confines horizontal overflow below a 248 px minimum. The body owns vertical scrolling and the footer remains accessible. A centered Add variable ghost button occupies the footer row and focuses the new key cell. Rows use the existing action affordances for visibility, locking, and deletion. The existing Copy value control follows those three actions.

Visibility is transient. Sensitive saved rows arrive without plaintext and use the existing authenticated per-row reveal or copy route. Hiding clears an unchanged revealed secret from the draft. Profile drafts remain isolated and dismissal discards the in-memory values. New rows start visible while being typed and save as sensitive. Existing rows retain their stored sensitivity. Removing the checkbox leaves encrypted persistence and API response rules intact. Persisted lock and unlock use the existing revisioned operation. Locked rows retain reveal and copy access while editing and deletion are restricted. Deleting an unlocked row remains a draft change until Save. Saves still apply one transaction per dirty profile, so a multi-profile save can partially succeed.

The patch changes presentation and browser verification. The existing gateway, database, runtime, and discovery implementation carry forward. That includes the authoritative project root, junction and manifest containment, parser deadlines, TOML isolation, scan admission, and package-manager contract validation.

## Verification

The automated regression run passed 229 daemon tests, including 36 discovery tests, 22 persistence unit tests, and 14 PostgreSQL integration tests. The total is 265 passed, zero failed and zero skipped. Frontend and daemon TypeScript, ESLint, both production builds, browser script syntax, and Prisma schema validation passed. Both databases reported all four migrations current. Changed-file Prettier passed. The inherited API table formatting failure in `docs/DAEMON.md` remains.

The dependency manifest and lockfile are unchanged. Installed versions still include cross-spawn 7.1.2, Prisma 7.10.1, and Effect 3.20.0. The inherited PR-21 audit recorded zero critical findings, three high package findings through Effect, and zero newly introduced findings. This phase reused that audit record.

Browser verification uses isolated registered projects and services in `devstation_test`, synthetic values, and headless Microsoft Edge 158.0.4370.45 through the repository verifiers. The project UI verifier exercises edit and removal identity and restrictions, menu focus restoration including a resize while open, tooltip interactions, full-path clipboard copying, and matched workspace borders. The environment matrix exercises duplicate and reserved-name validation, isolated drafts and reveal responses, protected new rows and legacy sensitivity, lock behavior, Save and Cancel, and actual launches in both profiles.

### Responsive measurements

All dimensions are CSS pixels. The project and the populated editor were measured in Light, Dark, and System. The document width matched the viewport in each row. The action and persistence workflows ran at representative sizes.

| Viewport    | Workspace | Inline Projects sidebar | Root Directory | Actions | Modal | Table |
| ----------- | --------: | ----------------------: | -------------: | ------- | ----: | ----: |
| 320 × 500   |       264 |                       0 |            217 | Menu    |   288 |   254 |
| 375 × 667   |       319 |                       0 |            272 | Menu    |   343 |   309 |
| 768 × 600   |       712 |                       0 |            649 | Icons   |   768 |   734 |
| 1023 × 768  |       967 |                       0 |            919 | Icons   |   820 |   786 |
| 1024 × 768  |       712 |                     256 |            649 | Icons   |   820 |   786 |
| 1440 × 900  |      1128 |                     256 |           1080 | Icons   |   820 |   786 |
| 1920 × 1080 |      1608 |                     256 |           1560 | Icons   |   820 |   786 |

The narrow action trigger appeared at 504 px of viewport width and the direct actions appeared at 505 px in the fixture. At 1024 px with the sidebar collapsed, Root Directory measured 920 px with 878 px available inside its border and padding. Table overflow was zero across the matrix. A separate 280 px stress case with enough rows to require vertical scrolling had 49 px of table-local horizontal overflow and zero document overflow. At 320 × 500, the crowded editor scrolled its body and retained access to Add variable and Cancel.

### Native workspace and discovery

The dedicated native workspace verifier passed in headless Edge against both runtime modes. It launched and checked project-scoped PowerShell, exercised contextual Service Logs, tested project modal continuity and native termination and detachment, and checked hover, keyboard focus, activation dismissal, and focus restoration under the shared tooltip policy. The initial headed production attempt timed out while waiting for the footer tooltip to disappear after a DevTools pointer move. PR-21 recorded the same step timing out in headed development. Final review reran the headed production verifier with the original assertions and it passed, including the footer exit, hover, keyboard focus, activation dismissal, and the full native workspace scenario. The timeout's cause remains unconfirmed. The shared tooltip implementation and footer control match the parent source.

The discovery verifier passed against development and production across seven real service fixtures. It exercised automatic detection, command filtering and search, clipboard copying, manifest evidence and warnings, Rescan after edits and deletions, ownership, missing directories, junction rejection and restoration, and daemon recovery. The measured near-limit Python requirements rescan was 235 ms in development and 265 ms in production. The verifier checked that scans opened zero terminals and started zero managed executions.

Development's sandbox denied the external Google Fonts request and the dev server used its existing fallback. Production built successfully and supplied the bundled font assets.

| Microsoft Edge check                                     | Development   | Production                                                       |
| -------------------------------------------------------- | ------------- | ---------------------------------------------------------------- |
| Project and Environment Variables                        | Headless pass | Headless pass                                                    |
| Native PowerShell, contextual Service Logs, and tooltips | Headless pass | Headless pass. Headed retry passed after initial tooltip timeout |
| Automatic discovery and recovery                         | Headless pass | Headless pass                                                    |

### Screenshots

The Edge fixture captured Light and Dark at representative desktop and narrow widths. The captures use synthetic fixture data and live outside the Git worktree in `E:/DEV/devstation/workspace-ui-screenshots`. The filenames identify the Next.js mode, view, theme, and viewport width.

- [Production desktop project](../../../workspace-ui-screenshots/start-project-light-1440.png)
- [Production narrow project actions](../../../workspace-ui-screenshots/start-project-actions-375.png)
- [Production desktop editor](../../../workspace-ui-screenshots/start-environment-dark-1440.png)
- [Production narrow editor](../../../workspace-ui-screenshots/start-environment-light-320.png)
- [Development desktop project](../../../workspace-ui-screenshots/dev-project-light-1440.png)
- [Development narrow editor](../../../workspace-ui-screenshots/dev-environment-light-320.png)

## Changed-file inventory

| File                                                   | Change                                                                     |
| ------------------------------------------------------ | -------------------------------------------------------------------------- |
| `components/projects/project-details.tsx`              | Root Directory layout, action menu, focus, clipboard feedback              |
| `components/projects/project-management-dialogs.tsx`   | Focus restoration for edit entry points                                    |
| `components/projects/remove-project-dialog.tsx`        | Shared removal dialog supports controlled launch and focus restoration     |
| `components/services/services-section.tsx`             | Matching boundary and header divider                                       |
| `components/services/service-controls.tsx`             | Environment dialog trigger focus                                           |
| `components/services/environment-variables-dialog.tsx` | Semantic table, validation, and protected defaults                         |
| `components/terminals/project-terminal-drawer.tsx`     | Labeled ghost action                                                       |
| `scripts/verify-project-ui.mjs`                        | Rendered interaction and layout assertions, optional screenshots           |
| `scripts/verify-logs-browser.mjs`                      | Excludes the environment-encryption key from the Edge process environment  |
| `tests/daemon/application-shell-layout.test.ts`        | Retains compact service contracts with rendered boundaries covered in Edge |
| `tests/daemon/modal-management-workflows.test.ts`      | Accepts the edit dialog's focus callback                                   |
| `docs/DESIGN_SYSTEM.md`                                | Workspace and table conventions                                            |
| `docs/PRODUCT_SPECIFICATION.md`                        | Project and environment workflows                                          |
| `docs/IMPLEMENTATION_TIMELINE.md`                      | Roadmap through PR-23                                                      |
| `docs/prs/PR-22-workspace-ui-refinements.md`           | Audit, implementation, and verification record                             |

## Cleanup and source review

After verification, the test database contained zero projects, services, and environment rows. The development database still had its original project and service, with zero environment rows. The browser fixtures, profiles, and isolated Next.js build directories were gone, and the process check found zero fixture-owned processes. The native verifier reported session termination and detachment. The generated verification entries in `tsconfig.json` were cleared. The screenshots are the retained verification artifacts.

Final review inspected all 15 paths, the four production screenshots, and the breakpoint and theme measurements. The live parent branch resolved to the approved commit. An in-flight reveal or copy captures the project, service, profile, and row identity at the action. Switching tabs keeps those identities, and a reveal response updates only its originating profile and row. Copying an unchanged saved sensitive value requests the authorized reveal even when the editor already displays it. Draft edits can copy their own input locally. The review retained the existing implementation and reused the recorded regression and build results. Frontend and daemon TypeScript, ESLint, browser script syntax, Prisma validation, migration status, and changed-file formatting and whitespace checks were rechecked for finalization.
