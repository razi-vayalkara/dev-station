# PR-30 Production Build and Runtime Packaging

## Baseline and acceptance

The original checkout at `E:\DEV\devstation\next` was clean on `feat/production-build`. HEAD, freshly fetched `origin/main`, and `FETCH_HEAD` agreed at `91a2b31b797107851866a1a4815b0c2f59837d5a`. This is the merge of GitHub PR #30, which integrated PR-29 CI and the Windows 8.3 fixture and native terminal backpressure corrections. The GitHub API reported success for the push workflow at that exact SHA. [Hosted main run](https://github.com/razi-vayalkara/dev-station/actions/runs/47145240931) · [PR-29 verification record](PR-29-github-workflows.md)

Acceptance requires a verified, relocatable Windows x64 runtime with both production entry points, all four native helpers, all five migrations, a locked dependency and license inventory, and matching web and daemon build identity. Verification uses external disposable PostgreSQL, the bundled executable, the existing production transport and browser fixtures, and the full PR-29 regression suite.

## Build and verification

From the original Windows x64 checkout with Node 22, its npm, the inbox x64 .NET Framework `csc.exe`, and locked build dependencies installed:

```powershell
npm.cmd ci
npm.cmd run test:package
npm.cmd run package:windows
npm.cmd run package:windows:verify -- --integrity-only
```

`package:windows` fetches the official Node ZIP over HTTPS with a bounded size and deadline. To reuse an already downloaded copy, pass `-- --node-archive <absolute-zip-path>`. Both paths require the archive SHA-256 `4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3`, published by Node.js, before extraction. Windows Authenticode validation confirms the extracted executable's trusted OpenJS Foundation signature. The builder and verifier check its exact version, platform, architecture, and the PE architecture of the executable and native helpers. The builder copies the executable and upstream license from the ZIP. [Official distribution](https://nodejs.org/en/download/archive/v22.23.5) · [Published SHA-256](https://nodejs.org/en/blog/release/v22.23.5/)

The builder and verifier also compare `node/node.exe` against the independently published Windows x64 executable SHA-256 `247e9693d316da9857e44990e5e11709f596f18112251b8026ec6eed80bdf38a` before invoking it. This check is independent of the locally generated file inventory.

For the complete smoke test, supply `DEVSTATION_PACKAGE_DATABASE_URL` for a newly provisioned, empty `devstation` database and `TEST_DATABASE_URL` for an empty `devstation_test` database with all five migrations applied. Both inputs must use the disposable loopback PostgreSQL cluster, explicit credentials and the public schema. The verifier accepts the default schema or `?schema=public` and rejects other query parameters and fragments before connecting. Input validation errors omit the connection strings. The PR-29 cluster script provisions both independently. In GitHub Actions the cluster script exports `DATABASE_URL` and the workflow passes that job-local value as `DEVSTATION_PACKAGE_DATABASE_URL`. Locally, use the same inputs from a temporary `GITHUB_ENV` file managed by the invoking shell. Set `DEVSTATION_BROWSER` when Edge is installed outside its normal location.

```powershell
npm.cmd run db:test:migrate:deploy
npm.cmd run db:test:migrate:status
npm.cmd run package:windows:verify
```

The verifier copies the package to an independent temporary directory whose runtime path has spaces and Unicode. It verifies the copied inventory, uses a PATH limited to System32 and inbox Windows PowerShell, and starts subprocesses by absolute bundled Node path with test-owned profile and temp directories. It uses the packaged Prisma CLI for `migrate deploy` and `migrate status` on `devstation`, leaves PostgreSQL running for a post-shutdown query, then runs the existing real TCP and Edge transport fixtures against `devstation_test`. The production smoke also exercises invalid configuration, occupied ports, unavailable PostgreSQL, authenticated readiness, frontend static assets, project and service registration, encrypted environment injection, ordered pre-commands and managed listener termination. Use `npm.cmd run package:windows:verify -- --native-picker` to add the existing actual folder dialog checks from a logged-in desktop. Always stop the isolated database using `node scripts/ci-postgresql.mjs stop`, with the same `RUNNER_TEMP`, `PGBIN` and `CI_POSTGRES_DIR` values used by its owner.

## Runtime layout and closure

