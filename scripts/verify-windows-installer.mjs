import assert from "node:assert/strict"
import {
  appendFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
} from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import {
  artifactDirectory,
  artifactName,
  discoverBridgeCompiler,
  installerPayloadFiles,
  verifiedInstallerInput,
  verifyBridgeCompiler,
  verifyProductionInstallerManifest,
  withInstallerWorkspace,
} from "./package-windows-installer.mjs"
import {
  checkInstallerToken,
  installerOpenSsl,
  measureInstallerJob,
  withPostgresTools,
} from "./windows-installer-fixtures.mjs"
import { run, system32 } from "./windows-package-process.mjs"
import {
  manifestName,
  readJson,
  sha256,
  verifyX64Executable,
} from "./windows-package-runtime.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const {
  positionals: [mode],
  values,
} = parseArgs({
  allowPositionals: true,
  options: {
    runtime: { type: "string" },
    "upgrade-runtime": { type: "string" },
    archive: { type: "string" },
    "manifest-sha256": { type: "string" },
    "archive-sha256": { type: "string" },
    major: { type: "string" },
    "upgrade-manifest-sha256": { type: "string" },
    profile: { type: "string" },
    bin: { type: "string" },
    openssl: { type: "string" },
    "download-compiler": { type: "boolean" },
  },
})
const runtime = resolve(
  values.runtime ?? join(root, "dist/package/windows-x64")
)
const head = await run("git", ["rev-parse", "HEAD"], {
  cwd: root,
  capture: true,
})
if (process.env.GITHUB_ACTIONS === "true")
  assert.equal(
    head,
    process.env.GITHUB_SHA,
    "Checkout SHA differs from this workflow run"
  )
assert.match(head, /^[0-9a-f]{40}$/)
const verifiedRuntime = async (path, digest) => {
  if (process.env.GITHUB_ACTIONS === "true")
    assert(digest, "Missing independently supplied runtime manifest digest")
  const manifest = await verifiedInstallerInput(
    path,
    digest ?? (await sha256(join(path, manifestName))),
    head
  )
  if (process.env.GITHUB_ACTIONS === "true")
    assert.equal(manifest.build.dirty, false)
  installerPayloadFiles(manifest.files)
  return manifest
}

async function auditInstaller(manifest) {
  await verifyProductionInstallerManifest(manifest)
  const exe = `${artifactName}.exe`
  const build = `${artifactName}.build.json`
  const path = join(artifactDirectory, exe)
  const metaPath = join(artifactDirectory, build)
  const metadata = await readJson(metaPath)
  const pin = await readJson(
    join(root, "windows/installer/inno-toolchain.json")
  )
  const physical = await readFile(
    join(artifactDirectory, "SHA256SUMS.txt"),
    "utf8"
  )
  const executableSha = await sha256(path)
  assert.equal(
    physical.replaceAll("\r\n", "\n"),
    `${executableSha}  ${exe}\n${await sha256(metaPath)}  ${build}\n`
  )
  await verifyX64Executable(path, { unsigned: true })
  assert.equal(metadata.schemaVersion, 1)
  assert.equal(metadata.sourceCommit, head)
  assert.equal(metadata.version, manifest.build.version)
  assert.equal(metadata.runtimeBuildDirty, manifest.build.dirty)
  assert.equal(
    metadata.inputManifestSha256,
    await sha256(join(runtime, manifestName))
  )
  assert.deepEqual(metadata.migrations, manifest.build.migrations)
  verifyBridgeCompiler(metadata.setupBridge.compiler)
  assert.equal(
    metadata.setupHelperSha256,
    manifest.files.find(({ path }) => path === "installer/DevStation.Setup.exe")
      ?.sha256
  )
  assert(
    metadata.developmentOnly &&
      metadata.installsRuntime &&
      metadata.independentlyPinnedInputDigest
  )
  assert.equal(metadata.architecture, "x64")
  assert.equal(metadata.minimumWindowsBuild, 26100)
  for (const digest of [
    metadata.embeddedArchiveSha256,
    metadata.embeddedManifestSha256,
  ])
    assert.match(digest, /^[0-9a-f]{64}$/)
  assert.deepEqual(metadata.installer, {
    name: exe,
    bytes: (await stat(path)).size,
    sha256: executableSha,
  })
  for (const [key, value] of Object.entries({
    version: pin.version,
    architecture: pin.architecture,
    url: pin.url,
    bootstrapBytes: pin.bytes,
    bootstrapSha256: pin.sha256,
    compilerSha256: pin.compilerSha256,
    publisher: pin.publisher,
    authenticodeStatus: "Valid",
  }))
    assert.equal(metadata.compiler[key], value)
  for (const name of [
    "node/LICENSE",
    "dotnet/LICENSE.TXT",
    "dotnet/THIRD-PARTY-NOTICES.TXT",
    "third-party.json",
  ])
    assert(manifest.files.some(({ path, size }) => path === name && size > 0))
  await withInstallerWorkspace(async (workspace) => {
    const log = join(workspace, "embedded-audit.log")
    await run(path, ["/SP-", "/FOUNDATIONVERIFY=1", `/LOG=${log}`], {
      allowedExitCodes: [1],
      timeout: 120_000,
    })
    assert(
      (await readFile(log, "utf8")).includes(
        `embedded runtime archive verified: ${metadata.embeddedArchiveSha256}`
      )
    )
  })
  console.log(
    JSON.stringify({
      verifiedInstallerSha256: executableSha,
      buildMilliseconds: metadata.buildMilliseconds,
      compilationMilliseconds: metadata.compilationMilliseconds,
      bytes: metadata.installer.bytes,
    })
  )
}

