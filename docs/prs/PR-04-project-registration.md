# PR-04: Project Registration and Management

## Objective and dependency

Implement persistent project registration, bounded read-only local directory browsing, secure fixed gateway routes, and functional project list, registration, detail, edit, and removal experiences. This branch is stacked on `feat/daemon-foundation` commit `a740e1c77366b8462e42a164b80d163266bf9ce4`; it must not be rebased onto `main` until its parent dependency is merged.

## Existing architecture findings

DevStation is one npm package with independently started Next.js and Hono runtimes. Shared Zod contracts live in `lib/contracts`, the daemon is constructed without listener side effects in `daemon/src/app.ts`, server-only daemon calls use a fixed authenticated client, and Prisma is process-scoped through `lib/persistence/client.ts`. The existing `Project` model already has metadata, display and normalized root paths, timestamps, a unique normalized-path constraint, and a Service relation. No migration is required.

## Product requirements and registration workflow

Users select or manually enter an existing supported local directory, validate it through the daemon, supply a name and optional description, and register it in PostgreSQL. Registration never creates or scans a project and never executes repository content. A confirmed daemon response redirects to the stable project detail route. Existing registrations remain visible if their directories later disappear.

## Database access architecture

Framework-independent persistence functions use the existing Prisma client to list, retrieve, create, update, and remove registrations. Results are deterministically ordered. Service counts are database-derived. Duplicate paths translate Prisma uniqueness failures to `PROJECT_ALREADY_EXISTS`. Root relocation and removal are rejected with `PROJECT_HAS_SERVICES` while services exist, preventing implicit service changes or cascade deletion.

## Filesystem browsing architecture

`daemon/src/services/filesystem.ts` owns read-only filesystem inspection. HTTP handlers validate shared contracts and call that service; persistence never performs directory enumeration. Roots, validation, and immediate child listings are bounded, sorted, asynchronous, and contain directory metadata only. There is no recursive scan, file content access, mutation, upload, or generic filesystem proxy.

## Windows paths and trust boundaries

Supported paths are drive-qualified local paths such as `C:\\work` (forward slashes are accepted and normalized). Drive-relative (`C:work`), UNC/network, device namespace, relative, null-containing, and non-Windows paths are rejected. Display casing is preserved lexically while the uniqueness key is lower-case. Existing directories are resolved with `realpath`, which collapses supported aliases and junctions to their physical path; browsing does not follow child reparse points. Physical identity can still change after registration.

The daemon remains loopback-only, requires its bearer secret, validates Host, and rejects browser Origin headers. Browser calls use explicit Next.js routes; the token stays server-only. Gateway handlers validate Host/Origin, methods, identifiers, query/body/content type, use fixed upstream mappings and deadlines, validate upstream responses, return no-store responses, and require a same-origin CSRF header for mutations. CORS is not treated as authorization.

## API contracts

- `GET /projects` — deterministic summaries with service counts.
- `POST /projects` — validate and register an existing directory.
- `GET /projects/:id` — details plus a bounded directory availability check.
- `PATCH /projects/:id` — allowlisted metadata/root changes.
- `DELETE /projects/:id` — remove registration only; reject associated services.
- `GET /filesystem/roots` — supported local roots.
- `GET /filesystem/directories?path=...&limit=...` — one directory level.
- `POST /filesystem/validate` — validate a candidate and suggest a name.

All routes use existing envelopes and stable application error codes including `PROJECT_NOT_FOUND`, `PROJECT_ALREADY_EXISTS`, `INVALID_PROJECT_DIRECTORY`, `DIRECTORY_NOT_FOUND`, `DIRECTORY_NOT_ACCESSIBLE`, `UNSUPPORTED_PATH`, and `PROJECT_HAS_SERVICES`.

## Frontend architecture and proposed paths

Typed browser operations and query keys live in `lib/projects`. Reusable UI lives in `components/projects`, while route files remain thin. Planned additions include shared project contracts, filesystem and project services, fixed gateway route handlers, the project list, project form, directory selector, edit dialog, and removal confirmation. Existing Query Client, shell, semantic tokens, Inter, Geist Mono, Lucide icons, and shadcn primitives are reused; no dependency or global state library is added.

## Implementation sequence