```text
dist/package/windows-x64/
  node/node.exe, LICENSE
  .next/BUILD_ID, production manifests, server/, static/
  public/
  next.config.ts
  scripts/web-server.mjs, web-http-listener.mjs
  lib/ and daemon/src/config/       # local custom server and Prisma config imports
  dist/package.json
  dist/daemon/src/index.js and its emitted modules
  dist/daemon/windows/DevStation.{JobSupervisor,TerminalSupervisor,PortManager,FolderPicker}.exe
  dist/lib/, dist/generated/prisma/
  generated/prisma/
  node_modules/                    # app, daemon and migration dependency closure
  prisma7.config.ts
  prisma/schema.prisma, migrations/
  package.json, package-lock.json  # generated runtime dependency projection
  runtime.env.example
  build-info.json, runtime-manifest.json, third-party.json
```

The custom server continues to own the Node HTTP listener, Service Logs SSE with downstream socket backpressure, and Terminal WebSocket upgrades. Its regular Next.js production router serves pages and static assets. Next uses the explicit application working directory for its tracing root and Turbopack root. This avoids lockfile discovery in ancestor directories after relocation. The build keeps the Node type-transform flag for the parameter properties in `LogAdmission`. It uses the installed TypeScript compiler to discover local value imports and verifies staged files against Next's production traces. The daemon build uses the existing NodeNext compiler, generated Prisma client, and helper build. The staged `dist` retains its ESM boundary and native helper paths. Build caches, standalone build tools, application source maps and traces, and desktop or test fixtures stay outside the runtime.

An offline npm lockfile projection retains the existing production roots, promotes the version-matched Prisma CLI in the staged package, and includes the locked `semver` package required by the Next server trace. `shadcn` and `tw-animate-css` are CSS build inputs whose compiled CSS ships in `.next/static`. The projection is checked against the original lockfile by install path, version, registry URL and integrity before `npm ci --omit=dev`. Windows optional dependencies, including Next x64 SWC and Sharp, are resolved by npm. The web uses Next, React, the built UI and WebSocket/SSE modules. The daemon uses Hono, WebSocket transport, project discovery modules, generated Prisma Client, `pg`, and the Prisma PostgreSQL adapter. The Prisma CLI, config loader, and x64 schema engine use the same tree. Updates start with the normal repository lockfile, then regenerate and verify the projection. `third-party.json` records installed packages, versions, integrity, declared licenses and notice references. It also identifies the application, Next trace, and migration roots. The license files shipped by dependencies remain alongside the packages. The inventory also records the 80 excluded embedded PostgreSQL assets. Prisma development commands carry duplicate PGlite engine, initialization, extension, and seed files through `@prisma/dev` and `@electric-sql`. The stage removes those payloads and keeps the Prisma schema engine used by external PostgreSQL migrations.

The builder runs the underlying daemon and web builds with a filtered environment, a syntactically valid non-secret placeholder for Prisma generation, and Next's processed-environment guard. It copies explicit runtime inputs and excludes developer dotenv files. The runtime configuration template supplies placeholders. Configure the runtime with `DATABASE_URL`, `DAEMON_HOST`, `DAEMON_PORT`, `DAEMON_URL`, `DAEMON_AUTH_TOKEN`, `DEVSTATION_WEB_PORT`, and `DEVSTATION_ENV_ENCRYPTION_KEY`. The database URL must target `devstation` and the loopback daemon URL must match the configured host and port. Use a cryptographically random 32-byte base64url daemon token and a separate 32-byte base64 encryption key. External process configuration and credentials belong outside the immutable runtime tree.

`build-info.json` records the application version from the root package, full commit SHA, dirty status, UTC timestamp, Windows x64 and Node identity, migration and helper inventories, and build toolchain versions. Settings uses the same root application version. The authenticated daemon health reports that version, and the fixed web gateway exposes matching sanitized build identity in daemon diagnostics and web runtime metadata. The local manifest authenticates file integrity against its inventory, with relative Windows-safe POSIX-style paths, byte sizes and SHA-256 per file. `runtime-manifest.json` excludes itself. A future publisher signature is a separate trust input.

Packaging takes an exclusive lock under the ignored `dist/package` directory. It validates the stage before promoting it into `windows-x64`. A prior valid output is retained on staging failure and restored if promotion fails. Use the command exit status and build metadata to identify the result of the current invocation. On a hard interruption, check that the build owner has exited before clearing a stale `.building` lock and inspecting any retained `.stage-*` directory. A `previous` directory inside a retained stage can hold the preceding package after a failed restore.

## PR-31 and PR-32 handover

