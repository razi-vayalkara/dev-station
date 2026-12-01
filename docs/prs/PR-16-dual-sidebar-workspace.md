# PR-16: Dual-sidebar application shell redesign

## Stage and scope

This document records the source analysis, approved implementation plan, and final implementation evidence for the dual-sidebar application shell. The six planning decisions were explicitly approved for implementation after the initial analysis stage.

The later shell refinement supersedes every adjustable 200–400 px Projects sidebar width, resize handle, keyboard resize, and width persistence requirement in the planning sections below. The final desktop width is fixed at 256 px. The desktop collapsed preference and responsive drawer remain. The dark application base resolves to the existing `--sidebar` token; Light mode is unchanged. Terminal height, terminal session-list, and Service Logs list resizing remain supported.

Sections through “Approved implementation decisions” preserve the pre-implementation analysis and proposal as historical context. The implementation and final refinement records near the end describe the delivered source and verification.

The intended implementation remains one pull request on `feat/dual-sidebar-workspace`. It replaces the horizontal global navigation with a desktop-oriented primary rail and contextual Projects sidebar while preserving the existing routes, runtime boundaries, integrated bottom workspace, full-width status bar, security controls, and browser-local presentation architecture.

## Repository and ancestry verification

Repository preflight was performed from `E:/DEV/devstation/next`.

| Check                  | Result                                                                             |
| ---------------------- | ---------------------------------------------------------------------------------- |
| Git root               | `E:/DEV/devstation/next`                                                           |
| Current branch         | `feat/dual-sidebar-workspace`                                                      |
| Current `HEAD`         | `7da2b37f6020a0ce07bdeaf1ae8905bf14a85530`                                         |
| Expected parent branch | `fix/tooltip-interaction-behavior`                                                 |
| Parent branch tip      | `7da2b37f6020a0ce07bdeaf1ae8905bf14a85530`                                         |
| Merge base with parent | `7da2b37f6020a0ce07bdeaf1ae8905bf14a85530`                                         |
| Starting worktree      | Clean                                                                              |
| Starting index         | Empty                                                                              |
| Remote                 | `origin` -> `https://github.com/razi-vayalkara/dev-station.git` for fetch and push |

The feature branch is therefore correctly stacked exactly on the expected parent commit. The branch was not recreated, switched, rebased, staged, committed, pushed, or merged.

## Sources reviewed

The analysis reviewed the current source and the requested project documentation:

- Product, architecture, design system, timeline, development workflow, database, and daemon documentation.
- PR-04, PR-06, and PR-08 through PR-15 implementation records.
- Root layout, providers, shell components, global styles, routes, project/service/runtime clients and contracts, project and service UI, Ports and Settings, terminal presentation, Service Logs, browser preferences, shared tooltip policy, tests, package metadata, and shadcn configuration.

Historical documentation is useful for invariants, but the findings below follow the current source at `7da2b37` where it differs from an earlier PR record.

## Pre-implementation application architecture (historical)

### Runtime and trust boundaries

DevStation remains one npm package with three runtime/data boundaries:

1. The Next.js 16.4.6 App Router application owns presentation, fixed same-origin gateways, and the custom Node HTTP/WebSocket/SSE listener.
2. PostgreSQL through Prisma owns durable Project and Service configuration only.
3. The authenticated loopback Hono daemon owns managed processes, runtime state, local port inspection and termination, native folder selection, service-log retention/streaming, and PowerShell/ConPTY terminal sessions.

The shell redesign is a frontend presentation change. It must not move runtime state into React, change daemon authority, broaden fixed routes, or change native ownership.

### Current provider and component hierarchy

The actual root hierarchy is:

```text
RootLayout (server)
  html/body (document scrolling clipped)
    ThemeProvider (next-themes; class strategy; system default)
      QueryProvider (one process-local TanStack QueryClient)
        TooltipProvider (one application-wide Radix provider)
          AppShell
            TerminalPanelProvider
              viewport flex column (h-dvh, overflow hidden)
                Skip-to-content link
                GlobalNavbar
                  brand link
                  Projects and Ports links
                  KillPortDialog
                  ThemeSelector
                  Settings link
                application workspace (flex column)
                  MainScrollArea
                    active App Router page
                  IntegratedTerminalPanel (conditional)
                    ResizeSeparator
                    TerminalWorkspace or ServiceLogsWorkspace
                StatusBar
                  DaemonStatus
                  Local workspace label
                  global Terminal toggle
```

Provider ownership is appropriate and should be retained:

- `ThemeProvider` owns Light, Dark, and System behavior.
- `QueryProvider` owns one shared Query Client, so matching query keys already share cache and in-flight requests.
- The root `TooltipProvider` owns the PR-15 500 ms initial delay, 300 ms skip delay, non-hoverable content, pointer-activation suppression, and focus-visible policy. There are no nested providers.
- `TerminalPanelProvider` owns only bottom-workspace presentation state. The daemon remains authoritative for terminal sessions and service runtime/log state.

### Current sizing and scroll ownership

PR-11's layout guarantees are present in source:

- `html` and `body` use `overflow: clip`; `body` is fixed to the viewport.
- The outer shell uses `h-dvh`, `min-h-0`, and `overflow-hidden`.
- Navigation and the status bar are non-shrinking shell siblings.
- `MainScrollArea` is the only route-content scroll owner and uses `min-h-0`, `overflow-y-auto`, and `overflow-x-hidden`.
- `MainScrollArea` resets its element scroll position to `(0, 0)` whenever `usePathname()` changes. Query-only transitions retain position.
- The bottom workspace is in-flow below route content. Normal height reduces the route-content allocation; maximize hides route content and consumes its current parent workspace height.
- Terminal output, session lists, service lists, log output, directory browsing, and Radix portal overlays retain their own intentional scroll regions.

The dual sidebars must become siblings of the main workspace, not children of `MainScrollArea`. The status bar must remain outside that horizontal application body so it continues to span the full viewport width.

### Current bottom workspace ownership

`TerminalPanelProvider` currently owns:

- open/closed presentation and persisted open preference;
- active Terminal or contextual Service Logs tab;
- current normal height and maximize state for the open lifecycle;
- selected terminal and optional project context;
- selected project/service log context;
- persisted terminal-list visibility and terminal/service-list widths.

`IntegratedTerminalPanel` measures its parent with `ResizeObserver`, clamps normal height to at least 180 px while reserving 120 px for route content, resets to a clamped 320 px, and uses `height: 100%` when maximized. `TerminalWorkspace` and `ServiceLogsWorkspace` reuse the same header controls and accessible separators. Only the selected log service mounts `useServiceLogs`; tab/service changes and collapse unmount the obsolete viewer and abort its SSE subscription.

