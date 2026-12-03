# PR-23 Home and Navigation UI Refinements

## Baseline and architecture

The Git root is `E:/DEV/devstation/next`. The working tree and index were clean on `refactor/home-navigation-layout`. HEAD and the local `refactor/workspace-ui-refinements` tip both resolved to `0eb194a1a2ddb87b828a687c31f6270ed458813f`, and Git confirmed ancestry. PR-22 recorded 265 passing tests, including 36 discovery tests.

The product specification, architecture, design system, implementation timeline, development workflow, and PR-16, PR-17, PR-18, and PR-22 records establish the scope. The installed Next.js layouts and pages guide describes the persistent shell around route content.

Home and the legacy create route render `HomeWorkspace`. Its private Open Project selector is the only consumer of that selector implementation. Recent links use the shared project collection and browser-local history. Project and service routes record visits after resolving their data. `MainScrollArea` is the route scroll owner. The integrated terminal or logs panel is its in-flow sibling and the scroll area is hidden when the panel is maximized.

`MainWorkspaceHeader` renders route-specific inline breadcrumb markup with slash separators and a project link from service details. The repository is configured for shadcn Radix Nova and has no checked-in Breadcrumb primitive at the parent. Desktop and drawer use the same `ProjectsContextualSidebar`. Its project links are 36 px high and its Add Project button used the smaller ghost button and opened the default create form. `ProjectManagementDialogProvider` offers both the default form and the directory-focused variant.

## Approved scope and verification plan

Remove the private Home chooser, center the existing welcome group in the scroll area, adopt shadcn breadcrumb primitives, and add and align the two shared sidebar management actions. Verify the route and dialog behavior in both Edge runtime modes, measure rendered geometry across the seven viewport sizes and three themes, and run the full regression, build and migration checks. Use the isolated test database and established native and discovery verifiers.

## Implementation

Home retains Create Project, Add Existing Project, and five possible recent links. The welcome group keeps its 672 px maximum width, typography, and internal spacing. A full-available-height Home wrapper gives the group automatic vertical margins. Those margins collapse when the group exceeds the padded main area, so the main scroller starts above the heading. The shell still hides main content when the bottom workspace is maximized.