1. Define shared Zod contracts and path rules.
2. Implement bounded filesystem and persistence services.
3. Add authenticated Hono routes and explicit daemon client operations.
4. Add secured fixed Next.js gateway routes.
5. Add typed Query operations and project UI flows.
6. Extend unit, persistence, endpoint, and gateway tests.
7. Run database, type, lint, build, smoke, and browser checks; document actual results.

## Testing strategy and acceptance criteria

Unit tests cover Windows normalization and filesystem bounds using isolated temporary fixtures. PostgreSQL writes run only against `devstation_test`. Hono tests cover authentication, validation, contracts, CRUD, filesystem errors, and methods. Gateway tests cover route allowlists, Host/Origin/CSRF, content type, deadlines, response validation, and secret isolation. Browser verification exercises actual registration, persistence, editing, removal, missing directories, failure/recovery, themes, keyboard behavior, and token absence. Acceptance requires truthful states, no source-file deletion, preserved 47-test regression coverage, clean builds, and stopped temporary processes.

## Out of scope

Project scaffolding, framework detection, recursive scanning, arbitrary file access or mutation, service configuration/execution, ports, logs, WebSockets, terminals, PowerShell, native pickers, Git/Docker management, and all PR-05 functionality remain excluded.

## Implementation and verification results

### Repository and implementation

- Verified clean root `E:\\DEV\\devstation\\next` on `feat/project-registration`. Fetched `origin`; local HEAD, `feat/daemon-foundation`, and `origin/feat/daemon-foundation` all matched `a740e1c77366b8462e42a164b80d163266bf9ce4`, which is an ancestor of this branch. GitHub CLI was unavailable, so the parent PR's hosted open/closed state could not be queried.
- Added shared Project/filesystem contracts; framework-independent list/get/create/update/remove persistence; stable persistence errors; and deterministic ordering/service counts. Concurrent duplicates are resolved by the database unique constraint. Removal and root relocation reject projects with services.
- Added the read-only Windows filesystem service and authenticated Hono endpoints. Supported inputs are local drive-qualified absolute paths with either slash style, spaces, Unicode, trailing separators, and drive roots. UNC, device namespace, drive-relative, relative, missing, inaccessible, and file paths are rejected. Enumeration is immediate-only, sorted, capped at 500, and excludes reparse entries.
- Added fixed authenticated daemon-client methods and Next.js gateways for project and filesystem operations. Gateway Host/Origin, CSRF, content type, identifier, query, body, timeout, response-contract, error sanitization, and no-store behavior preserve token isolation.
- Replaced all project placeholders with typed TanStack Query experiences: responsive list/search/cards, registration form, drive/directory selector, project details and availability, metadata/root editing, copy actions, service-count foundation, and registration-only removal confirmation. No process/service controls were added.
- Added one shadcn-compatible Alert Dialog wrapper. All other UI uses existing primitives. No npm dependencies were installed. No Prisma model or migration changed.

### Files

Created project/filesystem API routes under `app/api/`, project UI under `components/projects/`, `components/ui/alert-dialog.tsx`, `daemon/src/routes/projects.ts`, `daemon/src/services/filesystem.ts`, `lib/contracts/projects.ts`, `lib/daemon/project-gateway.ts`, `lib/projects/browser-client.ts`, the PR plan, two daemon test files, and `scripts/verify-project-browser.mjs`. Modified the three project pages, daemon app/client/server/gateway, persistence environment/path/project modules, persistence tests, package scripts, and architecture/daemon/timeline documentation.

### Verification

- Automated Node tests: **58/58 passed** — 9 path/environment unit tests, 37 daemon/filesystem/security/gateway tests, and 12 PostgreSQL integration tests against `devstation_test`. The original 47-test baseline remains covered and 11 tests were added.
- Prisma 7.10.1 schema validation/client generation passed. Application and test databases each report both migrations current. Application database connectivity verification passed with zero projects/services. No migration was created.
- Frontend and daemon TypeScript checks, ESLint, git whitespace validation, daemon production build, and Next.js production build passed. The production route manifest contains all five new fixed API route shapes.
- The compiled daemon and production Next.js server passed the isolated project integration harness against `devstation_test`: drive roots/listing, forward-slash validation, Unicode/spaces, create/list/detail/update/root relocation, persistence, duplicate rejection, missing-directory rejection/state, registration removal, source-file preservation, daemon disconnect/recovery, and token absence from API responses. Temporary records/directories and listeners were cleaned.
- The initial Chrome and Edge attempts inside the Windows command sandbox crashed during GPU initialization. The legacy DOM snapshot verifier also proved timing-sensitive after daemon recovery. The interactive verification below supersedes its rendered-page result.