This controller and all daemon/transport ownership should be reused unchanged in purpose. Its parent measurement will naturally become the main workspace column below the new workspace header.

## Pre-implementation route and navigation findings (historical)

### Application page inventory

The actual application pages are:

| Path                    | Behavior                                                    |
| ----------------------- | ----------------------------------------------------------- |
| `/`                     | Server redirect to `/projects`                              |
| `/projects`             | Projects overview                                           |
| `/projects/new`         | Project registration                                        |
| `/projects/[projectId]` | Project detail; `?edit=1` requests the existing edit dialog |
| `/ports`                | Port inventory, filters, inspection, and termination        |
| `/settings`             | Presentation preferences and runtime diagnostics            |
| unmatched path          | Standard generated Next.js not-found response               |

There is no `app/terminal/page.tsx`. `/terminal` intentionally receives the standard not-found response. `/api/terminals` routes and the fixed WebSocket transport are runtime APIs and must remain.

### Current navigation state

`GlobalNavbar` derives active state directly from `usePathname()`. Projects and Ports use exact-or-descendant matching; Settings uses exact matching. No duplicate navigation store exists. `MainScrollArea` also follows pathname changes, so direct access, client navigation, browser Back, and browser Forward all update active navigation and reset route-content scroll consistently.

Project detail reads the App Router `params` promise and passes the UUID directly to `ProjectDetailsView`. Selection is not currently stored outside the route. Project creation invalidates the list/detail queries and pushes to `/projects/{id}`. Removal invalidates `projectKeys.all` and optionally pushes back to `/projects`.

One implementation detail needs correction if Edit is exposed from the persistent sidebar while already on the same detail route: `ProjectDetailsView` initializes local `editing` state from `initiallyEditing` only once. The implementation should synchronize the dialog with `?edit=1` navigation or provide an equivalent route-aware open path so a same-route sidebar Edit action is reliable.

### Proposed route-derived module and selection rules

No new route state should be introduced.

- The Projects module is active for `/projects`, `/projects/new`, and `/projects/{uuid}`. `/` redirects before normal shell interaction but may be treated as Projects during the redirect frame.
- Ports is active for `/ports`; Settings is active for `/settings`.
- A selected project ID is parsed only from a valid `/projects/{projectId}` pathname segment. `/projects/new` never becomes a selected project.
- Rail selection, sidebar row selection, workspace breadcrumbs, direct navigation, refresh, Back, and Forward all derive from the pathname.
- The Projects rail button navigates to `/projects`; a project row navigates directly to its existing detail route; Add Project navigates to `/projects/new`.
- No Terminal or Logs route or rail destination is added.

## Pre-implementation design system findings (historical)

The repository uses shadcn 4.23.1 with `radix-nova`, Tailwind CSS 4, semantic OKLCH variables, neutral base color, subtle menu accent, Lucide icons, Inter, and Geist Mono. `next-themes` applies a class-based dark theme and defaults to System.

The generated stylesheet already contains semantic `sidebar` variables for light and dark themes. These can be used for the new navigation surfaces without adding a competing palette. Existing `background`, `foreground`, `muted`, `accent`, `border`, `ring`, and destructive tokens remain sufficient for most states.

No `components/ui/sidebar.tsx` exists. The installed UI set includes Button, Dialog, Alert Dialog, Dropdown Menu, Input, Select, Switch, Radio Group, Textarea, Skeleton, and Tooltip. The generated shadcn Sidebar composition is therefore not currently available. It also solves a broader single-sidebar/provider pattern than this two-column shell and would add overlapping state and responsive behavior.

The recommended implementation is semantic domain layout (`nav`, `aside`, header, main) using the existing primitives and sidebar tokens. The existing Dialog primitive can supply focus trapping, Escape behavior, portal layering, and focus restoration for a narrow-screen contextual drawer. No component or dependency should be generated until implementation approval.

Current responsive conventions use Tailwind's standard `sm` boundary at 640 px for terminal/service-list selectors and existing responsive controls. The shell plan adds an explicit 1024 px desktop-inline threshold after rendered verification; it does not alter the established 640 px terminal behavior.

## Reuse, adaptation, replacement, and removal

### Reuse without changing responsibility

- Root Theme, Query, and Tooltip providers.
- `ThemeSelector`, moved into the bottom of the primary rail.
- `KillPortDialog`, moved into the workspace header.
- `DaemonStatus` and the full-width `StatusBar` Terminal control.
- `TerminalPanelProvider`, `IntegratedTerminalPanel`, `TerminalWorkspace`, `ServiceLogsWorkspace`, xterm surface, and native/runtime clients.
- `PageHeader` where a content-level description/action grouping remains useful, but not as a duplicate shell title.
- `RemoveProjectDialog`, project APIs, service/runtime APIs, and existing server-side removal/lifecycle guards.
- `DropdownMenu`, `Dialog`, `Tooltip`, `Button`, `Input`, Skeleton, and semantic tokens.
- `projectKeys.all`, project detail keys, service keys, and project runtime keys.

### Adapt

- `AppShell` becomes a vertical shell containing a horizontal `ApplicationBody` plus the existing full-width StatusBar.
- `MainScrollArea` moves inside a main-workspace column below a compact header; its pathname reset and overflow behavior remain.
- `ResizeSeparator` gains direction-aware vertical behavior. The existing right-side terminal/service lists grow when dragged left; the new left sidebar grows when dragged right. Pointer and Arrow-key semantics must match physical expansion in each placement.
- `lib/preferences.ts` gains bounded sidebar presentation preferences with legacy-safe defaults.
- Projects overview and project detail reuse shared action/menu compositions so behavior and invalidation cannot diverge between overview cards and sidebar rows.
- Project bulk lifecycle mutation logic should be extracted from `ServicesSection` into a focused reusable hook/controller before it is exposed in a sidebar menu.
- Route pages receive small heading/action adjustments to avoid repeating shell navigation and Add Project controls.

### Replace or remove during implementation

- Replace `GlobalNavbar` with `PrimaryNavigationRail` and `MainWorkspaceHeader`.
- Remove `components/app-shell/global-navbar.tsx` after all brand, navigation, Kill Port, theme, and Settings responsibilities have moved.
- Do not remove the Projects overview, existing route files, status bar, terminal panel, or any runtime API.

## Proposed shell architecture

```text
AppShell
  TerminalPanelProvider
    viewport shell (vertical, h-dvh, overflow hidden)
      Skip-to-content link
      ApplicationBody (horizontal, min-h-0, min-w-0, flex-1)
        PrimaryNavigationRail (56 px, non-scrolling)
        ProjectsContextualSidebar (inline when applicable and allowed)
        MainWorkspace (vertical, min-h-0, min-w-0, flex-1)
          MainWorkspaceHeader (non-scrolling, about 52 px)
          WorkspaceBody (vertical, min-h-0, flex-1)
            MainScrollArea (independent route-content scroll)
            IntegratedTerminalPanel or ServiceLogsWorkspace
      StatusBar (full viewport width, non-scrolling)
```