The header uses the [configured shadcn Radix Nova breadcrumb primitives](https://ui.shadcn.com/docs/components/radix/breadcrumb). The list applies regular small text to all items. The current page retains foreground color, heading semantics, and `aria-current="page"`. The project ancestor on service details remains a link. Slash separators are decorative, and long project and service labels can truncate within the header.

Create Project and Add Project share the existing project link's 36 px height, text style, icon size, radius, hover and focus treatment. They stay above the scrollable project results and are available during search. Create opens the existing registration form. Add opens the same form at the directory field. Desktop actions return focus to the button, and drawer actions return focus to the workspace's navigation opener after dismissing the drawer and the shared dialog.

## Changed-file inventory

| File                                                  | Change                                                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `components/projects/home-workspace.tsx`              | Remove the private selector, center the welcome group, restore focus to Start actions |
| `components/app-shell/main-workspace-header.tsx`      | Render route breadcrumbs with shared primitives                                       |
| `components/ui/breadcrumb.tsx`                        | Add the used Radix Nova breadcrumb primitives                                         |
| `components/projects/projects-contextual-sidebar.tsx` | Share project-row styling and constrain long labels in the sidebar                    |
| `components/app-shell/app-shell.tsx`                  | Hand off from the responsive drawer to the shared dialog and restore focus            |
| `components/projects/project-management-dialogs.tsx`  | Pass optional focus restoration through both registration variants                    |
| `scripts/verify-project-ui.mjs`                       | Rendered route, layout, dialog, long-name sidebar, and keyboard checks                |
| `tests/daemon/home-workspace.test.ts`                 | Cover preserved Home routes and recency after selector removal                        |
| `tests/daemon/application-shell-layout.test.ts`       | Keep the Home width contract                                                          |
| `tests/daemon/modal-management-workflows.test.ts`     | Check both sidebar launchers delegate to the shared provider                          |
| `docs/ARCHITECTURE.md`                                | Describe the current Home project-collection consumer                                 |
| `docs/DESIGN_SYSTEM.md`                               | Document Home, breadcrumb, and sidebar conventions                                    |
| `docs/PRODUCT_SPECIFICATION.md`                       | Update Home and Projects sidebar behavior                                             |
| `docs/IMPLEMENTATION_TIMELINE.md`                     | Record PR-23 and move discovered command execution to PR-24                           |
| `docs/prs/PR-23-home-navigation-layout.md`            | Audit, implementation and verification report                                         |

## Regression and build verification

| Check                                         | Result                                                         |
| --------------------------------------------- | -------------------------------------------------------------- |
| Daemon and source tests                       | 229 passed, including 36 discovery tests                       |
| Persistence unit tests                        | 22 passed                                                      |
| Isolated PostgreSQL integration tests         | 14 passed                                                      |
| Total                                         | 265 passed, zero failed, zero skipped                          |
| Frontend and daemon TypeScript, ESLint        | Passed                                                         |
| Frontend production build                     | Passed, 17 static pages generated                              |
| Daemon production build                       | Passed, including the Windows supervisor and Prisma generation |
| Prisma schema validation and migration status | Both databases current on four migrations                      |

The dependency manifest and lockfile match the parent. Installed versions are cross-spawn 7.1.2, Prisma 7.10.1, and Effect 3.20.0. The inherited audit recorded zero critical findings and three high package findings through Effect. This verification used that recorded audit. The existing Prettier failure in `docs/DAEMON.md` remains.

The full suite passed initially and on the final isolated rerun. One daemon-only rerun recorded 228 passes and one failure without retaining the failure details. The final serial daemon run passed all 229.

## Edge layout and workflows

The development and production project verifiers passed in headless Microsoft Edge 158.0.4370.45. Both checked Home and the breadcrumbs on the project and nested service routes across the full viewport matrix in Light, Dark, and System. Ports and Settings were checked at a representative desktop width. System followed both emulated light and dark preferences. Registration, directory selection, duplicate validation, recency and navigation, no-match search, modal keyboard interaction and focus restoration, daemon recovery, and the inherited project and environment UI assertions passed. One earlier production run timed out opening a service removal confirmation. The subsequent run passed the same assertion.

The five-recent fixture included long names and paths. Both modes returned the same measurements in CSS pixels. The document had zero horizontal overflow in all 21 theme and viewport combinations per mode. Short-height cases reached both the heading and the bottom of the welcome group through the main scroll area. The 24 px and 32 px top insets are the existing responsive main padding.

| Viewport    | Main height | Welcome group height | Space above | Space below | Main scroll range |
| ----------- | ----------: | -------------------: | ----------: | ----------: | ----------------: |
| 320 × 500   |         395 |                  568 |          24 |        -197 |               221 |
| 375 × 667   |         582 |                  548 |          24 |          10 |                14 |
| 768 × 600   |         515 |                  548 |          32 |         -65 |                97 |
| 1023 × 768  |         683 |                  548 |        67.5 |        67.5 |                 0 |
| 1024 × 768  |         683 |                  548 |        67.5 |        67.5 |                 0 |
| 1440 × 900  |         815 |                  548 |       133.5 |       133.5 |                 0 |
| 1920 × 1080 |         995 |                  548 |       223.5 |       223.5 |                 0 |

The above/below difference was **0 px** in every fitting case. Other measured gaps were 55 px on each side of the initial empty state, 351.5 px on each side with six registered projects and no recent history, 335.5 px for one recent and 217.5 px for two. Daemon failure and recovery retained 351.5 px gaps. The fixture seeded six recent IDs and confirmed that Home displays five. At 320 px, both names and paths truncated inside the group.

At 1440 × 900, the closed terminal left 815 px of main height. Opening the terminal reduced it to 495 px and keyboard resizing reduced it to 485 px. The main scroller remained usable. Maximizing hid main content, Restore returned the 485 px allocation, and closing returned the 815 px allocation and 133.5 px gaps.

Every breadcrumb text item measured **14 px and weight 400** in the five tested route contexts. The long nested service label truncated at 320 px, where Enter on the project breadcrumb navigated back to the project. Slash separators were hidden from assistive technology, the current item exposed `aria-current="page"`, and the foreground and muted ancestor colors differed.

Project links, Create Project, and Add Project each measured **36 px** in the desktop sidebar and the open drawer, with 16 × 16 px icons, 14 px/400 text, 8 px left padding and the existing 36 px right gutter. Both actions stayed visible on unmatched search. The keyboard checks opened both sidebar actions on desktop from project details and in the 375 × 667 drawer from Home. Add focused the directory input. Create used the default dialog focus. Closing returned focus to the corresponding desktop launcher or the drawer opener.

The native layout check confirmed the 56 px rail and 256 px desktop sidebar at the established 1024 px breakpoint. The project UI verifier also checked the PR-22 section borders and service dividers, responsive directory actions, authorized environment reveal and copying, persisted locking, profile isolation and process launches.

### Screenshots

- [Development desktop Home](../../../home-navigation-screenshots/dev-home-navigation-light-1440.png)
- [Development short Home](../../../home-navigation-screenshots/dev-home-navigation-dark-320.png)
- [Development Projects drawer](../../../home-navigation-screenshots/dev-home-navigation-drawer-dark-375.png)
- [Development narrow nested breadcrumb](../../../home-navigation-screenshots/dev-home-navigation-breadcrumb-320.png)
- [Production desktop Home](../../../home-navigation-screenshots/start-home-navigation-light-1440.png)
- [Production short Home](../../../home-navigation-screenshots/start-home-navigation-dark-320.png)
- [Production Projects drawer](../../../home-navigation-screenshots/start-home-navigation-drawer-dark-375.png)
- [Production narrow nested breadcrumb](../../../home-navigation-screenshots/start-home-navigation-breadcrumb-320.png)

## Native workspace and discovery

The native workspace verifier passed in headless Edge in development and production. It launched project-scoped PowerShell, checked real command output and session continuity across project dialogs and navigation, and verified refresh, termination and viewer detachment. It exercised contextual Service Logs and the existing tooltip hover, focus and dismissal checks. At 768 × 600, maximized Service Logs occupied 515 px between the header and status bar with main content hidden. Both modes checked terminal layout and maximization across the seven established viewport sizes.

Discovery passed against seven fixtures in both modes. It verified automatic detection, searchable and filterable commands, clipboard copying, manual Rescan after manifest edits and deletions, ownership, missing directories, junction rejection and restoration, warnings, and daemon recovery. The near-limit Python requirements Rescan took 312 ms in development and 275 ms in production. Discovery opened zero terminals and started zero managed processes.

## Final source review

Review covered all 15 files and the four production screenshots for desktop Home, short Home, the Projects drawer, and narrow breadcrumbs. The live parent branch resolved to the approved commit. The patch is limited to the Home welcome area, workspace header and shared sidebar registration workflows, their verification, and documentation. The dependency files and the persistence, daemon, discovery and transport source match the parent.

### Long project names

The approved parent uses the same implicit project grid column, 36 px link, truncated label, and right-aligned context trigger as the initial PR-23 implementation. An isolated production Edge fixture with a 118-character name reproduced that layout before the final correction. The sidebar scroller grew to 982 px in both presentations, against a client width of 255 px at 1440 × 900 and 319 px at 375 × 667. The document stayed at the viewport width. The row could be opened, but its context trigger was outside the visible sidebar.

The final sidebar gives its grid one shrinkable column. The existing label ellipsis takes effect, the full name remains in the link text and title, and the context trigger stays visible. Applying the column constraint in the isolated fixture reduced the scroll widths to their respective client widths and kept the 36 px row height. The fixture opened the row menu and navigated through Open Project in both presentations. The project verifier now checks for sidebar overflow, truncation, and context-menu access.

The development and production headless UI matrices both passed after the sidebar correction with the same Home and breadcrumb measurements. An initial production rerun reached Home before the preceding project visit had been recorded. The verifier now waits for the resolved visit before leaving the project, and the production rerun passed the existing exact-order assertion. Both production builds and the frontend and daemon TypeScript checks were repeated. The final regression rerun on the reviewed source passed all 265 tests, including all 36 discovery tests, with zero failures or skips.

- [Final production desktop Home](../../../home-navigation-final-screenshots/start-home-navigation-light-1440.png)
- [Final production short Home](../../../home-navigation-final-screenshots/start-home-navigation-dark-320.png)
- [Final production Projects drawer](../../../home-navigation-final-screenshots/start-home-navigation-drawer-dark-375.png)
- [Final production narrow breadcrumb](../../../home-navigation-final-screenshots/start-home-navigation-breadcrumb-320.png)

## Verification limitations

The initial sandboxed headed attempts stopped at DevTools `Page.enable`, before application assertions. PR-21 and PR-22 separately document intermittent headed footer-tooltip exit timeouts. A single headed production retry during final review passed startup, the existing pointer and keyboard tooltip assertions, the native PowerShell and Service Logs flows, and terminal layout at the seven established viewports. The full project UI and discovery matrices used headless Edge.

## Cleanup and branch state

The browser fixtures removed their isolated projects and services, temporary directories, browser profiles and server processes. The verification found zero fixture directories, isolated Next.js builds or matching fixture processes. The generated verification includes in `tsconfig.json` were removed, and the local screenshots are retained for review.

The development database retained its one project, one service and zero environment rows. The test database contained zero projects, services and environment rows after verification. Both databases still reported all four migrations current.

Before staging, `refactor/home-navigation-layout` resolved to the approved parent `0eb194a1a2ddb87b828a687c31f6270ed458813f`, and the Git index was empty. The review inventory contains the 15 paths above. PR-24 remains the next planned phase in the implementation timeline.
