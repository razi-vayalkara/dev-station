# PR-05: Service Configuration

## Objective and dependency

Implement persistent service configuration for registered projects without starting processes, inspecting live ports, or modifying project files. This branch is stacked directly on `feat/project-registration` (`a3b13bb`); that completed implementation remains the required parent.

## Existing architecture findings

DevStation is a single npm package with a Next.js App Router frontend, an authenticated loopback Hono daemon, and PostgreSQL through one process-scoped Prisma client. PR-04 established framework-independent project persistence, daemon-owned filesystem validation and project CRUD, fixed Next.js gateway mappings, shared Zod contracts, TanStack Query browser state, and a project detail page with a Services placeholder. Filesystem browsing is read-only and bounded. Browser requests never receive the daemon bearer token.

## Existing Service model analysis

`Service` already has a UUID, project UUID, project-scoped unique name, all five required categories, working directory, executable, ordered `String[]` arguments, optional configured port, three port strategies, strategy data, and timestamps. It contains no runtime state. The only material deficiency is `portArgument String?`: one string cannot represent ordered argument boundaries such as `--`, `--port`, and `{{port}}` without unsafe parsing. PR-05 therefore replaces it with `portArguments String[]` in a forward-only migration that converts a non-null legacy value to a one-element array and updates the strategy check constraint.

## Persistence architecture

`lib/persistence/services.ts` will expose deterministic project-scoped list, get, create, update, and remove operations. Every nested operation verifies its parent and scopes service queries by both project and service identifiers. Prisma uniqueness and foreign-key failures are translated to stable application errors. Removal deletes only the database configuration. Project service counts continue to come from relational counts, so existing relocation/removal safeguards remain effective.

## Configuration requirements

Categories are `FRONTEND`, `BACKEND`, `DATABASE`, `WORKER`, and `CUSTOM`, displayed with stable human labels and Lucide icons. Working directories must be accessible existing directories whose real paths are the registered project real path or a descendant. Path-aware relative checks prevent sibling-prefix confusion, and resolving both paths before containment prevents symlink/junction escape. Existing stored configurations remain readable if a directory later disappears.

Executables are stored separately from ordered arguments. A simple executable name (including Windows names such as `npm.cmd`) or a supported absolute Windows path is accepted. Blank values, control characters, and shell-expression-shaped names are rejected. Configuration validation never resolves or executes the executable; PR-06 owns Windows executable resolution and direct child-process invocation.

Arguments remain an ordered array with bounded count and element length. Spaces, quotes, repeated values, paths, and empty arguments are preserved as individual values. The preview quotes values for readability only and is explicitly not a shell command.

## Port configuration strategies

- No port: `configuredPort` is null, strategy normalizes to `MONITOR_ONLY`, and strategy-specific values are empty.
- Environment variable: port is required and the name must match `[A-Za-z_][A-Za-z0-9_]*`. PR-06 may inject this value only into the future child process; no `.env` file or daemon environment is changed.
- Command arguments: port is required and ordered `portArguments` must contain exactly one literal `{{port}}` occurrence. Resolution performs direct string replacement only, appending resolved port arguments to a fresh copy of base arguments. It performs no parsing, interpolation, or evaluation and cannot duplicate arguments across repeated preview calls.
- Monitor only: an optional expected port is persisted without environment or argument injection. Editing it does not alter the application's actual listener.

Ports are integers from 1 through 65535. Ports are not globally unique and availability is not claimed or inspected in this PR.

## API contracts and gateway security

Shared strict Zod contracts cover identifiers, category, details/summary, create/update inputs, structured arguments, port configuration, list/removal envelopes, and strategy consistency. Planned authenticated daemon routes are:

- `GET`/`POST /projects/:projectId/services`
- `GET`/`PATCH`/`DELETE /projects/:projectId/services/:serviceId`

The Next.js gateway uses matching fixed route handlers and typed daemon-client methods. It retains loopback Host checks, same-origin checks, CSRF headers for mutations, JSON content-type and body limits, deadlines, no-store responses, response-contract validation, sanitized errors, and server-only bearer-token injection. No arbitrary proxy or execution route is introduced.

## Frontend component architecture

The project detail page will host a query-backed Services section with loading, empty, error/disconnected, and populated states. Reusable service form, argument editor, command preview, directory selector, category presentation, quick-port editor, and removal alert compose create/edit/remove workflows. Mutations invalidate project-scoped service queries and project detail/list queries so service counts stay current. The form defaults to the project root, preserves recoverable input, blocks duplicate submission, and keeps nested directory selection from submitting the parent form.

## Proposed files and sequence

1. Add this plan and the schema migration.
2. Add service contracts plus pure preview/port-resolution utilities.
3. Add working-directory validation and service persistence.
4. Add daemon routes, fixed gateway operations, daemon-client methods, and App Router handlers.
5. Add typed browser operations and project Services UI.
6. Extend persistence, filesystem, daemon API, gateway, contract, and pure utility tests.
7. Update architecture/daemon documentation and record actual verification results here.

