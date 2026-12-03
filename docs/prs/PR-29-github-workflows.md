# PR-29 GitHub Actions CI Foundation

## Base and scope

The implementation uses the original `E:\DEV\devstation\next` checkout on `ci/github-workflows`. The direct parent, merge base with `origin/main`, and live `main` and `release` all resolved to `db11b526b2eb824381f293e2b5dde093175c73d2` during final review. PR-29 is the implementation phase label. GitHub allocated #29 to the earlier terminal-delete pull request. [Windows distribution plan](../WINDOWS_DISTRIBUTION_PLAN.md) · [Implementation timeline](../IMPLEMENTATION_TIMELINE.md)

## Workflow review

The `CI` workflow runs the `Windows verification` job for PR `opened`, `reopened`, `synchronize`, and `ready_for_review` events across all base branches. It verifies GitHub's PR merge candidate when one is available. Pushes to `main` and `release` verify their exact commit. Concurrency groups cancel superseded runs for the same PR and give each push its own group. The job cap is 45 minutes. The install and frontend build each have 15 minutes, the daemon regression suite has 10 minutes, and each production smoke check and PostgreSQL cleanup has five minutes. GitHub must validate the time budgets under hosted runner load. [Workflow](../../.github/workflows/ci.yml) · [GitHub Actions events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows) · [Concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)

The workflow requests `contents: read`, disables credential persistence, and executes fixed PowerShell commands. Event data selects the concurrency group outside the shell. The workflow uses the npm download cache keyed by the lockfile. It has no artifact upload, deployment, signing, tagging, or release publication step. Test counts and skips are visible in the suite output.

| Tool | Selected version |
| --- | --- |
| Checkout | `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1` (`v7.0.1`) |
| Setup Node | `actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` (`v7.2.0`) |
| Runner | `windows-2025` x64 with PowerShell 7 and PostgreSQL 17 from `PGBIN` |
| App runtime | Node `22.23.5` x64 |

Both action SHAs matched their upstream tags. The published Windows x64 Node release meets the locked Next.js, Prisma, and tsx engine constraints. The runner inventory lists PowerShell, Node, PostgreSQL, and Edge. The job checks x64 Node, the Windows build floor for ConPTY, the .NET Framework x64 C# compiler, and Windows PowerShell. Actual compiler and ConPTY behavior, runner account permissions, image versions, and PostgreSQL 17 provisioning remain hosted checks. [Checkout release](https://github.com/actions/checkout/releases/tag/v7.0.1) · [Setup Node release](https://github.com/actions/setup-node/releases/tag/v7.2.0) · [Node release](https://nodejs.org/en/blog/release/v22.23.5) · [Runner inventory](https://github.com/actions/runner-images/blob/main/images/windows/Windows2025-Readme.md) · [ConPTY platform requirements](https://learn.microsoft.com/en-us/windows/console/createpseudoconsole)

## PostgreSQL and credentials

The job creates a unique cluster under runner temp on an available IPv4 loopback port with SCRAM authentication. It checks the server's data directory, then provisions separate non-superuser owners for `devstation` and `devstation_test` and verifies database name, connected role, and lack of cross-database CONNECT access. Both configuration paths deploy and check the same five migrations on that cluster. Fixture scripts use the verified test database URL and retain the existing database-name guards.

The job generates fresh passwords, daemon token, and encryption key. It registers masks before credential use and exports encoded URLs and runtime credentials through the runner step environment file. The temporary bootstrap password file is removed after initialization. Raw SQL diagnostics are withheld. Hosted jobs use the generated values from a fresh checkout. Cleanup verifies the resolved temporary paths, stops the owned cluster with a 30-second shutdown deadline, confirms exit, and removes its directory. The workflow schedules cleanup after failure or cancellation where Actions permits. [PostgreSQL provisioning](../../scripts/ci-postgresql.mjs)

## Local verification