The sidebars and main workspace occupy only the height above the status bar. The bottom workspace spans only the main workspace column. Maximization hides `MainScrollArea` and fills `WorkspaceBody`; it does not change either sidebar width or hide navigation. This preserves the existing measurement model while changing the measured parent from the old full-width application workspace to the new main column.

## Primary navigation rail

The proposed rail is 56 px wide on desktop and remains a non-shrinking sibling of the sidebar/main workspace. It contains:

- top: the existing Terminal-style DevStation brand mark linking to `/projects`;
- module navigation: Projects (`FolderOpen`) and Ports (`Network`);
- bottom: `ThemeSelector` and Settings.

Each item uses an approximately 36-40 px square hit target and an approximately 20 px Lucide icon, an accessible name, visible focus styling, and a tooltip from the one root provider. Active state is a restrained semantic accent/secondary background. Projects descendants receive `aria-current="location"` while the exact overview receives `page`; Ports and Settings follow equivalent route-derived semantics.

The rail must not include Terminal, Logs, placeholder modules, or project-specific state. The status-bar Terminal control remains the sole global workspace entry point.

## Projects contextual sidebar

### Layout and interaction

The expanded desktop sidebar defaults to 256 px, accepts 200-400 px, owns vertical scrolling for its project collection, and remains independent of route-content scrolling. Its header contains the DevStation wordmark/context, Search, and Collapse actions. The header and compact Add Project action remain fixed while the project list scrolls.

Rows use a compact folder icon, truncated project name, optional truthful runtime indicator, and three-dot action trigger. Selection is route-derived. The trigger is visible on row hover, `:focus-within`, and while its menu is open. A native `title` or shared tooltip exposes a truncated full name without adding another provider.

Required presentations are explicit:

- loading skeleton rows;
- list fetch error with Retry and no false empty state;
- daemon-unavailable wording when the API error identifies that condition;
- registered-project empty state with Add Project;
- filtered empty state with Clear search;
- selected, hover, focus-visible, and menu-open row states.

The sidebar search input is local presentation state. The Search icon reveals/focuses it, Escape clears/closes when appropriate, a labelled clear button resets it, and filtering immediately matches the existing overview semantics: name, description, and root path. The overview and sidebar keep independent search text while observing the same authoritative cached list.

### Project context menu

Use the existing Dropdown Menu primitive, not a new context-menu dependency. Supported entries are:

- Open Project.
- Edit Project through the existing detail/edit workflow.
- Copy Project Path (already supported in overview cards).
- Start All Services and Stop All Services through the existing project runtime operation.
- Remove Project through `RemoveProjectDialog` and its existing server guard.

Start/Stop entries are shown only with sufficient current service/runtime information to state and disable them honestly. They must preserve the current partial-result handling, `retry: false`, runtime-key invalidation, pending disabling, and managed-service ownership rules. Operation failure should be announced in a small sidebar status region; the menu must not report success merely because a request was sent.

Removal continues to mean registration removal only, uses the existing confirmation wording, and remains rejected while configured services exist. The sidebar must not bypass or weaken this rule. Menu/dialog focus restoration and PR-15 tooltip suppression require targeted interaction verification.

## Project data-fetching strategy

### Project list

`projectKeys.all` is already the canonical list key, and `fetchProjects` returns ordered project summaries with `serviceCount`. The Projects overview and contextual sidebar should both call the same query definition/key. TanStack Query will share the cached response and deduplicate concurrent network work; no React project registry or second API is needed.

Current mutation behavior already supports sharing:

- create/update invalidates `projectKeys.all` and the relevant detail;
- service create/remove invalidates the project list so `serviceCount` reconciles;
- project removal invalidates the project list;
- service editing invalidates relevant detail/list data as currently implemented.

Implementation should centralize a small `useProjectsQuery` helper only if it prevents option drift; it must not introduce a second state store. The query is enabled while the Projects module/sidebar is rendered. Ports and Settings do not keep a hidden Projects observer or start background list work. Returning to Projects reuses the cache and refetches according to the existing stale policy.

### Project detail and header data

The selected ID always comes from the pathname. The sidebar list normally supplies the selected project name to the breadcrumb immediately after its list request. The detail page continues to use `projectKeys.detail(id)` for directory availability and full details. Matching observers share cache keys; the header must not invent a separate fetch contract.

## Runtime status aggregation policy

### Actual contract limitation

`GET /api/projects` returns durable project summaries and `serviceCount`; it intentionally performs no runtime scan. Runtime state is available only through the per-project `runtimeKeys.project(projectId)` endpoint. There is no all-project runtime snapshot. Polling that endpoint for every sidebar row would create request fan-out proportional to the registry size and duplicate the selected detail page's existing polling.

PR-16 should not add a backend endpoint. The safe initial policy is:

- Never start per-project runtime queries for every sidebar row.
- For the route-selected project, observe the existing `runtimeKeys.project(id)` key. On project detail this shares the `ServicesSection` request and polling. From the overview, it may issue at most one selected-project request if a project is selected by a future route transition; ordinary overview rows do not poll.
- A row may render a cached runtime result already present for that exact key, but cached data must be labelled stale/unknown when it is no longer trustworthy. Do not silently imply live polling.
- Rows without reliable runtime evidence show no colored health claim, or an explicitly labelled muted “Runtime not loaded”/“Unavailable” state where the UI requires an indicator.

This meets “where available” without unbounded fan-out. A future bulk daemon contract would be a separate reviewed backend change.

### Aggregation precedence for reliable selected data

The status utility should be pure and tested. Apply precedence in this order:

1. Daemon not configured, disconnected, degraded for the required request, runtime query error, or stale/mismatched data: **Unavailable/unknown**, muted warning treatment. Never map to stopped.
2. Runtime query pending without prior valid data: **Loading**, non-color-only busy label.
3. Durable `serviceCount === 0` and runtime total is zero: **No services**, neutral.
4. Runtime total does not equal the current durable `serviceCount`, or service identities/counts cannot be reconciled: **Stale/unknown**, warning treatment.
5. `failed > 0`: **Failed**, destructive/red, even if other services run.
6. `unknown > 0`: **Ownership unknown**, warning treatment; never stopped.
7. `starting > 0` or `stopping > 0`: **Transitioning**, amber.
8. `running === total`: **Running**, green.
9. `stopped === total`: **Stopped**, neutral grey.
10. Any mixture of running and stopped not covered above: **Partially running**, amber.

