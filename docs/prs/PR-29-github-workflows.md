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
2. Confirm a fresh `windows-2025` x64 runner used Node 22.23.5 and PostgreSQL 17, completed `npm.cmd ci`, and reported the compiler, PowerShell, and Edge versions. Confirm separate loopback databases, all five migrations current on both, both typechecks, lint, the three test suites with 294 expected passes for the correction, and both production builds with four native outputs.
3. Confirm TCP streaming and headless Edge terminal deletion pass and the cleanup step reports removal of the disposable cluster. Record any skip with the test name and reason. A missing check, failed step, unexpected skip, or inventory change needs investigation before hosted acceptance.
4. On failure, identify the first failing step and retain the run link, SHA, tool versions, sanitized error, and test totals. Check runner prerequisites for setup failures, lockfile and Windows optional dependencies for install failures, and the disposable-cluster startup, migration, and cleanup steps for database failures. Check font access and the browser version for build and smoke failures. Rerun the same SHA for a confirmed transient failure and use a reviewed change for a source failure.
5. Record successful or applicable cancellation evidence for the four configured PR activities and for stacked, `main`-target, and `release`-target PRs. Record actual `main` and `release` push checks against their push SHAs through normal integration and promotion or an approved sandbox. Hosted Actions policy, runner behavior, full trigger coverage, and interactive Windows evidence are pending.

## First hosted run and correction

The first hosted run for GitHub PR #30 checked out merge candidate `41442654254b7da1528651b8ea6de74c4cc8f36a` from head `3875ea55b9b8b9e3e777473291902535b2fab75f`. The job used Windows Server 2025 build 26100, runner image `windows-2025-vs2026` version `20261123.321.1`, Node 22.23.5, PowerShell 7.6.10, and runner-provided PostgreSQL 17. The pinned runner inventory lists PostgreSQL 17.12. The checkout and Actions temporary storage were under `D:\a`. The Windows account's process temp path used the short-name parent `C:\Users\RUNNER~1\AppData\Local\Temp`. [Hosted run](https://github.com/razi-vayalkara/dev-station/actions/runs/47135959827) · [Job log](https://github.com/razi-vayalkara/dev-station/actions/runs/47135959827/job/144358002719) · [Runner inventory](https://github.com/actions/runner-images/blob/win25-vs2026/20261123.321/images/windows/Windows2025-VS2026-Readme.md)

The clean install, cluster setup, Prisma validation and generation, five migrations and status on both databases, typechecks, lint, persistence tests (23 passed), native compilation within the daemon suite, and cluster cleanup passed. The daemon command used the existing `tsx --test tests/daemon/*.test.ts` file-level scheduling. It reported **178 passed, 77 failed, zero skipped or cancelled** out of 255 tests. The failure prevented the PostgreSQL integration suite, production builds, TCP smoke, and Edge smoke from running.

| Category | Failed | First evidence and scope |
| --- | ---: | --- |
| Fixture path identity | 76 | Discovery test #14 raised `PROJECT_ROOT_CHANGED`. The category comprises discovery (34), filesystem (3), folder picker (1), process manager (37), and persisted native service environments (1). Expected statuses, launch errors, listener waits, and ownership cleanup errors cascaded from operations that never started. |
| Independent terminal pressure | 1 | Test #234, “slow native input consumer keeps pending input bounded and termination responsive,” reached its pressure loop without observing an input rejection. |

<details>
<summary>Failed TAP cases by file</summary>

**`discovery.test.ts`**

```text
14 - browser discovery rejects stale revisions and identity and forwards cancellation
16 - package-manager declaration boundary: 120-character version
17 - package-manager declaration boundary: 121-character version with npm lockfile
18 - package-manager declaration boundary: empty version
19 - package-manager declaration boundary: malformed version
20 - package-manager declaration boundary: unsupported manager
21 - package-manager declaration boundary: 160-character declaration
22 - package-manager declaration boundary: 161-character declaration
23 - package-manager declaration boundary: conflicting lockfile
24 - package-manager declaration boundary: pnpm
25 - package-manager declaration boundary: Yarn
26 - package-manager declaration boundary: Bun
27 - recognizes supported Python requirements and ignores directives and unsupported references
28 - checks the deadline while iterating Python requirements
29 - bounds CPU-heavy TOML on timeout or cancellation and releases scan capacity
30 - serves independent authenticated HTTP requests during concurrent near-limit requirements scans
32 - discovers npm scripts and versions without running them
33 - discovers pnpm scripts and versions without running them
34 - discovers yarn scripts and versions without running them
35 - discovers bun scripts and versions without running them
36 - keeps owning workspace scripts separate and ignores excluded and unrelated siblings
37 - conflicts suppress invocations and malformed manifests preserve safe evidence
38 - detects fixture for Dart, Flutter, Dio
39 - detects fixture for Dart
40 - detects fixture for Python, FastAPI, Flask, Django, uv, Pipenv
41 - detects fixture for Maven, Gradle, Kotlin DSL
42 - detects fixture for Go, Gin, Fiber
43 - detects fixture for Rust, Cargo, Axum
44 - detects fixture for .NET SDK, .NET, C\#
45 - detects fixture for PHP, Composer, Laravel
46 - detects fixture for Docker, Docker Compose
47 - rejects unsafe links, blocked directories, oversized files, deep JSON and YAML aliases
48 - caps detection contracts and handles large directories without choosing a random project
50 - fixed gateway and authenticated daemon preserve identity and bound upstream payloads
```

