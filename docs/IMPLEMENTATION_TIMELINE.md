# DevStation Implementation Timeline

## Delivery model

Sequence describes dependencies, not calendar promises. PR-01 through PR-28 were developed as a stack. The distribution phases start from the integrated `main` branch and are tracked in the [Windows distribution plan](WINDOWS_DISTRIBUTION_PLAN.md).

| Planning PR | Branch                                | Target                                | Scope                                                                                                                          | Depends on           |
| ----------- | ------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------- |
| PR-01       | `feat/frontend-foundation`            | `main`                                | Providers, application shell, navigation/status, initial routes, shared states, Kill Port dialog foundation                    | Initial shadcn setup |
| PR-02       | `feat/persistence-foundation`         | `feat/frontend-foundation`            | PostgreSQL/Prisma setup, initial Project and Service schema, migrations, repository/service boundaries                         | PR-01                |
| PR-03       | `feat/daemon-foundation`              | `feat/persistence-foundation`         | Independent Node.js daemon, authenticated loopback HTTP contracts, health/readiness, gateway, and connection lifecycle         | PR-02                |
| PR-04       | `feat/project-registration`           | `feat/daemon-foundation`              | Read-only local directory browser, project registration/management, missing-path handling                                      | PR-03                |
| PR-05       | `feat/service-configuration`          | `feat/project-registration`           | Frontend/backend/custom service CRUD, commands, working directories, editable ports                                            | PR-04                |
| PR-06       | `feat/service-process-controls`       | `feat/service-configuration`          | Start/stop/restart, process-tree ownership, lifecycle reconciliation                                                           | PR-05                |
| PR-07       | `feat/port-management`                | `feat/service-process-controls`       | Conflict preflight, ports page, ownership lookup, Kill Port execution and safety checks                                        | PR-06                |
| PR-08       | `feat/realtime-service-logs`          | `feat/port-management`                | Structured stdout/stderr streaming, buffering, reconnect and log controls                                                      | PR-07                |
| PR-09       | `feat/powershell-terminals`           | `feat/realtime-service-logs`          | Multiple PTY sessions, project terminals, resizable global drawer, WebSocket terminal protocol                                 | PR-08                |
| PR-10       | `feat/runtime-hardening`              | `feat/powershell-terminals`           | Security hardening, recovery, Windows integration coverage, performance/accessibility polish                                   | PR-09                |
| PR-11       | `fix/application-shell-scroll`        | `feat/runtime-hardening`              | Viewport-constrained application shell and independently scrolling route content                                               | PR-10                |
| PR-12       | `feat/integrated-terminal-panel`      | `fix/application-shell-scroll`        | Non-modal integrated terminal and contextual Service Logs workspace                                                            | PR-11                |
| PR-13       | `feat/status-bar-terminal-access`     | `feat/integrated-terminal-panel`      | Sole global Terminal control in the status bar and consolidated workspace behavior                                             | PR-12                |
| PR-14       | `refactor/remove-standalone-terminal` | `feat/status-bar-terminal-access`     | Remove the redundant `/terminal` page and obsolete route-specific presentation logic                                           | PR-13                |
| PR-15       | `fix/tooltip-interaction-behavior`    | `refactor/remove-standalone-terminal` | Make tooltip hover, activation, focus restoration, and keyboard behavior consistent application-wide                           | PR-14                |
| PR-16       | `feat/dual-sidebar-workspace`         | `fix/tooltip-interaction-behavior`    | Replace horizontal navigation with a primary rail, fixed 256 px Projects sidebar, unified dark base, and main workspace header | PR-15                |
| PR-17       | `feat/modal-management-workflows`     | `feat/dual-sidebar-workspace`         | Shared modal project creation/editing, direct entry points, and `/projects/new` compatibility                                  | PR-16                |
| PR-18       | `feat/home-welcome-workspace`         | `feat/modal-management-workflows`     | Home welcome route, simplified rail, project selector, and browser-local recent history                                        | PR-17                |
| PR-19       | `refactor/workspace-content-layout`   | `feat/home-welcome-workspace`         | Full-width workspace and compact service controls                                                                              | PR-18                |
| PR-20       | `feat/service-environment-management` | `refactor/workspace-content-layout`   | Service environment profiles and variable management                                                                           | PR-19                |
| PR-21       | `feat/service-stack-discovery`        | `feat/service-environment-management` | Automatic Service Stack and Command Discovery                                                                                  | PR-20                |
| PR-22       | `refactor/workspace-ui-refinements`   | `feat/service-stack-discovery`        | Workspace UI Refinements                                                                                                       | PR-21                |
| PR-23       | `refactor/home-navigation-layout`     | `refactor/workspace-ui-refinements`   | Home and Navigation UI Refinements                                                                                             | PR-22                |
| PR-24       | `refactor/service-overview-actions`   | `refactor/home-navigation-layout`     | Service Overview Action Refinements                                                                                            | PR-23                |
| PR-25       | `feat/development-ports-workspace`    | `refactor/service-overview-actions`   | Development Ports Workspace                                                                                                    | PR-24                |
| PR-26       | `feat/smart-service-configuration`    | `feat/development-ports-workspace`    | Smart Service Configuration                                                                                                    | PR-25                |
| PR-27       | `feat/service-pre-command-execution`  | `feat/smart-service-configuration`    | Service Pre-Command Execution Pipeline                                                                                         | PR-26                |
| PR-28       | `fix/terminal-session-delete-action`  | `feat/service-pre-command-execution`  | [Terminal Session Delete Action](prs/PR-28-terminal-session-delete-action.md)                                                  | PR-27                |
| PR-29       | `ci/github-workflows`                 | `main`                                | [GitHub Actions CI Foundation](prs/PR-29-github-workflows.md)                                                                  | PR-28                |
| PR-30       | `feat/production-build`               | `main`                                | [Production Build and Runtime Packaging, Final Review](prs/PR-30-production-build.md)                                          | PR-29                |