Every dot/icon has an accessible text equivalent in the row label or tooltip. Color is supplemental. Freshness should follow the existing runtime query lifecycle; implementation should not create a new polling timer. Service lifecycle and port termination continue to invalidate the same project runtime key.

## Sidebar state and browser persistence

Add two validated preferences to `devstation.preferences.v1`:

- `projectSidebarWidth`: integer, 200-400, default 256.
- `projectSidebarCollapsed`: boolean, default `false`.

The existing Zod `.catch` upgrade pattern supplies safe defaults for older or partial records. Corrupt storage still falls back to the full default record. No database field or migration is appropriate.

State ownership is:

| State                               | Owner                          | Persistence                              |
| ----------------------------------- | ------------------------------ | ---------------------------------------- |
| Desktop sidebar requested width     | browser preferences            | local storage, validated 200-400         |
| Desktop collapsed preference        | browser preferences            | local storage                            |
| Effective viewport-clamped width    | shell calculation              | never persisted                          |
| Medium/narrow temporary drawer open | shell component                | memory only; closes on navigation/Escape |
| Current module                      | pathname                       | none                                     |
| Selected project                    | pathname parameter             | none                                     |
| Sidebar search text                 | Projects sidebar               | memory only                              |
| Menu/dialog open state              | Radix/local component          | memory only                              |
| Terminal/log workspace state        | existing TerminalPanelProvider | existing policy                          |

Viewport clamping must not overwrite the requested desktop width. If a 360 px preference is temporarily clamped by a smaller viewport, returning to a large viewport restores 360 px. Temporarily hiding Projects navigation on Ports/Settings, or showing it as an overlay at a medium/narrow width, likewise must not alter the desktop collapsed preference.

The effective maximum also preserves a practical minimum main-workspace width; the implementation should calculate it from the application-body width rather than from `window.innerWidth` alone.

## Main workspace header and route content

The new non-scrolling header is approximately 48-56 px high. Its left side contains a route-derived title/breadcrumb and a sidebar reveal button when Projects context is available but not inline:

- Projects.
- Projects / `{project name}` with a safe loading/fallback label.
- Add Project.
- Ports.
- Settings.

Its right side contains the existing global `KillPortDialog`. Theme and Settings move exclusively to the primary rail.

The shell header should become the primary page heading/navigation landmark. Route pages need only limited cleanup:

- Projects: retain the overview and independent search, but remove a duplicate Add Project action if the sidebar/header already exposes it.
- Project detail: remove the duplicate breadcrumb; retain project metadata and contextual terminal/edit/remove/service actions in a compact content action group unless a later phase can move them without coupling the shell to detail dialogs.
- Add Project: remove redundant Back/heading navigation where the shell breadcrumb supplies it; preserve the form and cancellation behavior.
- Ports and Settings: retain their explanatory copy and all functional controls, but avoid rendering a second identical page title.

`MainScrollArea` keeps approximately 24 px desktop padding (the existing `sm:px-6`) and smaller narrow padding, max-widths for forms/settings, wider space for Ports and project services, `overflow-x-hidden`, and pathname scroll reset. Query-only changes such as `?edit=1` retain the existing scroll position.

## Terminal, Service Logs, and status bar integration

The terminal/log implementation remains in the main workspace column:

- Normal bottom workspace width equals the main column only.
- The 320 px default, 180 px minimum, 120 px route-content reserve, pointer/keyboard resize, Enter/double-click reset, maximize/restore, and ChevronDown collapse remain.
- Maximize fills `WorkspaceBody` between the new workspace header and the full-width status bar. `MainScrollArea` receives zero allocation/`display: none`; the rail and contextual sidebar remain unchanged.
- Project Open Terminal continues to call `panel.openPanel({ id, name })` and never creates a session until New Terminal is invoked.
- Service View Logs continues to establish explicit service context; only the selected service mounts the bounded SSE viewer.
- Native PTY fitting continues through the existing terminal container `ResizeObserver`; narrowing/resizing sidebars simply changes container geometry and produces the already bounded fit path.
- Terminal and service session/list preferences remain independent of project-sidebar preferences.

The status bar stays the final outer-shell sibling and therefore spans the entire application width, including both sidebars. It preserves DaemonStatus, “Local workspace”, semantic state colors, the sole labelled Terminal toggle, mouse/keyboard behavior, contextual Logs-to-Terminal switching, and the existing narrow wrapping behavior. No global Logs control or “Local control plane” label is added.

## Responsive architecture

The exact breakpoint should be confirmed in rendered Edge measurements, but the planned policy is:

### Large desktop: 1024 px and wider

- 56 px primary rail is persistent.
- Projects contextual sidebar is inline, resizable, and controlled by the persisted desktop collapsed preference.
- Ports and Settings do not render an empty secondary sidebar; the main workspace expands without changing Projects preferences.
- The full-width status bar remains below all columns.

### Medium: 768-1023 px

- Primary rail remains persistent.
- The contextual sidebar is temporarily absent from layout so the main workspace stays usable.
- A workspace-header control opens the Projects sidebar as a modal side drawer/overlay using the existing Dialog focus lifecycle.
- Opening or closing this temporary drawer does not write the desktop collapsed preference.

### Narrow: below 768 px

- Keep essential Projects, Ports, Theme, and Settings access in the compact primary rail; do not render both desktop sidebars inline.
- Projects context opens as the same labelled, Escape-dismissable drawer above the application body and below/above portal layers as appropriate.
- The main workspace retains at least the width left by the single rail, smaller content padding, and no document overflow.
- Existing terminal and Service Logs selectors continue to switch at 640 px; PR-16 does not replace that behavior.
- The status bar keeps its established wrapping behavior and remains full width.

If browser verification shows that a 56 px rail leaves the 320 px workspace unusable, a reviewed CSS-only narrow rail width reduction may be considered, but it must not alter the desktop 56 px requirement or hide essential destinations.

## Accessibility and tooltip preservation

- Keep exactly one `TooltipProvider` in `app/layout.tsx`; do not add providers in either sidebar.
- All icon-only rail/header/sidebar controls have accessible names and shared tooltips.
- Preserve PR-15 pointer-down suppression, pointer-leave re-entry, `:focus-visible` keyboard opening, focus restoration, and Escape behavior.
- Use semantic `nav` landmarks with distinct labels for primary modules and Projects navigation.
- Use `aria-current` from the pathname for active module and project links.
- Use real buttons for collapse/search/menu actions and real links for route navigation.
- The resize handle exposes separator orientation, min/max/current values, visible focus, direction-correct Arrow keys, Home/End, and a sufficiently usable hit area.
- The mobile drawer uses Dialog focus trap, Escape dismissal, labelled title/description, and trigger focus restoration. Closing it because navigation completed should restore focus only when sensible.
- Project action menus and confirmation dialogs retain Radix focus management. Menu-open state keeps its row action visible.
- Loading/error/status changes use restrained live regions; runtime dots never communicate meaning by color alone.
- Motion remains minimal and respects existing reduced-motion handling.