async function transfer() {
  assert(values.archive, "Provide the transport archive path")
  const archive = resolve(values.archive)
  const began = performance.now()
  if (mode === "export-runtime") {
    const manifest = await verifiedRuntime(runtime, values["manifest-sha256"])
    await mkdir(dirname(archive), { recursive: true })
    await run(join(system32, "tar.exe"), ["-cf", archive, "-C", runtime, "."], {
      timeout: 180_000,
    })
    const output = {
      "archive-sha256": await sha256(archive),
      "manifest-sha256": await sha256(join(runtime, manifestName)),
    }
    assert.equal(manifest.build.sourceCommit, head)
    if (process.env.GITHUB_OUTPUT)
      await appendFile(
        process.env.GITHUB_OUTPUT,
        Object.entries(output)
          .map(([key, value]) => `${key}=${value}\n`)
          .join("")
      )
    console.log(JSON.stringify(output))
  } else {
    assert.match(values["archive-sha256"] ?? "", /^[a-f0-9]{64}$/)
    assert.match(values["manifest-sha256"] ?? "", /^[a-f0-9]{64}$/)
    assert.equal(await realpath(archive), archive)
    assert((await lstat(archive)).isFile())
    assert.equal(
      await sha256(archive),
      values["archive-sha256"],
      "Transport archive digest mismatch"
    )
    await mkdir(runtime, { recursive: true })
    assert.equal(await realpath(runtime), runtime)
    assert.deepEqual(
      await readdir(runtime),
      [],
      "Transport destination must be empty"
    )
    await run(join(system32, "tar.exe"), ["-xf", archive, "-C", runtime], {
      timeout: 180_000,
    })
    await verifiedRuntime(runtime, values["manifest-sha256"])
  }
  console.log(
    JSON.stringify({
      transfer: mode,
      bytes: (await stat(archive)).size,
      milliseconds: Math.round(performance.now() - began),
    })
  )
}

const profiles = {
  database: [
    ["--backup-regression", "--secure-config"],
    ["--schema-upgrade-regression"],
    ["--interrupt-migration-regression"],
  ],
  fresh: [["--installer-fresh-only"]],
  publication: [["--installer-interruption-only"]],
  compatible: [["--installer-maintenance", "--compatible-only"]],
  schema: [
    ["--installer-maintenance", "--compiled-schema-upgrade", "--schema-only"],
  ],
  retention: [["--installer-maintenance", "--retention-only"]],
  rollback: [["--installer-maintenance", "--rollback-only"]],
  consent: [["--installer-maintenance", "--consent-only"]],
}

if (mode === "export-runtime" || mode === "import-runtime") await transfer()
else
  await measureInstallerJob(async () => {
    if (mode === "audit" || mode === "foundation") {
      await checkInstallerToken()
      if (mode === "audit")
        await auditInstaller(
          await verifiedRuntime(runtime, values["manifest-sha256"])
        )
      else
        await run(
          process.execPath,
          [
            join(root, "scripts/verify-windows-installer-foundation.mjs"),
            "--fixture-only",
            ...(values["download-compiler"] ? [] : ["--offline"]),
          ],
          { cwd: root }
        )
      return
    }
    assert.equal(mode, "run")
    assert(
      Object.hasOwn(profiles, values.profile),
      "Unknown installer verification profile"
    )
    const withUpgrade = ["compatible", "rollback", "schema"].includes(
      values.profile
    )
    assert(
      Boolean(values["upgrade-runtime"]) === withUpgrade,
      "Incorrect upgrade runtime selection"
    )
    await checkInstallerToken()
    await verifiedRuntime(runtime, values["manifest-sha256"])
    if (withUpgrade)
      await verifiedRuntime(
        resolve(values["upgrade-runtime"]),
        values["upgrade-manifest-sha256"]
      )
    const { compilerDir } = await discoverBridgeCompiler(root)
    const openssl = await installerOpenSsl(
      values.openssl,
      join(compilerDir, "dumpbin.exe")
    )
    await withPostgresTools(root, values.major, values.bin, async (bin) => {
      for (const args of profiles[values.profile]) {
        const sourceOnly =
          args.includes("--schema-upgrade-regression") ||
          args.includes("--interrupt-migration-regression")
        const target = [
          join(root, "scripts/verify-windows-installer-database.mjs"),
          "--bin",
          bin,
          "--major",
          values.major,
          "--openssl",
          openssl,
        ]
        if (!sourceOnly) target.push("--runtime", runtime)
        if (args.includes("--secure-config"))
          target.push(...args, join(runtime, "installer/DevStation.Setup.exe"))
        else target.push(...args)
        if (withUpgrade)
          target.push("--upgrade-runtime", resolve(values["upgrade-runtime"]))
        if (values["download-compiler"]) target.push("--download-compiler")
        await run(process.execPath, target, { cwd: root, timeout: 45 * 60_000 })
      }
    })
  }, [root, process.env.LOCALAPPDATA])