### Security and limitations

The filesystem API cannot read files or mutate/recursively scan directories. Remote shares and device paths are deliberately unsupported. Physical aliases are collapsed only when `realpath` can resolve them; filesystem identity can change later. Existing registrations remain visible when unavailable. Browser gateway trust currently accepts loopback Hosts (`127.0.0.1`, `localhost`, or `[::1]`) with an explicit port; deployments behind another host require a reviewed allowlist change. The inherited Prisma advisory/readiness limitations documented by PR-03 remain unchanged.

### Final rendered-browser verification

- Verified `E:/DEV/devstation/next` on `feat/project-registration`. HEAD and the local remote-tracking daemon foundation ref both point at `a740e1c77366b8462e42a164b80d163266bf9ce4`. The index is empty.
- Microsoft Edge 158.0.4370.45 ran headless with `--disable-gpu`, its browser sandbox enabled, and a fresh temporary profile. Running the verifier outside the Windows command sandbox resolved browser startup. The DevTools session used native pointer and keyboard input. The verifier starts the compiled Next.js and Hono runtimes on separate loopback ports and validates that all mutations target `devstation_test`. It uses temporary directory, project, and service fixtures.
- The Projects page showed its initial loading and empty states, persisted cards, descriptions, monospace paths, and real service counts. Search matched a description and displayed the no-match state. Add Project, project details, breadcrumb, context-menu view and edit, clipboard copy, and removal worked. Stopping only the daemon showed the disconnected status and a listing error, with no false empty state. Retry recovered in the same browser session.
- Registration verified required fields, cancellation, a pending disabled submit button, one registration request for the successful submission, folder-based name suggestion, preservation of an edited name, duplicate and invalid path errors, retained form values, and redirection to persisted detail.
- The directory picker exercised two drive buttons, manual path entry with Enter, parent and child navigation, Unicode and spaces, loading under network throttling, missing and empty directories, and navigation to the last displayed item in a 201-directory fixture capped at 200 entries. Tab and Shift+Tab kept focus in the dialog. Escape and Cancel both restored focus to Browse and left the form unchanged.
- Detail and editing verified refreshed persisted data, directory availability, a missing root, an unknown project ID, prefilled fields, metadata and root changes, duplicate-root failure with persisted data preserved, and refusal to relocate a project with a configured service. The removal dialog identified the project, explained file preservation, supported cancellation, displayed the service restriction, refreshed the listing, and redirected from detail. The original fixture file survived registration removal.
- Light, Dark, and System were selected through the theme menu. System followed the emulated OS preference. Sampled input text and dialog description contrast reached at least 4.5:1 in each selected mode. Browser layout checks at 320, 768, and 1440 CSS pixels found no horizontal overflow in the listing or long-path details, and the long-path folder picker remained within the viewport. The run captured no application console errors, uncaught exceptions, hydration failures, unexpected HTTP or network failures, or daemon credentials in the inspected browser traffic. Expected validation, conflict, missing-record, and outage responses occurred during the negative tests.
- Corrected two picker defects exposed by keyboard testing. The picker form now sits outside the project form's React event tree, so Enter during folder navigation cannot trigger registration. Closing the picker explicitly returns focus to Browse. The project form also guards its submit handler while inputs are invalid or a mutation is pending.
- The final regression matrix passed with **58/58 Node tests** (9 persistence/path, 12 PostgreSQL integration, 37 daemon/filesystem/security/gateway). Prisma schema validation, client generation, database connectivity, both TypeScript targets, ESLint, both production builds, compiled daemon liveness and readiness, and Git whitespace checks passed.

To repeat the rendered checks, build both runtimes and run `node scripts/verify-project-ui.mjs` from the repository root with an empty `devstation_test` database and Edge available. `DEVSTATION_BROWSER` can point to another compatible Chromium executable. The harness aborts if registered projects already exist in the test database.

The browser run covers Windows Edge and the requested viewport widths. A distinct Windows ACL-denial fixture and cross-engine rendering remain unverified. The contrast samples cover the named text surfaces. The inherited Prisma advisory and daemon readiness limitations still apply.

PR-04 is ready to commit and raise following review of the unstaged changes.