## Proposed component responsibilities

Names are provisional and should favor a small number of cohesive files:

- `AppShell`: top-level geometry only.
- `PrimaryNavigationRail`: brand, module links, Theme, Settings.
- `ProjectsContextualSidebar`: query, header/search, Add Project, list states, row selection, responsive content.
- `ProjectActionsMenu`: shared supported actions and menu/dialog composition.
- `MainWorkspaceHeader`: route-derived breadcrumb/title, reveal action, Kill Port.
- `MainScrollArea`: route scroll owner and maximize suppression.
- `SidebarResizeHandle`: preferably the existing `ResizeSeparator` with a direction option rather than a second implementation.
- `ProjectRuntimeIndicator`: pure aggregation result plus accessible presentation; it must not own fetching.
- Existing `IntegratedTerminalPanel` and `StatusBar`: retained responsibilities.

Separate `ProjectSidebarHeader`, `ProjectSidebarSearch`, and `ProjectNavigationItem` files are not required unless the implementation becomes materially clearer or testable. Avoid one-file-per-small-element fragmentation.

## Expected implementation file inventory

This is the expected review surface, not authorization to edit it yet.

### Likely new files

- `components/app-shell/primary-navigation-rail.tsx`
- `components/app-shell/main-workspace-header.tsx`
- `components/projects/projects-contextual-sidebar.tsx`
- `components/projects/project-actions-menu.tsx`
- `lib/app-shell/sidebar-presentation.ts` (pure bounds/module/runtime presentation helpers, if needed)
- Focused pure/source tests for sidebar bounds, route derivation, and runtime aggregation under `tests/daemon/` or the repository's established non-DOM test location.

### Likely modified files

- `components/app-shell/app-shell.tsx`
- `components/app-shell/main-scroll-area.tsx`
- `components/app-shell/status-bar.tsx` only if layout selectors/classes need adjustment; behavior should remain.
- `components/app-shell/theme-selector.tsx` only if compact rail alignment needs an explicit prop.
- `components/terminals/resize-separator.tsx`
- `components/terminals/integrated-terminal-panel.tsx` only for measurement selectors/verification if required.
- `components/projects/projects-list.tsx`
- `components/projects/project-details.tsx`
- `components/projects/project-form.tsx` only for route-aware completion/edit behavior if required.
- `components/projects/remove-project-dialog.tsx` only to support shared menu focus/error presentation without changing safeguards.
- `components/services/services-section.tsx` for a reusable project lifecycle mutation controller.
- `lib/preferences.ts`
- `app/globals.css`
- `app/projects/page.tsx`
- `app/projects/new/page.tsx`
- `app/projects/[projectId]/page.tsx`
- `app/ports/page.tsx`
- `app/settings/page.tsx`
- `tests/daemon/application-shell-layout.test.ts`
- `tests/persistence/preferences.test.ts`
- `scripts/verify-logs-browser.mjs` and/or the established combined shell verifier for actual viewport interaction coverage.
- `docs/ARCHITECTURE.md`, `docs/DESIGN_SYSTEM.md`, `docs/IMPLEMENTATION_TIMELINE.md`, and this PR record during the implementation/final documentation phase.

### Likely removed file

- `components/app-shell/global-navbar.tsx`, after all responsibilities are represented and tested.

No API route, daemon source, native helper, Prisma file, migration, terminal transport, log transport, or database document should need a functional change.

## Dependency and generated-component plan

No npm dependency change is expected. Lucide, Radix through the installed shadcn stack, TanStack Query, Zod, and current Tailwind utilities cover the design.

No shadcn component should be generated during planning. The current Dialog primitive is sufficient for a first responsive drawer. If implementation proves that a Sheet wrapper materially reduces risk, it may be generated through the existing `components.json` configuration only after reviewing its diff; it should add source composition, not a competing theme or state provider. The default plan needs no package or lockfile change.

## Phased implementation plan

### Phase 1: analysis and approved architecture

- Complete this source-backed plan.
- Resolve the review decisions below.
- Make no application changes until approval.

### Phase 2: shell foundation

- Add pure module/size derivation helpers and tests first.
- Restructure `AppShell` into full-width StatusBar plus horizontal ApplicationBody.
- Add the 56 px primary rail and compact main workspace header.
- Move brand, Projects, Ports, Theme, Settings, and Kill Port to their approved locations.
- Preserve route scrolling and bottom-workspace maximize behavior before adding project data.

### Phase 3: Projects contextual sidebar

- Observe `projectKeys.all` and implement loading, error, empty, search, selected, and direct-navigation states.
- Add Add Project and compact project rows.
- Reuse/extract project action menu, edit, removal, and project bulk lifecycle behavior.
- Add selected/cached-only runtime indicator policy and pure precedence tests.

### Phase 4: collapse, resize, and persistence

- Extend preference validation and upgrade tests.
- Add inline collapse/expand and 200-400 px resizing.
- Make the shared separator direction-aware and keyboard-correct.
- Keep effective viewport clamping separate from the stored width.

### Phase 5: route and bottom-workspace integration

- Remove redundant page headings/breadcrumbs/actions without redesigning feature screens.
- Verify Projects overview/detail/new, Ports, and Settings behavior.
- Verify terminal/log normal height, resize, maximize/restore, and status-bar control in the narrower main column.
- Remove `GlobalNavbar` only after parity is proven.

### Phase 6: responsive and interaction refinement

- Add medium/narrow contextual drawer behavior with temporary in-memory open state.
- Verify focus restoration, menu/dialog portals, search keyboard behavior, tooltips, themes, reduced motion, and narrow terminal/service selectors.
- Refine truncation and density with semantic tokens only.

### Phase 7: regression and documentation

- Run focused and full automated checks.
- Run actual development and production browser workflows at all required viewports.
- Update architecture/design/timeline/PR documentation to actual implementation.
- Perform final source, dependency, generated-file, and Git review.

There is no material architectural reason identified to split these into additional branches or pull requests.

## Verification plan

The inherited baseline is 203 passing tests. Implementation must preserve that coverage and add focused regression tests.

### Automated tests