Expected additions are `lib/contracts/services.ts`, `lib/services/configuration.ts`, `lib/persistence/services.ts`, `daemon/src/routes/services.ts`, `lib/daemon/service-gateway.ts`, `lib/services/browser-client.ts`, explicit API route files, `components/services/*`, a Prisma migration, and focused tests. Existing project, daemon client/app, filesystem, project detail, schema, and documentation files will be modified only where integration requires it.

## Testing strategy and acceptance criteria

Pure tests cover executable rules, ordered arguments, previews, placeholder validation, port boundaries, and idempotent resolution. Temporary filesystem fixtures cover roots, children, spaces, Unicode, missing/files, sibling-prefix and reparse-point escape. PostgreSQL tests run only against `devstation_test` and cover CRUD, ordering, ownership, uniqueness, counts, constraints, and removal semantics. Daemon and gateway tests cover authentication, route/method allowlists, identifiers, CSRF/origin/Host enforcement, sanitized failures, and token isolation. Type checking, linting, Prisma validation/generation/status, production builds, startup smoke testing, whitespace validation, and Edge browser verification complete the acceptance pass where the local environment permits.

Acceptance requires persisted CRUD and counts, safe contained directories, structured executable/arguments, all optional port strategies, fixed secure APIs, accessible create/edit/quick-port/remove UI, no command execution or filesystem mutation, and no regression of the inherited test baseline.

## Out of scope and limitations

Process execution and lifecycle controls, runtime states/PIDs, logs, terminals, occupied-port inspection or termination, port conflicts, source or environment-file edits, framework detection, orchestration, Git/Docker management, and PR-06 are excluded. Windows realpath containment protects paths accessible during mutation; later unavailability is reported without deleting stored configuration. Actual executable availability, wrapper resolution, framework support for `PORT`, and agreement between a monitor-only expected port and a real listener remain PR-06/runtime concerns.

## Implementation and verification record

Implemented the planned persistence, containment, contract, daemon, fixed-gateway, browser-client, and frontend layers. The project Services section now has query-backed empty/error/disconnected/populated states, category icons, unavailable-directory reporting, structured previews, reusable create/edit forms, ordered argument editing, conditional port fields, inline port updates, and explicit configuration-only removal. Project list/detail counts invalidate after create/remove. No dependencies or shadcn components were added.

Migration `20261129120000_structured_port_arguments` replaces `portArgument` with `portArguments TEXT[]`, converts legacy non-null values to one-element arrays, and revises the consistency constraint. It deployed successfully to `devstation` and isolated `devstation_test`; Prisma schema validation and client generation passed.

The migration copies each legacy argument verbatim into one array element and uses an empty array for null values. It preserves spaces and quotes without splitting the value or adding a placeholder. A migrated command-argument configuration needs exactly one literal `{{port}}` across its arguments before it can be saved through the service API. The migration also tightens the database check for environment-variable names. A legacy name outside `[A-Za-z_][A-Za-z0-9_]*` must be corrected before applying the migration, or the transaction rolls back.

Verification on 2026-11-29:

- Frontend and daemon TypeScript checks and ESLint passed.
- 14/14 persistence/configuration unit tests, 42/42 daemon/filesystem/gateway tests, and 13/13 PostgreSQL integration tests passed: 69 total, no failures or skips.
- Next.js and compiled-daemon production builds passed; the route manifest includes both fixed service routes.
- Both database migration deployments, migration status checks, schema validation, client generation, connectivity, and `git diff --check` passed.
- Microsoft Edge 158 headless, with GPU disabled and browser sandbox retained, passed the established full project regression: compiled-daemon liveness, selector keyboard/focus behavior, 320/768/1440 layouts, light/dark/system themes, daemon recovery, source preservation, clean browser console/network, and token isolation.
- The PR-05 browser workflow passed rendered empty/populated states at all three widths; Unicode/space paths; rejection of an outside directory and invalid port; all no-port/environment/argument/monitor strategies; structured argument persistence and resolved preview; refresh persistence; PATCH port/strategy editing; removal/count reconciliation; daemon recovery; source preservation; a deliberately nonexistent executable not being run; and no daemon token exposure. The full Edge interaction pass also drove Add Service, default values, the nested child-directory selector, Enter behavior, focus restoration, Create, Edit, monitoring-only port changes, inline quick-port persistence, removal confirmation, and return to the empty state.

Browser verification found and prompted correction of one PATCH defect where database metadata entered a strict configuration schema. Daemon and persistence validation now project only allowlisted configuration fields. Remaining intentional limitations are no executable discovery, process lifecycle/runtime state, port inspection/conflict handling, or source/environment editing. A distinct ACL-denial fixture and cross-browser rendering were not exercised. GitHub CLI was unavailable, so parent PR server status could not be queried; ancestry was verified after fetching `origin`.
