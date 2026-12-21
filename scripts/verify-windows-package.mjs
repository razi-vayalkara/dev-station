import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import {
  controlledEnvironment,
  run,
  system32,
} from "./windows-package-process.mjs"
import {
  entryPoints,
  nodeRelease,
  runtimePath,
  verifyManifest,
  verifyNodeExecutable,
} from "./windows-package-runtime.mjs"
import { verifyLauncherVersion } from "./build-windows-launcher.mjs"

// Keep room for cleanup and reporting inside the existing 12-minute CI step.
const diagnosticStepDeadline = Date.now() + 12 * 60_000 - 45_000
const { values } = parseArgs({
  options: {
    "integrity-only": { type: "boolean" },
    "native-picker": { type: "boolean" },
    "terminal-execution-probes": { type: "boolean" },
    "discovered-run-only": { type: "boolean" },
  },
})
assert(
  !(values["integrity-only"] && values["native-picker"]),
  "The native picker check requires the smoke environment"
)
assert(
  !(values["integrity-only"] && values["terminal-execution-probes"]),
  "Terminal execution probes require the smoke environment"
)
assert.equal(process.platform, "win32", "Runtime verification requires Windows")
assert(!(values["integrity-only"] && values["discovered-run-only"]))
const source = fileURLToPath(
  new URL("../dist/package/windows-x64", import.meta.url)
)
const manifest = await verifyManifest(source)
await verifyNodeExecutable(runtimePath(source, entryPoints.node))
await verifyLauncherVersion(
  runtimePath(source, entryPoints.launcher),
  manifest.build.version,
  {}
)
const sizes = {}
for (const file of manifest.files) {
  const group =
    file.path === entryPoints.launcher || file.path.startsWith("dotnet/")
      ? "launcher and .NET notices"
      : file.path.startsWith("dist/daemon/windows/")
        ? "native helpers"
        : file.path.startsWith("dist/")
          ? "compiled daemon and shared modules"
          : file.path.startsWith("node_modules/")
            ? "runtime dependencies"
            : file.path.startsWith(".next/")
              ? "Next.js output"
              : file.path.startsWith("node/")
                ? "bundled Node.js"
                : "other runtime files"
  sizes[group] = (sizes[group] ?? 0) + file.size
}
console.log(
  `Verified ${manifest.files.length} runtime files (${Object.values(sizes).reduce((total, size) => total + size, 0)} bytes excluding the manifest).`
)
console.table(sizes)