- Route-to-module derivation for `/`, Projects descendants, Ports, Settings, and unknown paths.
- Route-to-project selection, excluding `/projects/new` and invalid extra segments.
- Sidebar width validation, default, min/max, effective viewport clamping, and non-persistence of temporary clamps.
- Desktop collapsed preference versus medium/narrow temporary drawer state.
- Preference upgrade from the current record and rejection of corrupt/out-of-range values.
- Project query key reuse and mutation invalidation expectations.
- Search matching across name, description, and root path; clear and no-results state.
- Runtime aggregation precedence: unavailable, loading, no services, mismatch/stale, failed, unknown, transitioning, all running, all stopped, and partially running.
- No all-project runtime polling/fan-out.
- Direction-correct pointer/keyboard sidebar resizing while retaining terminal-list direction.
- Shell source/layout invariants: `h-dvh`, no document scroll, sidebars outside main scroll, status bar full width, workspace header outside scroll, one TooltipProvider, no `/terminal` page.
- Existing terminal size lifecycle and tooltip tests remain intact.

### Required static/build checks

Use Windows command shims where necessary:

```powershell
npm.cmd run typecheck
npm.cmd run daemon:typecheck
npm.cmd run lint
npm.cmd run test:persistence
npm.cmd run test:persistence:integration
npm.cmd run test:daemon
npm.cmd run build
npm.cmd run daemon:build
git diff --check
```

Database checks and the daemon build remain part of final regression because the established suite includes those boundaries, even though no schema or daemon change is planned. Shared PostgreSQL must not be stopped.

### Actual browser verification

Run the established combined verifier where appropriate in both supported `next dev` and production `next start` modes, using actual isolated daemon/project/service/terminal fixtures. Measure:

- 320 x 500
- 375 x 667
- 768 x 600
- 1024 x 768
- 1440 x 900
- 1920 x 1080

Exercise:

- every application route, direct URLs, standard not-found, `/terminal` remaining not-found, Back, Forward, and pathname scroll reset;
- primary rail state and labels/tooltips;
- project list sharing, independent overview/sidebar search, selection after refresh, switching projects directly, Add Project, editing, removal restrictions, and lifecycle menu failures/partial results;
- daemon disconnected/degraded/unavailable behavior without false stopped indicators;
- desktop width resize, keyboard resize, bounds, reload persistence, collapse/expand, and restoration after temporary narrow presentation;
- Ports filters/refresh/inspection/termination and Settings diagnostics/preferences;
- Kill Port dialog and focus restoration from its new header location;
- Light, Dark, and System themes;
- PR-15 initial hover, adjacent skip behavior, pointer activation suppression, fresh pointer entry, keyboard focus tooltips, menu selection, and dialog/panel focus restoration;
- real global and project PowerShell sessions, clipboard behavior, PTY fit after sidebar and panel resizing, detach/reopen, maximize/restore, and explicit termination;
- contextual Service Logs, service switching, single SSE subscription lifecycle, viewer controls, collapse, and tab switching;
- status bar position/width and Terminal keyboard/pointer activation;
- document `scrollX/scrollY === 0`, independent region scrolling, no unexpected horizontal overflow, and exact maximized bottom-workspace bounds.

The inherited intermittent production Edge `Page.enable` limitation must be reported honestly. A failed pre-assertion automation attempt is not a browser pass; user-performed manual acceptance must be labelled as such.

## Risks and mitigations

| Risk                                                                                        | Mitigation                                                                                                                                                       |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Moving the bottom workspace into a narrower main column breaks height/maximize calculations | Keep it as a sibling of `MainScrollArea` inside a dedicated `WorkspaceBody`; measure that parent; add exact-bound DOM tests at every viewport.                   |
| Missing `min-h-0`/`min-w-0` causes document or horizontal overflow                          | Apply them at ApplicationBody, sidebar scroll body, MainWorkspace, WorkspaceBody, MainScrollArea, and bottom workspace boundaries; retain document measurements. |
| Sidebar scrolling competes with route scrolling                                             | Give the sidebar one internal `overflow-y-auto` project list and keep it outside `MainScrollArea`.                                                               |
| Sidebar and terminal separators use opposite growth directions                              | Add an explicit resize direction/edge option and test both placements with pointer and keyboard input.                                                           |
| Persisting a viewport clamp destroys the user's desktop width                               | Store only bounded requested width; derive effective width without calling `setPreference` during viewport changes.                                              |
| Responsive auto-collapse overwrites desktop preference                                      | Use separate ephemeral drawer state and CSS/viewport mode; never write desktop collapse from a breakpoint transition.                                            |
| Route state and local selection diverge                                                     | Derive module and selected project only from pathname; do not store them in context/local storage.                                                               |
| Same-route `?edit=1` fails to open an already-mounted detail dialog                         | Make edit presentation route-aware or explicitly synchronize prop/query changes before exposing sidebar Edit.                                                    |
| Projects overview and sidebar duplicate requests                                            | Use the exact same `projectKeys.all` definition and query function/options; rely on the shared Query Client.                                                     |
| Runtime status creates N-project polling fan-out                                            | Query only the selected project and reuse exact cached keys; show unavailable for rows lacking reliable data; no backend change in PR-16.                        |
| Cached or mismatched runtime is shown as stopped                                            | Apply explicit freshness/count reconciliation and unknown precedence; never infer stopped from absence/error.                                                    |
| Sidebar Start/Stop bypasses partial errors or ownership safeguards                          | Reuse the existing `operateProject` mutation path, `retry: false`, query invalidation, server ownership locks, and partial-result reporting.                     |
| Project removal bypasses service guard                                                      | Reuse `RemoveProjectDialog` and the existing server `PROJECT_HAS_SERVICES` restriction.                                                                          |
| Menu/dialog portals are clipped or focus returns incorrectly                                | Keep Radix portals outside clipped shell regions; exercise hover/menu-open visibility, Escape, cancel, confirm, and focus restoration.                           |
| Tooltip regression from many icon-only controls                                             | Keep one root provider and existing wrapper; add integrated pointer/keyboard assertions after the stable browser connection is established.                      |
| Mobile drawer traps focus or obscures essential navigation                                  | Build on Dialog semantics; keep the primary rail available; label drawer and restore trigger focus; verify 320/375 px.                                           |
| Main header duplicates page headings/actions                                                | Make the shell header own route title/breadcrumb; selectively remove only redundant page chrome while preserving domain actions and descriptions.                |
| Browser verifier assumes old navbar geometry/selectors                                      | Update maintained selectors and bounds assertions alongside the shell; retain old route/runtime behavior assertions.                                             |
| Status bar no longer spans sidebars                                                         | Keep StatusBar outside ApplicationBody as the last outer-shell sibling and measure its left/right bounds.                                                        |

## Acceptance criteria