Final local checks used the checksum-verified Windows x64 Node 22.23.5 distribution, npm 10.9.9, and a disposable cluster on local PostgreSQL 18.3. An earlier implementation pass used Node 22.23.3. All 36 declared direct dependencies matched the existing lockfile, and the Windows x64 SWC, Tailwind Oxide, Lightning CSS, resolver, and esbuild packages were present. Active `tsx` processes use this checkout, so the clean `npm.cmd ci` gate remains mandatory on the fresh hosted runner. The manifests and lockfile were preserved.

| Regression suite | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Persistence unit | 23 | 0 | 0 |
| Daemon and native Windows | 255 | 0 | 0 |
| PostgreSQL integration | 15 | 0 | 0 |
| Total | 293 | 0 | 0 |

Actionlint 1.7.12 passed. Prisma schema validation and generation, deploy and status for all five migrations on both databases, both typechecks, lint, and both production builds passed. The daemon build used the existing .NET Framework compiler and emitted x64 Job Supervisor, Terminal Supervisor, Port Manager, and Folder Picker binaries in `dist/daemon/windows`. The production verifier exercised the compiled daemon and custom web server on isolated ports, authenticated database readiness, rejection of a direct request without the daemon token, the fixed web-to-daemon gateway, TCP streaming and recovery, and terminal deletion in headless Edge. The folder dialog still requires interactive Windows desktop evidence.

Local PostgreSQL provisioning took 11.4 seconds, the daemon and native suite took 38.1 seconds, and the frontend and daemon builds took 15.8 and 13.4 seconds. The TCP smoke check took 81.9 seconds. Headless Edge 158.0.4370.45 took 21.2 seconds and passed at 1440×900 and 375×667 in Light, Dark, and System.

The cleanup guard rejected an unowned temporary path and removed the partial directory when provisioning failed before initialization. The completed run removed its temporary PostgreSQL, credential, and browser/TCP resources and left no new native helpers running. The local `.env` and lockfile hashes were unchanged. The ordinary ignored build outputs remain available in the original checkout.

## Hosted acceptance after manually opening the PR

1. Open a PR from `ci/github-workflows` into `main`. In its Checks tab, open **CI / Windows verification** and record the run link, event, and checked SHA. Approve the run through normal repository policy if GitHub requires it.
2. Confirm a fresh `windows-2025` x64 runner used Node 22.23.5 and PostgreSQL 17, completed `npm.cmd ci`, and reported the compiler, PowerShell, and Edge versions. Confirm separate loopback databases, all five migrations current on both, both typechecks, lint, the three test suites with 293 expected passes, and both production builds with four native outputs.
3. Confirm TCP streaming and headless Edge terminal deletion pass and the cleanup step reports removal of the disposable cluster. Record any skip with the test name and reason. A missing check, failed step, unexpected skip, or inventory change needs investigation before hosted acceptance.
4. On failure, identify the first failing step and retain the run link, SHA, tool versions, sanitized error, and test totals. Check runner prerequisites for setup failures, lockfile and Windows optional dependencies for install failures, and the disposable-cluster startup, migration, and cleanup steps for database failures. Check font access and the browser version for build and smoke failures. Rerun the same SHA for a confirmed transient failure and use a reviewed change for a source failure.
5. Record successful or applicable cancellation evidence for the four configured PR activities and for stacked, `main`-target, and `release`-target PRs. Record actual `main` and `release` push checks against their push SHAs through normal integration and promotion or an approved sandbox. Hosted Actions policy, runner behavior, full trigger coverage, and interactive Windows evidence are pending.

## Reviewed file inventory

| File | Change |
| --- | --- |
| `.github/workflows/ci.yml` | Windows CI triggers, permissions, concurrency, and verification gates |
| `scripts/ci-postgresql.mjs` | Disposable PostgreSQL provisioning and cleanup |
| `scripts/verify-logs-browser.mjs` | Production TCP smoke assertions for daemon authentication and database readiness |
| `docs/WINDOWS_DISTRIBUTION_PLAN.md` | Approved architecture, roadmap, and PR-29 scope |
| `docs/IMPLEMENTATION_TIMELINE.md` | PR-29 and the postponed application feature |
| `docs/prs/PR-29-github-workflows.md` | Source review, verification evidence, and hosted acceptance instructions |