Set the working directory of each process explicitly to the installed runtime root. Resolve the binary, script and config arguments to absolute paths from that root. Start the daemon and check authenticated `GET /health/live` and `GET /health/ready` before relying on `/api/daemon/status` through the web gateway. The web and daemon default to `127.0.0.1:7700` and `127.0.0.1:7701`. Keep existing request deadlines, terminal/log shutdown handlers and daemon Job Object ownership. Both Node processes handle SIGINT/SIGTERM when delivered. Windows launcher integration should verify its actual shutdown delivery mechanism and wait for both owned processes to exit.

| Operation            | Arguments to `<runtime>\node\node.exe`                                                             |
| -------------------- | -------------------------------------------------------------------------------------------------- |
| Web                  | `--experimental-transform-types <runtime>\scripts\web-server.mjs start`                            |
| Daemon               | `<runtime>\dist\daemon\src\index.js`                                                               |
| Migration deployment | `<runtime>\node_modules\prisma\build\index.js migrate deploy --config <runtime>\prisma7.config.ts` |
| Migration status     | `<runtime>\node_modules\prisma\build\index.js migrate status --config <runtime>\prisma7.config.ts` |

The installer consumes the complete `dist/package/windows-x64` tree and uses the manifest and build identity to verify staged app files. Keep user configuration, keys and credentials in a separate mutable location and inject validated settings. Preserve the external PostgreSQL installation, database identity and migration history. The runtime needs x64 Windows with ConPTY support, inbox Windows PowerShell, and .NET Framework 4.x for the native helpers. The folder picker requires a logged-in desktop. The C# compiler, npm and repository checkout are build-time inputs.

## CI and local evidence

The existing Windows CI job keeps its triggers, pinned Actions, isolated PostgreSQL, static gates, and full regression inventory. Packaging builds the frontend and daemon once. The packaged migration gate uses the fresh production-shaped database and the existing TCP and Edge gates run on the relocated runtime. The Windows job retains its 45-minute cap, with 20 minutes for packaging and 12 for relocated verification. The production builds run once and staging and relocation need room for multiple copies of the roughly 756 MiB tree. Packaging downloads the pinned Node archive and uses the lockfile-backed npm cache. The workflow publishes no distribution files. Hosted feature-branch results require a run on this change.

Local checks passed frontend and daemon TypeScript, ESLint, Prisma validation and generation, both production builds, and manifest verification. The automated suites passed 309 tests with zero failures, skips or cancellations. Persistence passed 23, daemon/native passed 256, PostgreSQL integration passed 15, and packaging passed 15. The new files and previously formatted changed files pass Prettier. Existing formatting differences outside the edited blocks were preserved.

The packaging suite covers a valid inventory, a mismatched archive, a substituted x64 executable with a regenerated inventory, disposable database URL restrictions and credential-free parse errors, Windows-special and escaping paths, changed entry-point commands, and missing web entry point, helper, generated client, Prisma dependency or migration CLI. The remaining cases cover tampering and unexpected files, embedded PostgreSQL payloads, inconsistent application versions, and incorrect PE architecture.

The packaged CLI used bundled Node on the relocated runtime to deploy and verify the five migrations against PostgreSQL 18.3. The production smoke verified startup failure exit codes, preservation of occupied ports, 503 readiness with unavailable PostgreSQL, authenticated liveness, shared build identity, JavaScript and CSS, fixed gateway Host/Origin and CSRF behavior, and process ownership through lifecycle and port tests. A private test relay delivered the SIGTERM event to the real web and daemon handlers, awaited successful exits, and queried the still-running fixture database. Windows launcher signal delivery is a separate integration check.

The final relocated TCP run reclaimed the stalled sockets in 30,308 ms and 30,278 ms. Both cycles retained a healthy viewer, recovered daemon admission slots and managed stop, and served a replacement connection. The runtime and transport fixtures resolved modules from the relocated tree with no developer toolchain on PATH.

Headless Edge 158.0.4370.45 exercised native PowerShell input and output, WebSocket attachment, native resize acknowledgement, detach and reattach, and deletion with verified cleanup. The test passed at 1440×900 and 375×667 across Light, Dark, and System preferences. The optional headed fixture exercised the real Windows folder dialog on the logged-in desktop, including selection, rejection outside the project, cancellation and admission release after dismissal. Edge and the optional desktop picker receive the Windows known-folder variables required by Windows or Chromium. Browser data and the required headless runtime checks remain isolated in disposable profiles.