if (!values["integrity-only"]) {
  const work = await mkdtemp(
    join(await realpath(tmpdir()), "devstation-package-")
  )
  const controller = new AbortController()
  const interrupt = () =>
    controller.abort(new Error("Package verification interrupted"))
  process.once("SIGINT", interrupt)
  process.once("SIGTERM", interrupt)
  try {
    const installed = join(work, "DevStation installé 日本語")
    await run(
      join(system32, "robocopy.exe"),
      [
        source,
        installed,
        "/E",
        "/MT:8",
        "/XJ",
        "/R:0",
        "/W:0",
        "/NFL",
        "/NDL",
        "/NJH",
        "/NJS",
        "/NP",
      ],
      {
        allowedExitCodes: [0, 1],
        timeout: 180_000,
        signal: controller.signal,
      }
    )
    await verifyManifest(installed)
    const profile = join(work, "profile")
    await mkdir(profile)
    const env = {
      ...controlledEnvironment(profile),
      DEVSTATION_SQLITE_FILE: join(profile, "application.sqlite"),
      DEVSTATION_ENV_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      ...(process.env.DEVSTATION_BROWSER
        ? { DEVSTATION_BROWSER: process.env.DEVSTATION_BROWSER }
        : {}),
      ...(process.env.DEVSTATION_BROWSER_NO_SANDBOX === "1"
        ? { DEVSTATION_BROWSER_NO_SANDBOX: "1" }
        : {}),
      ...(process.env.GITHUB_ACTIONS === "true"
        ? { GITHUB_ACTIONS: "true" }
        : {}),
    }
    if (env.GITHUB_ACTIONS)
      console.log(`::add-mask::${env.DEVSTATION_ENV_ENCRYPTION_KEY}`)
    const bundled = runtimePath(installed, entryPoints.node)
    await verifyNodeExecutable(bundled)
    const execute = (args, timeout = 60_000, capture = false) =>
      run(bundled, args, {
        cwd: installed,
        env,
        timeout,
        capture,
        signal: controller.signal,
      })
    assert.equal(
      await execute(
        [
          "-p",
          "[process.versions.node,process.platform,process.arch].join('/')",
        ],
        15_000,
        true
      ),
      `${nodeRelease.version}/win32/x64`
    )
    assert.equal(
      await execute(
        [
          "--input-type=module",
          "-e",
          "import Database from 'better-sqlite3'; const db = new Database(':memory:'); " +
            "console.log(db.prepare('SELECT sqlite_version()').pluck().get()); db.close();",
        ],
        15_000,
        true
      ),
      "3.53.1"
    )
    const fixtures = join(installed, ".verification")
    await mkdir(fixtures)
    for (const name of [
      "verify-packaged-app.mjs",
      "verify-package-paths.mjs",
      "verify-logs-browser.mjs",
      "verify-logs-tcp.mjs",
      "verify-http-reception.mjs",
      "verify-terminal-input-trace.mjs",
      "verify-terminal-execution.mjs",
    ]) {
      await copyFile(
        fileURLToPath(new URL(`./${name}`, import.meta.url)),
        join(fixtures, name)
      )
    }
    const browser = join(fixtures, "verify-logs-browser.mjs")
    // Edge needs Windows known-folder discovery even with a separate user-data-dir.
    // The optional desktop picker also needs the logged-in user's Shell folders.
    env.DEVSTATION_VERIFY_DESKTOP_ACCOUNT = JSON.stringify({
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
    })
    const verifyDiscoveredRun = async () => {
      const npmDirectory = dirname(process.execPath)
      await access(join(npmDirectory, "npm.cmd"))
      env.DEVSTATION_VERIFY_NPM_DIRECTORY = npmDirectory
      try {
        await execute([browser, "--packaged", "--discovered-run"], 150_000)
      } finally {
        delete env.DEVSTATION_VERIFY_NPM_DIRECTORY
      }
    }
    if (values["discovered-run-only"]) {
      await verifyDiscoveredRun()
    } else {
      await execute([join(fixtures, "verify-packaged-app.mjs")], 120_000)
      await execute([browser, "--packaged", "--tcp"], 240_000)
      const collectExecutionProbes = async () => {
        const started = Date.now()
        const deadline = Math.min(started + 210_000, diagnosticStepDeadline)
        if (deadline - started < 60_000)
          throw new Error(
            "Insufficient remaining verification time for terminal execution probes."
          )
        await execute(
          [
            browser,
            "--packaged",
            "--terminal-execution-probes",
            `--probe-deadline=${deadline}`,
          ],
          deadline - started
        )
      }
      try {
        await execute([browser, "--packaged", "--terminal-delete"], 240_000)
      } catch (error) {
        if (!controller.signal.aborted) {
          await collectExecutionProbes().catch((probeError) => {
            console.error(
              probeError.message ===
                "Insufficient remaining verification time for terminal execution probes."
                ? probeError.message
                : "Terminal execution probes did not complete."
            )
          })
        }
        throw error
      }
      if (values["terminal-execution-probes"]) await collectExecutionProbes()
      await verifyDiscoveredRun()
      console.log(
        "Packaged migration, relocated production smoke, TCP and headless Edge verification passed."
      )
      if (values["native-picker"]) {
        await execute([browser, "--packaged", "--native-picker"], 240_000)
      }
    }
  } finally {
    await rm(work, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 200,
    })
    process.removeListener("SIGINT", interrupt)
    process.removeListener("SIGTERM", interrupt)
  }
}