- The branch remains correctly stacked and the final diff contains only approved PR-16 files.
- The horizontal navbar is gone; the primary rail, contextual Projects sidebar, compact workspace header, independent route content, main-column bottom workspace, and full-width status bar form one viewport-constrained shell.
- Projects, Ports, Settings, Add Project, and project detail routes remain unchanged and directly accessible; `/terminal` remains absent.
- Module/project selection follows the URL through refresh and Back/Forward.
- Projects sidebar list/search/actions reuse authoritative APIs and Query cache; no independent registry or unbounded runtime polling exists.
- Runtime indicators are truthful, non-color-only, and never treat unavailable/unknown as stopped.
- Sidebar desktop width/collapse preferences validate and persist; responsive presentation never overwrites them.
- Sidebars and route content scroll independently; the browser document remains fixed at `(0, 0)` without horizontal overflow.
- Kill Port, project registration/edit/removal, service lifecycle, Ports, Settings, native terminals, contextual logs, status bar, themes, and security guards retain behavior.
- Terminal maximize fills only the main workspace below its header and above the full-width status bar while both sidebars remain stable.
- One TooltipProvider and the complete PR-15 interaction policy remain.
- The inherited 203-test baseline plus new focused tests, type checks, lint, builds, and honestly reported browser checks pass before finalization.
- No dependencies, schema/migrations, daemon operations, placeholder modules, Terminal route/item, or global Logs navigation are added.

## Approved implementation decisions

1. **Runtime scope:** selected-project and reliable cached-only runtime indicators; no all-project polling or backend endpoint.
2. **Responsive threshold:** inline contextual navigation at 1024 px and above; temporary Dialog-based drawer below 1024 px.
3. **Primary rail on narrow screens:** retain the essential 56 px rail unless rendered evidence proves a smaller narrow-only width necessary.
4. **Project menu scope:** use only existing Open, Edit, Start All, Stop All, and Remove operations. The implementation authorization omitted the planning document's optional Copy Path entry, so the more explicit implementation requirement controls and Copy Path is not added to the sidebar menu.
5. **Page chrome:** the shell header owns the route title/breadcrumb; remove only duplicated page chrome without broader feature redesign.
6. **shadcn approach:** compose the shell with existing semantic elements and installed primitives; do not generate the complete shadcn Sidebar abstraction.

No backend, database, daemon, native-helper, transport, dependency, or new-route work is authorized by these decisions.

## Implementation and verification record

The horizontal `GlobalNavbar` was replaced by a 56 px primary rail and a stationary main workspace header. The horizontal application body contains the rail, optional Projects sidebar, and main workspace. The existing full-width status bar remains below that body. The integrated Terminal and contextual Service Logs panel now occupies the main workspace column below the header, retaining its controller, normal-height lifecycle, maximize state, native attachment, and selected-service stream lifecycle.

The Projects sidebar observes `projectKeys.all`, independently filters the cached list by name, description, and path, and derives selection from the pathname. It offers Open, Edit, Start All, Stop All, and guarded Remove actions. It observes a runtime query only for the selected project. Other rows can read an existing cache entry, subject to daemon connectivity, age, and service-count reconciliation. Missing or unknown runtime is labelled unavailable. The existing project mutation routes, service locks, removal guard, and query invalidation remain authoritative.

The desktop sidebar is fixed at 256 px including a semantic `border-r`, and persists only its collapsed state in `devstation.preferences.v1`. Previously stored width values are ignored while the rest of the preference record loads. Below 1024 px, project navigation uses a temporary Dialog drawer. The Projects resize handle and its direction-aware separator logic have been removed; terminal and service-list resizing remain. The rail and project actions use the single root tooltip provider.

Supported page routes remain `/` (redirect), `/projects`, `/projects/new`, `/projects/[projectId]`, `/ports`, `/settings`, and standard not-found. The production route inventory still has 17 generated pages; `/terminal` is absent. Content pages retain their feature controls and descriptions while the shell header owns the primary route title. The project detail edit dialog now remounts for the `?edit=1` route transition, including when the same project is already displayed.

### Automated results

- Frontend and daemon TypeScript: passed.
- ESLint: passed.
- Next.js production build: passed, 17 generated pages.
- Daemon production build including native helpers: passed.
- Persistence unit tests: 19/19 passed.
- Isolated PostgreSQL integration tests: 13/13 passed.
- Daemon/native/source tests: 177/177 passed with `--test-concurrency=2`, including five new shell/sidebar policy tests and retained terminal behavior tests.
- Total final passing regression: **209/209**, zero failed, zero skipped in these final runs.
- The first unconstrained daemon run was 176/177, and a focused native run was 8/9: the inherited slow-input fixture did not reach its required backpressure condition. The controlled two-worker complete rerun passed that unchanged assertion. This failure and its resolution remain part of the verification history.
- `node --check` for the maintained browser verifier and `git diff --check`: passed. Changed TypeScript/TSX files were formatted with Prettier; no repository-wide formatting rewrite was performed.

### Browser verification status

The established combined visible Edge workflow was attempted in production and development with isolated project/service and browser fixtures. The production run reached the footer tooltip assertions but timed out while waiting for its hover tooltip to disappear after pointer departure, before the new sidebar/layout assertions. The development run created isolated projects and services but timed out at DevTools `Page.enable` before navigation or interaction assertions. Neither run is an end-to-end browser pass. Both verifier invocations exited and ran their fixture cleanup; no manual acceptance is claimed.

The maintained verifier now contains assertions for the 56 px rail, fixed 256 px inline sidebar at 1024 px and above, temporary drawer at 768 px, collapse and expansion, seven responsive viewport widths including 1023 px, full-width footer alignment, terminal geometry, and zero document scrolling. Those layout assertions remain **pending actual browser execution** because the earlier browser steps did not reach them.

Manual acceptance remains necessary for the unverified browser interactions: visit each route directly and through the rail, use Back/Forward, create/edit/remove an isolated project, search the sidebar, collapse/expand, switch Ports/Settings and return, open/dismiss the drawer at 320/375/768/1023 px, verify themes and tooltip focus restoration, attach a real PowerShell session and inspect live Service Logs, resize and maximize the workspace, and check document scroll/overflow at 320 x 500, 375 x 667, 768 x 600, 1023 x 768, 1024 x 768, 1440 x 900, and 1920 x 1080. This checklist is pending, not a reported pass.

### Changed-file inventory and remaining limits