At the end of verification, both disposable databases had zero project or service rows and five applied migrations. The fixture owner stopped and removed its cluster and deleted the temporary credential file. The relocated runtime and test profiles were removed, and the original generated package remained available. A clean Windows VM and a hosted run of the feature-branch workflow remain pending. The package was built before staging, so its metadata correctly records the parent commit and a dirty working tree.

### Measured package size

The local dirty build from the verified parent contains 29,987 inventoried files and an additional manifest. It uses Windows 26H2 build 26300.9974, developer Node 22.23.3, npm 10.9.9, TypeScript 5.9.3, Next.js 16.4.6, Prisma 7.10.1, and .NET Framework C# compiler 14.8.10001.0. It bundles official Node 22.23.5.

| Component                                                |      Files |                        Bytes |
| -------------------------------------------------------- | ---------: | ---------------------------: |
| Bundled Node executable and license                      |          2 |                   87,225,921 |
| Next.js server output and manifests                      |        432 |                    3,383,856 |
| Next.js static assets                                    |         40 |                    1,890,420 |
| Application and shared node_modules                      |     19,414 |                  508,088,861 |
| Migration-only node_modules                              |      9,716 |                  183,778,338 |
| Custom web server modules and Prisma config imports      |         13 |                       51,507 |
| Compiled daemon and shared modules                       |         69 |                      369,599 |
| Four native helpers                                      |          4 |                       44,032 |
| Generated Prisma Client (TypeScript and JavaScript)      |         24 |                      403,746 |
| License and dependency inventory with referenced notices |        259 |                      712,250 |
| Other runtime files                                      |         14 |                      185,358 |
| Runtime manifest                                         |          1 |                    5,705,402 |
| **Total**                                                | **29,988** | **791,839,290 (755.16 MiB)** |

The underlying dependency tree occupies 692,482,529 bytes, including 258 referenced notice files. The table attributes packages reachable only through the migration roots to migration tooling and counts required shared dependencies once. Eight installed package locations are common to both required graphs. Optional Prisma client peer edges can also reach the CLI graph. The application and shared row carries installed optional peer or fallback packages that the required graphs do not classify. There is one staged dependency tree. The generated client ships both TypeScript for the application and compiled JavaScript for the daemon.

The largest package groups are Next.js (192,509,427 bytes), Windows SWC (110,267,909), Prisma Client (74,458,622), Prisma Studio Core (44,224,339), Prisma CLI (42,043,752) and Lucide (36,385,727). The largest individual files are the Windows SWC binary (110,267,392), Node executable (87,077,704), Prisma schema engine (20,791,808), Sharp libvips DLL (19,018,240) and Prisma Studio's CommonJS and ESM UI files (15,049,605 and 14,926,471). The locked dependencies retain 7,579 source maps (142,464,301 bytes), TypeScript through Prisma's peer closure, and native and WASM fallback assets. Targeted pruning would require separate package-specific evidence and full relocated verification.

The 80 excluded embedded PostgreSQL payloads saved 35,559,675 bytes. The runtime also excludes build caches, Next development output, repository files, installed test fixtures and npm cache data. The final scan found no configured local secret values or developer checkout or profile paths in the payload.

A temporary Windows `tar.exe -czf` archive measured 218,623,421 bytes (208.50 MiB) and was removed. Inno Setup has its own compression and installer overhead, so its size will be measured in PR-32.

### Source review inventory

| Files                                                                                                                                                  | Purpose                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `package.json`, `.github/workflows/ci.yml`                                                                                                             | Packaging commands and required CI gates                                          |
| `scripts/package-windows.mjs`, `scripts/windows-package-runtime.mjs`, `scripts/windows-package-process.mjs`, `scripts/windows-runtime.env.example`     | Staging, integrity, subprocess controls and configuration template                |
| `scripts/verify-windows-package.mjs`, `scripts/verify-packaged-app.mjs`, `scripts/verify-logs-browser.mjs`, `tests/packaging/windows-package.test.mjs` | Relocation, migrations, functional transports and negative verification           |
| `scripts/web-server.mjs`, `next.config.ts`                                                                                                             | Propagate startup and bind failures and use the explicit application runtime root |
| `daemon/src/config/environment.ts`, `daemon/src/app.ts`, `lib/build-identity.ts`, `lib/contracts/daemon.ts`, `lib/daemon/gateway.ts`                   | Application version and matching diagnostics identity                             |
| `eslint.config.mjs`, `tsconfig.json`                                                                                                                   | Keep generated packaging output outside source checks                             |
| `docs/prs/PR-30-production-build.md`, `docs/WINDOWS_DISTRIBUTION_PLAN.md`, `docs/IMPLEMENTATION_TIMELINE.md`                                           | Implementation record, roadmap and handover                                       |