The PR-30 PowerShell hotfix merged in [GitHub PR #32](https://github.com/razi-vayalkara/dev-station/pull/32) at `fd3acbe082c4f68d4bf012e92e0f6a6806f72ed9`. Packaged terminals now explicitly import both the Utility and Management inbox manifests. The handoff records passing pull request CI and passing [post-merge main CI run 47302962502](https://github.com/razi-vayalkara/dev-station/actions/runs/47302962502), including [Windows job 144938808956](https://github.com/razi-vayalkara/dev-station/actions/runs/47302962502/job/144938808956). The merge and production source were confirmed in the local checkout. [PowerShell investigation](prs/PR-30-native-terminal-hotfix.md)

The [PR-31 Windows Application Launcher](prs/PR-31-windows-launcher.md) merged to `main` from `feat/windows-launcher` in GitHub PR #33. Hosted Windows CI passed all 320 regression tests, nested Job Object and authenticated pipe checks, the relocated production package, and the packaged-launcher smoke and teardown in 71 seconds. [GitHub PR #33](https://github.com/razi-vayalkara/dev-station/pull/33) · [Hosted Windows job](https://github.com/razi-vayalkara/dev-station/actions/runs/47370744102/job/145172652832)

Interactive desktop acceptance passed on December 4, 2026. The tested package was built from `984df44590244e0b6ddd816839df7a96856ef30c`. The branch tip at signoff was `d71dceb11c0a5f9b4fb11710a53c5344d8469f80`, with only verification script and documentation changes between the two commits. The initial refusal on 47702 was traced to a missing test service and script. The configured service returned PID 52564, and PowerShell PID 35832 executed and verified file output. The original launcher (25672), daemon (1676), web (27348), and both workloads survived closing and reopening Chrome App Mode with generation `e0cd106d40b04480820e735c6e8b20fd` unchanged. The dedicated profile, Light theme and native folder picker were verified. The manual procedure invokes Windows PowerShell 5.1 for fixture provisioning.

Shutdown cancellation preserved both workloads. Confirmation logged `GRACEFUL_CLEANUP_VERIFIED`, exited all 11 tracked runtime processes, and closed ports 47700–47702. Regular Chrome PID 11864 and PostgreSQL PID 28980 survived launcher shutdown. Subsequent cleanup removed the isolated Chrome processes, disposable PostgreSQL cluster, and both fixture directories. Different-user activation was dropped before any data exchange, loopback SMB pipe access was denied, and same-origin non-Chrome shutdown preview returned HTTP 403. **Remote pipe rejection from a separate machine remains pending.** [Desktop evidence](prs/PR-31-windows-launcher.md#desktop-acceptance-results)

The Native Terminal Verification Hotfix merged in GitHub PR #34 at `13010e36a1acf7c28a10b3b8b4637bb19f7547cf`. Both pre-merge CI #28 and post-merge CI #29 passed. The main run confirms 326 automated tests, four native terminal execution cases and full packaged-launcher verification. [GitHub PR #34](https://github.com/razi-vayalkara/dev-station/pull/34) · [CI #28](https://github.com/razi-vayalkara/dev-station/actions/runs/47450272652) · [CI #29](https://github.com/razi-vayalkara/dev-station/actions/runs/47453053872)

| Planned GitHub PR | Branch                     | Scope                                                                         |
| ----------------- | -------------------------- | ----------------------------------------------------------------------------- |
| #35               | `feat/windows-installer`   | [Windows Installer and Database Provisioning](prs/PR-35-windows-installer.md) |
| #36               | `ci/windows-release`       | Release Automation and publishing                                             |
| #37               | `feat/application-updates` | In-App Application Updates                                                    |

PR #35 proceeds through **A. Installer foundation**, **B. Database provisioning**, **C. Secure configuration**, **D. Installation lifecycle**, **E. Maintenance lifecycle**, and **F. CI and acceptance**. Stage A covers the pinned Inno Setup build, verified package embedding, wizard defaults and a disposable per-user install/uninstall smoke. It records build and smoke timing for later budget selection. Both PostgreSQL 17.x and 18.x must qualify within PR #35.

Stage F adds same-run, digest-verified Windows runtime transfers and parallel installer jobs to the existing CI workflow. The PostgreSQL 17 and 18 jobs cover provisioning, TLS, protected configuration and compiled lifecycle scenarios. The work is ready for hosted verification after review. Installer acceptance still requires replacement-account recovery, an interactive clean Windows 11 x64 VM, separate-machine pipe rejection, a missing-Chrome desktop diagnostic, physical power-loss evidence and a verified extreme-path boundary. [PR #35 CI and acceptance record](prs/PR-35-windows-installer.md#f-ci-and-acceptance)

PR-10 completes functional browser-local presentation settings, sanitized runtime diagnostics, bounded web request parsing/deadlines, final local threat-model and PostgreSQL review, production operations documentation, and final-source recovery/resource verification. Packaging and public distribution remain a future milestone.

PR numbers are planning and pull-request metadata only. They must never appear in branch names, package names, database identifiers, protocol identifiers, runtime process names, log correlation prefixes, or other runtime identifiers.

## Phase gates

### Frontend foundation gate

The shell and routes render in all themes, daemon absence is an intentional state, shared status components are accessible, and TypeScript, lint, and production build checks pass. No process, port, persistence, or terminal behavior is faked as operational.

### Persistence gate

The schema captures project and service configuration with defined Windows path uniqueness and deletion semantics. Migrations are reproducible and data access is isolated from presentation code.

### Daemon gate

The daemon starts independently, binds only to loopback, authenticates HTTP requests, exposes runtime-validated health/readiness contracts, reports real connection state through a fixed server-side gateway, and shuts down predictably. Local development secret generation and the browser trust boundary are documented; packaged key distribution and WebSocket negotiation remain later distribution/streaming work.

### Project and service gate

Users can register an accessible directory without executing repository code, manage frontend/backend/custom service definitions, and understand missing paths or invalid commands. Stored commands are not interpolated unsafely.

### Runtime control gate

Lifecycle events reconcile UI state with real process state. Stop/restart behavior covers descendant processes on Windows. Port conflict information is actionable and a kill operation revalidates identity immediately before execution.

### Streaming gate

Logs and terminals survive normal reconnects without unbounded buffering. Multiple terminal sessions remain isolated. Resize, Ctrl+C, exit, session closure, and project working directories work in supported PowerShell versions.

### Hardening/release gate

Threat-model findings are addressed, privileged operations are capability checked, secrets are redacted, failure recovery is tested, accessibility issues are resolved, and supported Windows environments pass integration and end-to-end scenarios.

## Cross-cutting work in every phase

PR-19 refines the dual-sidebar workspace presentation: project details, Ports, and Settings fill the padded main column, while the Services listing uses flat rows and separators. Home and dialog width policies remain intentional. This is a frontend presentation change with no daemon, schema, dependency, or transport work.

The PR-19 follow-up makes service rows compact and introduces a full-width service details route using existing queries and actions. PR-20 adds persistent Development and Testing service environments, encrypted values, modal editing, and actual process injection. PR-21 adds [read-only service stack, manifest and command discovery](prs/PR-21-service-stack-discovery.md). PR-22 refines the project workspace and Environment Variables editor. PR-23 centers Home in the available workspace and refines breadcrumbs and contextual project actions. PR-24 moves the existing service actions into Overview as labeled ghost buttons. Integrated Discovered Command Execution inside native PowerShell follows the distribution and update phases.

- Update product, architecture, and protocol documentation when decisions change.
- Add tests proportional to the behavior and its risk.
- Verify light, dark, and system theme behavior for UI changes.
- Exercise daemon-disconnected and error paths, not only success paths.
- Keep branch ancestry and pull-request targets correct as the stack evolves.
- Rebase descendants deliberately when an ancestor changes; never merge the stack automatically.

## Decisions required before later phases

- Before PR-02: local PostgreSQL lifecycle/distribution and Windows path uniqueness policy.
- Before PR-03: repository workspace layout, daemon packaging, endpoint discovery, and local authentication bootstrap.
- Before PR-04: native directory-picker integration approach.
- Before PR-06: Windows process-tree ownership/termination implementation.
- Before PR-07: elevation UX and the definition of a safe kill target.
- Before PR-08: log retention and backpressure limits.
- Before PR-09: PowerShell/PTY library, browser terminal renderer, accessibility fallback, and session limits.