Created: `components/app-shell/main-workspace-header.tsx`, `components/app-shell/primary-navigation-rail.tsx`, `components/projects/projects-contextual-sidebar.tsx`, `lib/app-shell/sidebar-presentation.ts`, `tests/daemon/sidebar-presentation.test.ts`, and this planning/implementation document. Removed: `components/app-shell/global-navbar.tsx`. Modified: five existing application page files, `components/app-shell/app-shell.tsx`, `components/app-shell/theme-selector.tsx`, `components/projects/project-details.tsx`, `components/projects/remove-project-dialog.tsx`, `components/terminals/resize-separator.tsx`, `lib/preferences.ts`, the combined browser verifier, three existing test files, and the product, architecture, design-system, and timeline documents. No package manifest, lockfile, Prisma schema/migration, daemon source, native helper, WebSocket, or SSE contract changed.

The absence of a bulk runtime endpoint means nonselected project rows cannot claim live status without already reliable cached evidence. At the time of this initial record, browser layout and interaction acceptance was pending; the final refinement record below supersedes that verification status.

## Final shell refinement and verification

The approved refinement removed the adjustable Projects width, width preference, viewport clamp, and Projects resize separator. The desktop sidebar uses Tailwind `w-64` (256 px); the 56 px rail, persisted collapse state, and drawer below 1024 px remain. Legacy `projectSidebarWidth` values are stripped by the preference schema without discarding other valid settings. The separator returned to its original growth direction for the remaining terminal height, terminal session-list, and Service Logs list controls.

The dark semantic `--sidebar` source remains `oklch(0.205 0 0)`, built as `#171717`. Dark `--background` now resolves to `var(--sidebar)`. Edge measured the body, rail, contextual sidebar, workspace header, status bar, and integrated panel at `lab(7.78201 -0.0000149012 0)` in Dark and System-to-Dark modes. Dark card and popover surfaces resolve through the distinct secondary token. Light retained its white body and original muted status-bar surface; the sidebar remains its original near-white shade. Terminal output and service logs retain their intentionally distinct dark output surfaces.

The earlier production tooltip failure was a verifier pointer target error: its departure coordinate `(20, 200)` now lands on the primary rail, where another tooltip may open. Moving the pointer into the main workspace preserved the dismissal assertion and the complete footer, panel-collapse, theme, and keyboard-focus tooltip sequence passed in visible production Edge. Other inherited verifier assumptions were corrected as reached: reload now checks the most recent confirmed terminal output still visible in xterm rows, and responsive geometry records the workspace header's left coordinate before comparing it with the rail's right edge.

After this refinement, 176 daemon/native/source tests, 19 persistence unit tests, and 13 isolated PostgreSQL integration tests passed: **208 passed, 0 failed, 0 skipped**. The count decreased by one because the adjustable-width clamp test was removed. Frontend and daemon TypeScript, ESLint, the Next.js production build (17 pages), daemon/native production build, verifier syntax, changed-file formatting, and Git whitespace validation passed. Production browser acceptance is recorded separately below after the final run; these automated results do not imply every browser interaction passed.

The final visible production and development Edge verifiers both passed end to end with isolated project, service, and native PowerShell fixtures. They exercised the footer and theme tooltip sequence, project navigation and terminal entry, real service output, terminal and Service Logs list resizing, the 320 px terminal default and reset, maximization, detach/reopen, refresh, and cleanup. Development mode also passed its reload and recovery sequence; the inherited `Page.enable` timeout did not recur. The responsive matrix passed in both modes at 320×500, 375×667, 768×600, 1023×768, 1024×768, 1440×900, and 1920×1080. Document dimensions matched each viewport with scroll `(0,0)` and no reported overflow. The rail measured 56 px; the inline sidebar was absent below 1024 px and measured 256 px at and above it. At 1024 px the main workspace began at x=312 px, matching the rail and sidebar sum. The status bar remained full width. The verifier checked explicit Light and Dark themes and System resolving to both via media emulation. Both runs cleaned their fixtures; Next.js's temporary development `tsconfig.json` additions were removed after the run.

The final source review found the requested rail, route-derived selection, shared `projectKeys.all` list, search, Add Project, guarded context actions, reliable cached-only runtime status for nonselected rows, persistent collapse, responsive drawer, independent scroll areas, main-column terminal/log workspace, and full-width status bar. No active Projects width state, preference, resize handle, or direction-aware separator logic remains. The product, architecture, design-system, timeline, and PR notes now describe the fixed width and dark base. No dependencies, lockfiles, database schema, backend/daemon/native source, or WebSocket/SSE contracts changed. Source and browser acceptance are complete for the automated scope; subjective visual review and user acceptance remain separate from these passing assertions. At that pre-finalization review stage, no changes had been staged, committed, pushed, or merged.

The final changed-file inventory adds `components/app-shell/status-bar.tsx` to the original inventory above and updates the existing shell, stylesheet, preference, separator, verifier, tests, and documentation files for the refinement. `tsconfig.json` is unchanged after cleanup. The branch remains `feat/dual-sidebar-workspace`, with merge base `7da2b37f6020a0ce07bdeaf1ae8905bf14a85530`; the PR-16 worktree changes were unstaged at this pre-finalization snapshot.

## Finalization review after the sidebar border

The latest desktop sidebar wrapper uses `w-64 shrink-0 border-r`. Tailwind's border-box sizing keeps its **total** rendered width at 256 px; the nested `aside` is narrower by the border width. The border uses the existing semantic border token, and the adjacent main workspace has no duplicate left border. The responsive drawer remains a separate presentation without this desktop wrapper. The browser verifier measures the outer inline-sidebar allocation and requires a visible right border, no resize control, and the correct main-column start.

The final-source visible production Edge run passed end to end after this border change. At 1024×768, it measured a 56 px rail, a 256 px inline sidebar, a computed 0.8 px right border under Edge's rendering scale, main workspace x=312 px, and document dimensions 1024×768 with scroll `(0,0)`. The same fixed width, border, and no-overflow checks passed at 1440×900 and 1920×1080; the sidebar remained hidden at 320, 375, 768, and 1023 px. The earlier complete development Edge pass predates the border addition and is retained as historical evidence; this final-source production run covers the border. No subjective user visual approval is claimed.

Final-source regression verification passed **176 daemon/native/source + 19 persistence unit + 13 isolated PostgreSQL integration = 208 tests**, with 0 failed and 0 skipped. The former 209 count lost only the obsolete adjustable-width clamp test. Frontend and daemon TypeScript, ESLint, changed-file Prettier, verifier syntax, frontend production build, daemon/native build, and Git whitespace checks passed. The production route inventory retains `/`, `/_not-found`, `/projects`, `/projects/new`, `/projects/[projectId]`, `/ports`, and `/settings`; `/terminal` remains absent while terminal APIs remain. The verifier's `finally` block stopped its test-owned browser, web, daemon, services, terminals, project registration, and fixture directory. No dependency, lockfile, Prisma, backend, daemon runtime, native helper, WebSocket, or SSE source changed. This record is a pre-commit source and verification snapshot.