The source dependency declarations, repository lockfile, Prisma schema and all five committed migrations are preserved. A focused test corrupts the Node ZIP and confirms that packaging rejects it before extraction, cleans the stage, and preserves the previous manifest. A second probe injects SIGINT into a package invocation and verifies the same cleanup and preservation. Abrupt machine or process loss that precludes cleanup remains a recovery case. Local scanning found no configured developer credential values or source checkout paths in generated application payloads. The clean-machine installation and publisher provenance checks remain separate from this local package verification.

## Hosted native terminal correction

The hosted Windows job for `d36bd515fd79c690ecfdc6206eddcfcf810153d8` ran Node 22.23.5 on `windows-2025-vs2026` image `20261123.321.1`. Test 235, `paused native output bounds pending input and recovers on the same terminal`, failed in 5,335.7303 ms. The `independent terminal stalled` assertion was reported at `tests/daemon/terminal-manager.test.ts:116:7`. The daemon suite reported 255 passed, one failed, and zero skipped. PostgreSQL cleanup succeeded. Packaging and relocated execution were skipped after the daemon suite failed. [Hosted job log](https://github.com/razi-vayalkara/dev-station/actions/runs/47172276270/job/144488567469)

`TerminalManager.create()` resolves on the native helper's startup record. That record identifies the created process and carries no PowerShell command result. The test started pressure without a shell-command handshake. It also retained only the last 256 characters of output, which could discard a valid marker before the next poll. The raw output can arrive in fragments and include prompt and ANSI control sequences. The original command already split its marker to avoid a match from echoed input. The hosted log contains no per-phase output or admission data, so it cannot distinguish startup latency, marker loss, and a real isolation stall. No packaging defect or production isolation defect was reproduced.

Locally the committed fixture passed once without intervention. A temporary probe delivered 4,096 characters of trailing fixture output immediately after the original observer matched the real native marker. The original test failed at the same assertion. The corrected observer passed with equivalent trailing output. The standalone regression covers fragmented marker bytes, adjacent ANSI sequences, echoed command text and subsequent output. The observer latches a successful match and keeps only a marker-length suffix between chunks.

The native test now observes output and input receipt before sending one nonce-marked PowerShell command for readiness. It waits for the actual result and native input receipt before pausing the producer. A second nonce-marked command must return its result and input receipt with the real helper pipe still paused and the producer still blocked. Both probes remove output and acknowledgement listeners in a `finally` block. Failures report elapsed time, session state, admission, receipt and marker state without printing terminal contents.

The helper sends an input receipt after writing the frame to ConPTY. The native wrapper consumes receipts in pending-write order, and the manager supplies the terminal ID. Each probe filters by that ID and the submitted byte count. Readiness consumes its receipt before the pressure probe registers its listener, and the fixture sends no other input to the healthy terminal. Each probe also requires its own split nonce marker, so echoed input or earlier output cannot satisfy the assertion.

Producer startup, pipe filling, responsiveness and each recovery check retain five-second deadlines. The first PowerShell command has a separate ten-second startup budget so the five-second pressure assertion continues to measure an already responsive shell. The 55-second outer bound accommodates the sequential deadlines and cleanup. The fixture retains two 64 KiB admissions, rejection beyond the byte budget, zero acknowledgements and no producer completion while paused, same-session resumption, acknowledgement recovery, native resize, subsequent input and verified termination within five seconds. Production queue limits, native implementation and CI gates are unchanged.

On bundled Node 22.23.5, all 20 consecutive focused runs passed with no helper or fixture directory additions. Producer startup took 179–240 ms, PowerShell command readiness 745–1,368 ms, response under pressure 56–141 ms, pressure recovery 2,535–2,748 ms, and native termination 198–243 ms. The hosted runner did not log resource utilization during the failure, so these local timings do not explain its load or establish hosted compatibility.

Seven temporary failure-injection runs stopped the fixture during producer startup, healthy shell startup, pipe pause, input admission, healthy responsiveness, recovery and termination. Each reached the injected failure, restored the original fixture-directory set, and left none of its recorded helper, Node producer or PowerShell PIDs running. The early producer-startup probe verified the helper PID before the native startup record was available. The probe sources were removed.

The Windows regression commands passed 310 tests with zero failures, skips or cancellations. Persistence passed 23, daemon/native passed 257, PostgreSQL integration passed 15 and packaging passed 15. Under full daemon-suite concurrency, shell command readiness took 1,374 ms, the pressure response took 64 ms and recovery took 2,719 ms. Both TypeScript checks, ESLint, changed-file formatting, Prisma schema validation and test-database migration deployment and status passed.

Both production builds and the four x64 helpers passed. The rebuilt package verified all 29,987 inventoried files. From the relocated runtime, bundled Prisma applied all five migrations to disposable PostgreSQL 18.3 and confirmed current status. Startup, readiness, static assets, the managed service and encrypted environment smoke tests passed. The relocated TCP verifier reclaimed stalled clients in 30,253 ms and 30,268 ms across its two recovery cycles. Headless Edge terminal verification passed. The post-shutdown check found five applied migrations and zero project or service fixture rows in both databases before the disposable cluster and its credential file were removed.

The correction changes `tests/daemon/terminal-manager.test.ts` and this implementation record. Hosted acceptance still requires the next workflow run to pass the daemon suite and reach and pass packaging, relocation, TCP and headless Edge verification.

## Hosted relocation path correction

The [hosted run for `4d78953`](https://github.com/razi-vayalkara/dev-station/actions/runs/47235686620/job/144714052874) passed the locked install, PostgreSQL 17 provisioning, Prisma validation and generation, test migrations, typecheck, lint, all 310 regression tests and packaging. The daemon/native suite passed all 257 tests, including the corrected native terminal pressure test. Packaging verified 29,987 files, and the relocated Node 22.23.5 executable ran Prisma migration deployment and status successfully against the disposable PostgreSQL instance. The next subprocess failed at `verify-packaged-app.mjs:107` with `next resolved outside the relocated package`. The wrapper at `windows-package-process.mjs:114` reported its exit code 1. TCP and headless Edge were never reached, and the hosted PostgreSQL cleanup succeeded.

A local reproduction used `GetShortPathNameW` to obtain a genuine alias for a disposable parent, set both `TEMP` and `TMP` through it, and ran the bundled Node 22.23.5 from a Unicode relocation fixture containing the packaged Next entry and package metadata. The following operands are shown relative to the local system temporary directory.

| Observation                               | Path                                                                                                                                                  |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `process.cwd()`                           | `DEVSTA~1\devstation-package-vtpZKo\DevStation installé 日本語`                                                                                       |
| Lexical `node_modules`                    | `DEVSTA~1\devstation-package-vtpZKo\DevStation installé 日本語\node_modules`                                                                          |
| Canonical `node_modules`                  | `DevStation Long Profile ed59732036004cccad8286fe719c82cf\devstation-package-vtpZKo\DevStation installé 日本語\node_modules`                          |
| `require.resolve("next")`                 | `DEVSTA~1\devstation-package-vtpZKo\DevStation installé 日本語\node_modules\next\dist\server\next.js`                                                 |
| Canonical resolved entry                  | `DevStation Long Profile ed59732036004cccad8286fe719c82cf\devstation-package-vtpZKo\DevStation installé 日本語\node_modules\next\dist\server\next.js` |
| Relative path between canonical locations | `next\dist\server\next.js`                                                                                                                            |

The old prefix assertion returned false despite the canonical entry residing inside the runtime. This reproduces the failure mechanism with the same kind of ancestor alias as the hosted `C:\Users\RUNNER~1` path. The hosted job printed the failing assertion and fixture path, while the local probe captured both operands. The reproduction identified a lexical alias mismatch rather than Unicode corruption or a missing or external dependency.

The smoke verifier now canonicalizes both operands and uses the platform path API to check for a strict descendant. It also checks that canonical `node_modules` is the expected directory inside the runtime and that the resolved entry is a readable regular file. The six existing dependency probes remain in place. A sibling with the same prefix, a junction or symlink that escapes the package, paths on another drive and unresolved dependencies are rejected. The verifier still relocates to `DevStation installé 日本語`. The fixture helper is copied alongside the smoke script for verification only. The subprocess wrapper already distinguishes spawn errors, timeouts, interruptions and nonzero exits while retaining child stderr, so its behavior remains unchanged.

Six focused tests passed twice with bundled Node 22.23.5. Both runs exercised a genuine short alias on the temporary drive and an actual external file on the checkout drive. The full local Windows regression passed 316 tests with zero failures, skips or cancellations. Persistence passed 23, daemon/native 257, PostgreSQL integration 15, and packaging 21. Both TypeScript checks, ESLint, formatting, Prisma validation, and all five test database migrations passed. Both production builds and all four native helper builds passed. Packaging verified the official Node archive and executable and all 29,987 inventoried files.

The complete relocated verification ran with `TEMP` and `TMP` set through a separate test-owned `DEVSTA~2` alias and retained the Unicode installation path. It passed all six dependency checks, packaged deployment and status for all five migrations against PostgreSQL 18.3, startup and readiness, static assets, managed service lifecycle, encrypted environment injection, and port termination. The TCP verifier reclaimed both stalled clients in each cycle, in 30,320 ms and 30,295 ms. Headless Edge passed terminal deletion at both viewport sizes in Light, Dark, and System. The verification removed its relocated runtime and browser profiles and left the generated package in the ignored output directory.

A second complete short-alias smoke with fresh databases passed, including both TCP cycles (30,357 ms and 30,334 ms) and headless Edge. Post-verification inspection identified `node-compile-cache` as the only remaining entry in the test-owned temporary parent. The outer harness removed that parent. Before PostgreSQL teardown, both disposable databases still answered queries and each contained five applied migrations and zero project or service fixture rows. The harness removed the cluster and temporary credential file.

Final source review added an explicit directory check for canonical `node_modules` and extended the existing tests to reject a plain file or a junction at the dependency root. All 21 packaging tests passed again on bundled Node and ESLint passed. The unchanged 29,987-file package excludes the verification helper and fixture directory. A third complete short-alias smoke exercised the final helper and passed, including both TCP cycles (30,348 ms and 30,315 ms) and headless Edge. Both disposable databases had five applied migrations and zero fixture rows before teardown. The relocation directory, scratch cache, cluster, and temporary credential file were removed.

The correction changes `scripts/verify-packaged-app.mjs`, `scripts/verify-windows-package.mjs`, adds `scripts/verify-package-paths.mjs` and `tests/packaging/runtime-paths.test.mjs`, and updates this implementation record. Production runtime code, package construction, the manifest format, CI gates and the native terminal tests are unchanged. A fresh hosted run of the correction must pass the entire relocated verification step. Clean Windows VM verification remains pending.

## Hosted browser terminal PID verification

The [Windows job for `fba5cc3`](https://github.com/razi-vayalkara/dev-station/actions/runs/47242630297/job/144737023249) passed package integrity, packaged migrations and migration status, relocated application and service checks, and both TCP backpressure cycles (31,401 ms and 31,456 ms). Headless Edge reached the terminal deletion fixture and timed out at `verify-logs-browser.mjs:1724` waiting for `native PowerShell PID from fixture`. The subprocess exited with code 1, and the isolated PostgreSQL cleanup passed. The log contains no focused terminal output or input trace for the failed command.

The job passed all 316 automated tests before browser verification (23 persistence, 257 daemon/native, 15 PostgreSQL integration and 21 packaging), with zero failures or skips in those suites. The browser correction starts from `fba5cc381aa932d1f63524666a7e4462d4d6d9cc`, the empty CI-retrigger commit directly after containment correction `89181d698368051e23e43b41b934d8528f5065be`.

The preceding `DELETE_ROOT_` check could match the echoed command before PowerShell ran it. The next condition depended on finding a contiguous marker and numeric PID in the terminal renderer's `innerText`. These checks cannot distinguish echoed input, an unexecuted command, or output that was unavailable in the expected rendered form. The hosted evidence does not tie the timeout to the Unicode installation path or identify an exact shell-input or rendering failure.

The browser fixture now waits for attachment and textarea focus, observes the command echo before sending Enter, then obtains the real PowerShell PID from a nonce-scoped file written by the shell in its test-owned project directory. It independently requires a unique result marker in the terminal, with the marker split in the command so the echo cannot match it. The same marker is required after reattachment and terminal switching. The PID must be live before deletion and absent after verified native cleanup. Failures distinguish attachment, echo, PID creation and result rendering without printing terminal contents. The change affects only the browser verifier and this report.

Final review added an absence check for the PID file before sending any input, and the PowerShell command uses `Out-File -NoClobber` with an ASCII filename and output. The reader waits for a complete newline-terminated decimal PID. The independently rendered nonce and PID tie the file to the active shell invocation. The verifier uses the PID only for signal-zero liveness and exit checks. Termination still goes through browser deletion and native Job Object cleanup.

Local verification reused the unchanged production package and ran through a genuine short `TEMP` and `TMP` alias with the Unicode install directory. All 29,987 inventoried files, both databases' five migrations, the application smoke, TCP recovery (30,306 ms and 30,246 ms), and headless Edge terminal deletion passed. The PostgreSQL post-shutdown check found no project or service fixture rows. The harness removed the disposable database cluster, credential file, relocated runtime, browser profile, PID fixture and scratch cache. The amended verifier still requires a fresh hosted run.

The final verifier passed two focused headless Edge terminal deletion runs from a separate copy of the bundled runtime using a real Windows short-path alias and the same Unicode installation name. A separate temporary copy injected a pre-existing PID file and failed at the freshness check before input submission. The harness verified that the browser fixture directories were removed after all three runs and that the migrated test database contained no project or service rows before teardown. Node syntax validation, formatting and ESLint passed. The existing 316-test regression inventory was verified from the hosted run above. The local reruns covered the affected browser and relocation steps.

The final complete short-alias smoke also passed with bundled Node 22.23.5, including all 29,987 manifest entries, packaged migrations, managed services, TCP recovery (30,258 ms and 30,287 ms), and headless Edge terminal deletion at both viewport sizes and all three themes. Both disposable databases had five applied migrations and no fixture rows before teardown. The harness removed the relocation and browser fixtures, PID files, PostgreSQL clusters, temporary credentials and scratch cache.

### Hosted follow-up on `e2aa7eb`

The Windows job for `e2aa7eb` passed all 316 automated tests with zero failures or skips, package verification (29,987 files), relocated Prisma migration status, managed services, and both TCP recovery cycles (31,443 ms and 31,526 ms). The Edge fixture observed command echo, then timed out waiting for the `native PowerShell PID file`. It reported `RUNNING`, attached and focused, with `pidReported: false`. PostgreSQL cleanup succeeded. The evidence leaves Enter delivery, shell execution, and the file's presence, readability and contents unresolved. [Hosted Windows job](https://github.com/razi-vayalkara/dev-station/actions/runs/47248725591/job/144758598421)

The fixture observes Edge DevTools Protocol WebSocket events before selecting the terminal. It binds the terminal endpoint's server acknowledgment to the expected session ID, instance ID and attachment ID. It then checks that browser text input sends the complete UTF-8 statement, including when xterm splits it across messages. After observing the terminal echo, it sends Enter via a raw keyboard event and requires exactly one carriage return on the same attachment. The observer detects disconnection or replacement and is removed on completion or failure.

PowerShell uses `Out-File -LiteralPath` with an absolute path in single quotes and doubled apostrophes. The fixture checks that the nonce-scoped file is absent before typing and passes `-NoClobber`. It distinguishes missing, unreadable, malformed and valid PID records. It requires a newline-terminated decimal Windows PID and a separately rendered result containing the same nonce and PID. Signal-zero checks confirm the process was live before browser deletion and gone after native cleanup. The diagnostics identify the failing phase, attachment and input observations, and whether the unique output marker appeared. They print no payloads or credentials.

The final local smoke used bundled Node 22.23.5, a genuine Windows 8.3 `TEMP` and `TMP` alias, and the `DevStation installé 日本語` install path. It verified 29,987 package files, all five packaged migrations, managed services, both TCP recovery cycles (30,262 ms and 30,378 ms), and native PowerShell exit after headless Edge deletion. Edge covered both viewport sizes and all three themes.

Two focused Edge repeats also passed with an apostrophe, spaces and Unicode in the PID file's parent path. A disposable verifier that split the statement across two browser text events passed. Omitting Enter failed at the outbound Enter check, and writing a malformed PID failed at the PID check after the command and Enter were observed. Both negative probes cleaned up the browser fixtures. The disposable databases had five migrations and zero project or service fixture rows before teardown. The harness removed the PostgreSQL clusters, temporary environment files, relocated copies, browser profiles and scratch cache.

Node syntax validation, Prettier, ESLint and all 21 packaging regression tests passed locally. The 316-test result above is the previous hosted baseline.

The changed files are `scripts/verify-logs-browser.mjs` and `docs/prs/PR-30-production-build.md`. A fresh hosted run is required to confirm the correction on the Windows runner.
