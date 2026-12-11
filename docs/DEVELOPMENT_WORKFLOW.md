# DevStation Development Workflow

## Service environment setup

After deploying the reviewed Prisma migration to both databases, run `npx.cmd tsx scripts/provision-environment-key.ts` to add a dedicated encryption key to ignored `.env`. The script refuses key generation if encrypted rows already exist. Back up the key securely. Run `npx.cmd tsx scripts/audit-service-port-config.ts development` and `... test` before `npx.cmd tsx scripts/migrate-service-port-config.ts development` and `... test`; these scripts report counts and blockers without printing values. Never reset databases to apply this change.

Run the terminal with the supported custom web entry points, npm.cmd run dev or npm.cmd run start after building. The Windows daemon build includes the terminal supervisor. See the [terminal verification commands](prs/PR-09-powershell-terminals.md#changed-areas-and-verification).

## Runtime-hardening verification

The Edge verifier can set a narrowly validated `.next/verification-<port>` build directory so it does not stop or reuse an unrelated development server holding the ordinary `.next/dev/lock`. The fixture removes that directory, test database rows, native processes, listeners, and temporary project directory during cleanup.

Before final review run the complete unit/integration suites, Prisma validation/generation and both migration status commands, database connectivity, frontend and daemon TypeScript, ESLint, Next and daemon/native production builds, `npm.cmd audit --json`, and `git diff --check`. Do not stage generated Prisma output, native executables, browser profiles, terminal transcripts, or verification fixtures.

## Repository baseline

The Git repository root is the directory containing this document, not its parent workspace directory. npm is the package manager; preserve and update `package-lock.json` whenever an approved dependency change occurs. Follow repository-local `AGENTS.md` instructions, including consulting the installed Next.js documentation before implementing framework behavior that may differ in this Next.js version.

Use `npm.cmd run dev` for development and `npm.cmd run build` followed by `npm.cmd run start` for production-style verification. Both web modes use the same custom Node HTTP entry point and `DEVSTATION_WEB_PORT`. The daemon remains a separate process. With plain Next.js CLI startup the log stream intentionally returns 503.

Development uses Next.js's bundled Webpack compiler and Fast Refresh. The production build continues to use Turbopack.

The custom entry point uses the documented Next.js request handler and Node 22 TypeScript transformation. Deploy the repository server source and web build together with their runtime dependencies. Next.js standalone output does not package this server. A future Windows executable distribution must include an equivalent HTTP response owner and preserve its socket cleanup policy.

## Stacked pull requests

Every implementation phase uses a dedicated descriptive branch. The first branch is created from the latest `main`; every later branch is created from its immediate dependency branch. Each pull request targets its immediate dependency branch, not `main`, until it becomes the bottom of the stack.

Example:

```text
main
└── feat/frontend-foundation
    └── feat/persistence-foundation
        └── feat/daemon-foundation
```

For that stack:

- `feat/frontend-foundation` targets `main`.
- `feat/persistence-foundation` targets `feat/frontend-foundation`.
- `feat/daemon-foundation` targets `feat/persistence-foundation`.

Use pull request numbers only in planning documents and pull request metadata. Never put a PR number in a branch name or any runtime identifier. Branch names describe behavior, for example `feat/port-management` or `fix/terminal-resize`.

Never merge pull requests automatically. Never push implementation changes directly to `main`. A maintainer explicitly reviews and merges each pull request in dependency order.

## Starting a phase

1. Confirm the repository root with `git rev-parse --show-toplevel`.
2. Inspect `git status --short --branch` and report unexpected changes before switching branches.
3. Fetch the relevant remote branch and verify the intended dependency is current.
4. Switch to the immediate dependency branch.
5. Create the descriptive phase branch from that exact commit.
6. Confirm ancestry and the intended pull-request base before implementation.

Do not discard, overwrite, stash, or absorb another contributor's work without explicit agreement.

## Implementation discipline

- Keep changes within the documented phase boundary.
- Preserve the existing shadcn configuration, generated tokens, and typography unless a requirement justifies a reviewed change.
- Prefer server components and introduce client boundaries only for actual interactivity or browser APIs.
- Use Lucide React exclusively for interface icons.
- Do not report placeholder data as live daemon, process, port, or database state.
- Record consequential architectural decisions in documentation alongside code.
- Review generated code and dependency changes rather than accepting them blindly.

## Dependency changes

Before installing a package, document the capability gap, compare it with installed dependencies and platform APIs, check maintenance and licensing, and identify client/server bundle impact. Use npm and keep the manifest and lockfile in the same reviewed change. Do not add speculative dependencies for future phases.

## Staging and verification

Never use `git add .`. Stage only explicitly reviewed files by path, for example:

```powershell
git add -- app/layout.tsx components/app-shell/app-shell.tsx
```

Before any commit, run all of the following and inspect their output:

```powershell
git status
git diff --cached --stat
git diff --cached --check
```

Also review the full staged patch with `git diff --cached`. If unrelated or generated files appear, unstage them by explicit path and investigate before proceeding.

## Required quality checks

Run checks appropriate to the phase. Frontend changes require at minimum:

```powershell
npm run typecheck
npm run lint
npm run build
```

Add focused tests as test infrastructure and behavior are introduced. Daemon and persistence phases require their own unit, contract, and integration checks. Windows-specific behavior must be verified on supported Windows environments rather than inferred from portable unit tests.

Document any check that cannot run, including the exact blocker. A passing build does not replace interaction, accessibility, security, or failure-state review.

## Pull request preparation

For PR-35 maintenance verification, build the Windows package and point the installer builder at its verified manifest digest. Run the disposable maintenance fixture on a standard-user Windows session. The harness provisions a new loopback cluster and isolates installation paths, Windows registration, shortcuts, and the browser profile. The separate backup regression compares a populated fixture database with an isolated restore. See the exact commands and outstanding acceptance in [PR-35](prs/PR-35-windows-installer.md#e-maintenance-lifecycle).

Run `npm.cmd run package:windows:installer:verify -- audit --manifest-sha256 <digest>` after compiling. Use `-- foundation` for the sentinel suite or `-- run --profile <profile> --major <17|18>` for an isolated database or maintenance job. Use `--download-compiler` for a cold compiler cache and `--upgrade-runtime dist/package/windows-x64-fixture-0.0.2` for the versioned upgrade profiles. The full profile list and hosted job budgets are in the [Stage F record](prs/PR-35-windows-installer.md#f-ci-and-acceptance).

For interactive acceptance, use the hash-verified unsigned Setup artifact on a disposable standard-user Windows 11 system with supported Chrome and a DBA-authorized PostgreSQL connection. Review the database and workload changes presented by Setup. After activation, start DevStation using either Windows shortcut. Use the matching or newer installer for maintenance, and Windows Apps & Features for the registered uninstaller. The uninstaller preserves the database and private user configuration. Follow the [DBA backup, migration and recovery procedure](DATABASE.md#windows-installer-maintenance-backups) before a schema-changing upgrade.

A pull request description should state:

- the immediate dependency/base branch;
- scope and explicit non-goals;
- key implementation decisions;
- screenshots or recordings for visible UI changes in relevant themes/viewports;
- verification commands and results;
- migrations, security implications, risks, and unresolved follow-ups;
- impact on descendant branches in the stack.

When an ancestor changes, rebase or otherwise update descendants deliberately, verify the resulting diff against the new base, and rerun relevant checks. Do not change a stacked pull request to target `main` merely to simplify the graph.

## Merge policy

- No automatic merges.
- No direct implementation pushes to `main`.
- Merge in dependency order after explicit review.
- After an ancestor merges, update the next pull request base/branch carefully so its diff contains only its own phase.
- Delete branches only after their work is merged and no descendant still depends on them.

For PR-09 terminal verification on Windows, run `node scripts/verify-logs-browser.mjs --terminal-final` against the compiled daemon and production web build; set `DEVSTATION_NEXT_MODE=dev` for the supported development entry point. This fixture uses a visible Microsoft Edge window and the actual Windows clipboard. It restores the original text clipboard value at cleanup when Edge remains available. Run daemon tests with `npx.cmd tsx --test --test-concurrency=2 tests/daemon/*.test.ts` to keep the inherited paused SSE timing fixture isolated from concurrent browser pressure. The terminal fixture creates only isolated test sessions and uses `devstation_test`.