**`filesystem.test.ts`**

```text
53 - lists only immediate directories deterministically with a bound and parent
55 - accepts project roots and children while rejecting outside and sibling-prefix directories
56 - prevents junction or symbolic-link escape when the platform permits fixture creation
```

**`folder-picker.test.ts`**

```text
61 - native service selection validates real containment before accepting the path
```

**`process-manager.test.ts`**

```text
165 - a stalled Windows TCP log receiver is disconnected while the managed process and a healthy viewer progress
166 - actual managed child receives selected profile and restart reloads the running profile
167 - a live descendant remains owned after root exit and across restart
169 - CreateProcess rejection produces a startup failure with no owned execution
171 - the supervisor preserves empty, quoted, Unicode and trailing slash arguments on both output channels
172 - actual Windows execution retains distinct stdout and stderr and streams later output
174 - Windows fixture output remains live under retention pressure and history stays bounded across executions
180 - launches and stops a real fixture through the translated npm wrapper
181 - launches real HTTP fixtures with environment and command-argument ports
182 - injects configured ports and strips secrets only in the child environment
183 - preserves structured command-port argument boundaries
184 - rejects an occupied configured port without terminating its external owner
185 - starts and stops an actual long-running Windows process
186 - stops the root and multiple descendants in a real owned job
187 - prevents concurrent duplicate starts and locks active configuration
188 - restart creates a fresh execution only after the previous process exits
189 - project operations preserve partial failures
190 - concurrent services cannot reserve the same configured port
193 - records unexpected non-zero exits as failures
194 - does not report an immediately exited process as running
195 - shutdown terminates owned processes and rejects new launches
196 - preparation streams ordered Windows output and snapshots the profile across all jobs and restart
197 - a Windows preparation descendant gates startup and exact Kill Port cancels the generation
198 - a preparation deadline cleans up a real Windows descendant after its root exits
199 - a later failure preserves real output and prevents main startup
200 - Stop cancels preparation before-first while executable resolution is pending
201 - Stop cancels preparation between-commands while executable resolution is pending
202 - Stop cancels preparation before-main while executable resolution is pending
203 - main refuses a test-owned port acquired during preparation and preserves output
204 - preparation resolves executables and rechecks junction containment before spawning
205 - Windows supervisor loss during preparation blocks replacement after descendant cleanup
206 - daemon shutdown cancels a Windows preparation descendant and blocks later steps
207 - expired startup admission launches nothing and a rejected request cannot cancel admitted preparation
208 - bulk preparation has four daemon-wide slots and maintains partial admission results
209 - forced daemon controller death closes preparation jobs via the control pipe
210 - the sequence deadline constrains later commands independently of the per-command limit
212 - Restart reserves its preparation slot while the old native job is stopping
```

**`service-environment-native.test.ts`**

```text
225 - persisted PostgreSQL profiles reach a real managed Windows child
```

**`terminal-manager.test.ts`**

```text
234 - slow native input consumer keeps pending input bounded and termination responsive
```

</details>

### Directory identity

Hosted filesystem test #53 gave both path spellings in its assertion. The lexical parent contained `RUNNER~1`; the inspected parent contained `runneradmin`. Several fixtures created paths from `tmpdir()` and injected them as saved project identities. Production project registration resolves through `inspectDirectory` before persistence. Persistence normalizes path spelling but does not resolve filesystem aliases. Runtime, discovery, service folder selection, and project terminal validation rely on that canonical registration contract. Process-manager test #169 failed at root validation before reaching its expected `PROCESS_START_FAILED`.

A local Windows probe used `GetShortPathNameW` to obtain the same kind of 8.3 ancestor alias. The requested path and fixture's old saved identity were `…\DEVSTA~3\Temp\Project with spaces`. Lexical normalization and JavaScript `fs.realpathSync` preserved the alias. The production `fs.promises.realpath` result and `fs.realpathSync.native` both expanded it to `…\DevStation Long Profile <fixture>\Temp\Project with spaces`. The alias failed saved-root validation and the canonical identity passed. The probe used disposable directories and left the filesystem settings unchanged.

The shared fixture helper resolves its temporary parent through the same `inspectDirectory` path used by project registration. Process-manager, discovery, filesystem, picker, and persisted environment fixtures use it. The new managed-service regression uses an aliased ancestor and a project name containing spaces and Unicode. It checks canonical identity, an equivalent case/separator spelling, rejection of the saved alias, and real launch and stop. Existing genuine root replacement, ancestor junction replacement, namespace, containment, and invalid-executable assertions remain in place. Production validation and its residual filesystem race assumptions are unchanged.

### Native terminal pressure

The previous test paced writes by elapsed time and expected a rejection without deliberately restricting native transport consumption. Its readiness text also appeared in the command sent to PowerShell, so echoed input could match it before the child started. The hosted log proves there was no observed rejection. It does not establish the effective pipe capacity, the exact foreground process at that moment, or a production transport defect. The original test passed in an independent local run.

The replacement starts a real ConPTY producer and waits for its output marker, pauses reads from the native helper's actual stdout, and releases up to 4 MiB of producer output through a file signal. It observes a filled readable buffer and confirms out-of-band that the producer has not completed. Two 64 KiB writes exhaust the pending input budget, another write is rejected, and the independent PowerShell session still responds. Resuming the helper pipe drains the producer output and the acknowledgements that the helper sends after ConPTY writes. The same native session then acknowledges a resize and new input. The test requires verified termination within five seconds with another input frame pending. On failure it resumes stdout, including when the helper has exited with buffered output, then cleans up the helper, PowerShell session, and fixture files. Native runtime code, transport queues, and admission limits were preserved.

### Local correction verification

Node 22.23.5 passed nine focused directory, discovery, picker, and executable-precedence checks. Six additional checks passed with `TEMP` and `TMP` set to a real, test-owned Windows 8.3 ancestor alias. After the final cleanup changes, the terminal pressure test passed eight independent repetitions and the terminal suite passed all nine tests. An in-memory failure probe after the native pipe was paused reached the intended error and left no fixture directory or additional terminal helper.

| Regression suite | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Persistence unit | 23 | 0 | 0 |
| Daemon and native Windows | 256 | 0 | 0 |
| PostgreSQL integration | 15 | 0 | 0 |
| Total | 294 | 0 | 0 |

The new aliased-ancestor launch test accounts for the increase from 293. Final review reran all 294 tests, Prisma validation and generation, both typechecks, lint, and the four x64 native helper checks. All five migrations were applied and current on both isolated local PostgreSQL 18.3 databases. The earlier correction run also passed both production builds and the runtime smoke checks. The production runtime rejected unauthenticated daemon requests, reported authenticated database readiness, and recovered delivery in both TCP backpressure cycles. Headless Edge passed terminal deletion at 1440×900 and 375×667 in Light, Dark, and System.

The local cluster and credential file, short-name and pressure fixtures, browser profiles, and runtime processes were cleaned up. The completed run reported no new native helpers, and the verification PostgreSQL port had no listener. Local `.env` and lockfile hashes matched their pre-run values. Hosted acceptance requires a fresh `synchronize` run for the correction on the existing GitHub PR #30.

### Correction inventory

| File | Change |
| --- | --- |
| `tests/daemon/project-fixture.ts` | Shared canonical temporary project fixture creation |
| `tests/daemon/discovery.test.ts` | Canonical discovery fixture root |
| `tests/daemon/filesystem.test.ts` | Canonical project roots and listing expectations |
| `tests/daemon/folder-picker.test.ts` | Canonical persisted-root stand-in for native selection |
| `tests/daemon/process-manager.test.ts` | Canonical fixture roots and aliased-ancestor launch regression |
| `tests/daemon/service-environment-native.test.ts` | Canonical root in direct PostgreSQL fixture setup |
| `tests/daemon/terminal-manager.test.ts` | Native pipe pause, bounded pressure, recovery, and cleanup verification |
| `docs/prs/PR-29-github-workflows.md` | Hosted failure analysis and correction evidence |

## Reviewed file inventory

| File | Change |
| --- | --- |
| `.github/workflows/ci.yml` | Windows CI triggers, permissions, concurrency, and verification gates |
| `scripts/ci-postgresql.mjs` | Disposable PostgreSQL provisioning and cleanup |
| `scripts/verify-logs-browser.mjs` | Production TCP smoke assertions for daemon authentication and database readiness |
| `docs/WINDOWS_DISTRIBUTION_PLAN.md` | Approved architecture, roadmap, and PR-29 scope |
| `docs/IMPLEMENTATION_TIMELINE.md` | PR-29 and the postponed application feature |
| `docs/prs/PR-29-github-workflows.md` | Source review, verification evidence, and hosted acceptance instructions |
