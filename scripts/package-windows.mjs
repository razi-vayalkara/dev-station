import assert from "node:assert/strict"
import { createWriteStream } from "node:fs"
import {
  access,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import ts from "typescript"
import {
  createManifest,
  embeddedPostgresPayload,
  entryPoints,
  fileList,
  helpers,
  launcherRelease,
  manifestName,
  nodeRelease,
  sqliteBinding,
  readJson,
  runtimePath,
  verifyArchive,
  verifyManifest,
  verifyNodeExecutable,
  windowsExcludedPackages,
  windowsRedistributionFiles,
  windowsSharpWasm,
  writeJson,
} from "./windows-package-runtime.mjs"
import {
  controlledEnvironment,
  powershell,
  run,
  system32,
} from "./windows-package-process.mjs"
import { stageWindowsLauncher } from "./build-windows-launcher.mjs"
import { compareWindowsReleaseVersions, windowsReleaseVersion } from "./windows-release-version.mjs"

const root = await realpath(fileURLToPath(new URL("../", import.meta.url)))
const dist = join(root, "dist")
const outputParent = join(dist, "package")
const { values } = parseArgs({
  options: {
    "node-archive": { type: "string" },
    "fixture-version": { type: "string" },
  },
})
const fixtureVersion = values["fixture-version"]
if (fixtureVersion) assert.equal(windowsReleaseVersion(fixtureVersion).prerelease, false)
const output = join(
  outputParent,
  fixtureVersion ? "windows-x64-fixture-" + fixtureVersion : "windows-x64"
)
const lockPath = join(outputParent, ".building")
assert(
  process.platform === "win32" && process.arch === "x64",
  "Packaging requires Windows x64 Node.js"
)
assert(process.env.npm_execpath, "Run through npm.cmd run package:windows")

const controller = new AbortController()
const interrupt = () => controller.abort(new Error("Packaging interrupted"))
process.once("SIGINT", interrupt)
process.once("SIGTERM", interrupt)
const { signal } = controller

async function exists(path) {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (error.code === "ENOENT") return false
    throw error
  }
}

async function realDirectory(path) {
  await mkdir(path).catch((error) => {
    if (error.code !== "EEXIST") throw error
  })
  assert(
    (await lstat(path)).isDirectory() && (await realpath(path)) === path,
    `Expected a real directory: ${path}`
  )
}

async function copy(sourceRoot, targetRoot, path) {
  signal.throwIfAborted()
  const source = runtimePath(sourceRoot, path)
  const target = runtimePath(targetRoot, path)
  assert(
    (await lstat(source)).isFile() && (await realpath(source)) === source,
    `Expected a real file: ${path}`
  )
  await mkdir(dirname(target), { recursive: true })
  await copyFile(source, target)
}

async function obtainNode(work, stage) {
  const archive = join(work, nodeRelease.archive)
  if (values["node-archive"]) {
    const supplied = resolve(values["node-archive"])
    assert(
      (await stat(supplied)).isFile() &&
        (await stat(supplied)).size < 64 * 1024 * 1024,
      "Invalid Node.js archive file"
    )
    await copyFile(supplied, archive)
  } else {
    const downloadSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(120_000),
    ])
    const response = await fetch(nodeRelease.url, {
      redirect: "error",
      signal: downloadSignal,
    })
    assert(
      response.ok && response.body,
      `Node.js download failed (${response.status})`
    )
    let received = 0
    await pipeline(
      Readable.fromWeb(response.body),
      new Transform({
        transform(chunk, _encoding, callback) {
          received += chunk.length
          callback(
            received > 64 * 1024 * 1024
              ? new Error("Node.js archive exceeded size limit")
              : null,
            chunk
          )
        },
      }),
      createWriteStream(archive, { flags: "wx" }),
      { signal: downloadSignal }
    )
  }
  const verifiedSha256 = await verifyArchive(archive)
  const dir = join(work, "node-distribution")
  await mkdir(dir)
  await run(
    join(system32, "tar.exe"),
    [
      "-xf",
      archive,
      "-C",
      dir,
      `node-v${nodeRelease.version}-win-x64/node.exe`,
      `node-v${nodeRelease.version}-win-x64/LICENSE`,
    ],
    { signal }
  )
  await cp(
    join(dir, `node-v${nodeRelease.version}-win-x64`),
    join(stage, "node"),
    { recursive: true, errorOnExist: true, force: false }
  )
  await verifyNodeExecutable(runtimePath(stage, entryPoints.node))
  const env = {
    ...controlledEnvironment(work),
    DEVSTATION_NODE_EXE: runtimePath(stage, entryPoints.node),
  }
  const authenticodePublisher = await run(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      [
        "$signature = Get-AuthenticodeSignature -LiteralPath $env:DEVSTATION_NODE_EXE",
        "if ($signature.Status -ne 'Valid') { throw \"Node.js Authenticode check failed: $($signature.Status)\" }",
        "$signature.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false)",
      ].join("; "),
    ],
    { env, capture: true, signal }
  )
  assert.equal(
    authenticodePublisher,
    "OpenJS Foundation",
    "Incorrect Node.js Authenticode publisher"
  )
  const identity = await run(
    runtimePath(stage, entryPoints.node),
    [
      "-p",
      "JSON.stringify([process.versions.node,process.platform,process.arch])",
    ],
    { env, cwd: stage, capture: true, signal }
  )
  assert.deepEqual(JSON.parse(identity), [nodeRelease.version, "win32", "x64"])
  return { ...nodeRelease, verifiedSha256, authenticodePublisher }
}

async function installRuntime(stage, npm, metadata, lock, env) {
  const dependencies = {
    ...metadata.dependencies,
    // Next's server trace references semver/package.json from the locked tree.
    semver: lock.packages["node_modules/semver"].version,
  }
  // These two dependencies are consumed by the CSS compiler in app/globals.css.
  delete dependencies.shadcn
  delete dependencies["tw-animate-css"]
  const runtime = {
    name: "devstation-windows-runtime",
    version: metadata.version,
    type: metadata.type,
    private: true,
    license: metadata.license,
    dependencies,
  }
  await writeJson(join(stage, "package.json"), runtime)
  await writeJson(join(stage, "package-lock.json"), lock)
  // Prisma Client has an optional CLI peer. Build tools are installed in the
  // workspace, while this separate package keeps its explicit runtime roots.
  const options = ["--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund", "--no-bin-links"]
  await npm(
    [
      "install",
      "--package-lock-only",
      "--offline",
      "--ignore-scripts",
      ...options,
    ],
    stage,
    env
  )
  const projection = await readJson(join(stage, "package-lock.json"))
  assert.deepEqual(
    projection.packages[""].dependencies,
    dependencies,
    "Projected dependency roots changed"
  )
  for (const [path, pkg] of Object.entries(projection.packages)) {
    if (!path) continue
    assert(
      path.startsWith("node_modules/") && !pkg.link && pkg.integrity,
      `Unpinned dependency: ${path}`
    )
    const original = lock.packages[path]
    assert(
      original &&
        ["version", "integrity", "resolved"].every(
          (key) => original[key] === pkg[key]
        ),
      `Dependency projection changed locked package: ${path}`
    )
  }
  await npm(["ci", "--ignore-scripts", ...options], stage, env)
  // Keep the lock and build tree intact. Only the staged x64 image is pruned.
  for (const path of windowsExcludedPackages) {
    const directory = runtimePath(stage, path)
    if (!(await exists(directory))) continue
    assert((await lstat(directory)).isDirectory(), `Invalid staged directory: ${path}`)
    assert.equal(await realpath(directory), directory, `Redirected staged directory: ${path}`)
    await rm(directory, { recursive: true })
  }
  // The native binding comes from the locked workspace installation.
  // The staged SQLite addon is checked against its pinned digest before promotion.
  await copy(root, stage, sqliteBinding)
  const installed = []
  for (const [path, pkg] of Object.entries(projection.packages)) {
    if (!path || pkg.dev) continue
    const dir = runtimePath(stage, path)
    if (!(await exists(dir))) {
      assert(pkg.optional, `Missing production dependency: ${path}`)
      continue
    }
    const metadata = await readJson(join(dir, "package.json"))
    assert.equal(
      metadata.version,
      pkg.version,
      `Installed version mismatch: ${path}`
    )
    const files = (await readdir(dir, { withFileTypes: true })).filter(
      (entry) =>
        entry.isFile() &&
        /^(licen[cs]e|copying|notice|third[-_ ]party[-_ ](?:notices?|licen[cs]es?))(?:[._ -]|$)/i.test(
          entry.name
        )
    )
    installed.push({
      name: metadata.name,
      version: pkg.version,
      path,
      integrity: pkg.integrity,
      license: metadata.license ?? metadata.licenses ?? null,
      notices: files.map((entry) => `${path}/${entry.name}`).sort(),
    })
  }
  return installed
}

async function stageSource(stage) {
  const pending = [
    entryPoints.web.path,
    "next.config.ts",
    "scripts/windows-sqlite-maintenance.mjs",
  ]
  const seen = new Set(["package.json"])
  while (pending.length) {
    const path = pending.pop()
    if (seen.has(path)) continue
    seen.add(path)
    await copy(root, stage, path)
    if (path.endsWith(".json")) continue
    const source = await readFile(runtimePath(root, path), "utf8")
    const parsed = ts.transpileModule(source, {
      fileName: path,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ESNext,
      },
    })
    for (const { fileName } of ts.preProcessFile(parsed.outputText, true, true)
      .importedFiles) {
      if (!fileName.startsWith(".")) continue
      const target = resolve(root, dirname(path), fileName)
      const local = (await exists(target)) ? target : `${target}.ts`
      pending.push(relative(root, local).split(sep).join("/"))
    }
  }
}

async function stageNext(stage) {
  const build = join(root, ".next")
  const entries = await readdir(build, { withFileTypes: true })
  const runtimeFile = (path) => !/\.(?:map|nft\.json)$/.test(path)
  for (const entry of entries) {
    if (
      entry.isFile() &&
      (entry.name === "BUILD_ID" ||
        entry.name === "package.json" ||
        entry.name.endsWith("-manifest.json"))
    ) {
      await copy(root, stage, `.next/${entry.name}`)
    }
  }
  for (const prefix of [".next/server", ".next/static"]) {
    for (const path of await fileList(root, prefix)) {
      if (runtimeFile(path)) await copy(root, stage, path)
    }
  }
  // Next output tracing describes the real production imports for framework and route files.
  const traces = [
    ".next/next-server.js.nft.json",
    ".next/next-minimal-server.js.nft.json",
    ...(await fileList(root, ".next/server")).filter((path) =>
      path.endsWith(".nft.json")
    ),
  ]
  for (const trace of traces) {
    const { files } = await readJson(runtimePath(root, trace))
    for (const path of files) {
      const traced = relative(root, resolve(root, dirname(trace), path))
        .split(sep)
        .join("/")
      // Next traces Sharp's generic cross-platform fallback. For this x64
      // projection, verify that the installed native module can process images.
      if (traced.startsWith(`${windowsSharpWasm}/`)) continue
      if (runtimeFile(traced))
        await access(runtimePath(stage, traced)).catch(() => {
          throw new Error(
            `Next.js runtime trace is missing ${traced} (${trace})`
          )
        })
    }
  }
  // Next records build-host locations in this deployment-tooling manifest. The runtime uses its own cwd.
  const required = await readJson(join(build, "required-server-files.json"))
  required.appDir = "."
  required.config.repoRoot = "."
  if (required.config.turbopack?.root) required.config.turbopack.root = "."
  if (required.config.outputFileTracingRoot)
    required.config.outputFileTracingRoot = "."
  required.files = required.files.map((path) => path.replaceAll("\\", "/"))
  for (const path of required.files) {
    if (path !== ".next/required-server-files.json")
      await access(runtimePath(stage, path))
  }
  await writeJson(join(stage, ".next", "required-server-files.json"), required)
}

async function promote(stage, work) {
  const previous = join(work, "previous")
  if (await exists(output)) {
    assert(
      (await lstat(output)).isDirectory() &&
        (await realpath(output)) === output,
      "Invalid existing package output"
    )
    await verifyManifest(output, { allowLegacy: true })
    await verifyNodeExecutable(runtimePath(output, entryPoints.node))
    await rename(output, previous)
  }
  try {
    signal.throwIfAborted()
    await rename(stage, output)
  } catch (error) {
    if (await exists(previous)) {
      try {
        await rename(previous, output)
      } catch (restoreError) {
        throw new AggregateError(
          [error, restoreError],
          `Previous runtime is retained at ${previous}`
        )
      }
    }
    throw error
  }
}

await realDirectory(dist)
await realDirectory(outputParent)
const lockHandle = await open(lockPath, "wx")
let work
let retainWork = false
try {
  work = await mkdtemp(join(outputParent, ".stage-"))
  const stage = join(work, "runtime")
  await mkdir(stage)
  const sourceCommit = await run("git", ["rev-parse", "HEAD"], {
    cwd: root,
    capture: true,
    signal,
  })
  let dirty = false
  const checkSourceStatus = async (phase) => {
    const status = await run(
      "git",
      ["status", "--porcelain=v1", "--untracked-files=all", "--no-renames"],
      { cwd: root, capture: true, signal }
    )
    if (!status) return
    dirty = true
    const entries = status.split(/\r?\n/)
    console.warn(
      `Source status ${phase}: ${entries.length} changed paths. ` +
        JSON.stringify(
          entries
            .slice(0, 20)
            .map((entry) =>
              /(?:\.env\b|\.npmrc\b|credential|secret|token|\.(?:pem|pfx|key)\b)/i.test(
                entry
              )
                ? "[redacted path]"
                : entry.slice(0, 200)
            )
        )
    )
  }
  await checkSourceStatus("before packaging")
  const metadata = await readJson(join(root, "package.json"))
  const lock = await readJson(join(root, "package-lock.json"))
  assert.equal(
    lock.version,
    metadata.version,
    "Source package and lockfile version mismatch"
  )
  assert.equal(lock.packages[""].version, metadata.version)
  windowsReleaseVersion(metadata.version)
  if (fixtureVersion) {
    assert(
      compareWindowsReleaseVersions(fixtureVersion, metadata.version) > 0,
      "Fixture version must be newer than the production version"
    )
    metadata.version = fixtureVersion
    lock.version = fixtureVersion
    lock.packages[""].version = fixtureVersion
  }
  assert.equal(
    metadata.devDependencies.prisma,
    metadata.dependencies["@prisma/client"]
  )
  const node = await obtainNode(work, stage)
  const env = {
    ...controlledEnvironment(work),
    PATH: `${dirname(process.execPath)};${system32}`,
    npm_config_cache:
      process.env.npm_config_cache ??
      join(process.env.LOCALAPPDATA, "npm-cache"),
    npm_config_userconfig: join(work, "empty-user.npmrc"),
    npm_config_globalconfig: join(work, "empty-global.npmrc"),
    DOTENV_CONFIG_PATH: join(work, "no-build-env"),
    __NEXT_PROCESSED_ENV: "true",
  }
  const npm = (args, cwd = root, environment = env, capture = false) =>
    run(process.execPath, [process.env.npm_execpath, ...args], {
      cwd,
      env: environment,
      signal,
      capture,
      timeout: 15 * 60_000,
    })
  const dependencies = await installRuntime(stage, npm, metadata, lock, env)
  await checkSourceStatus("after runtime dependency installation")
  const excludedEmbeddedPostgres = []
  for (const pkg of dependencies.filter(({ name }) =>
    [
      "@prisma/dev",
      "@electric-sql/pglite",
      "@electric-sql/pglite-tools",
    ].includes(name)
  )) {
    for (const path of await fileList(stage, pkg.path)) {
      if (!embeddedPostgresPayload.test(path)) continue
      await rm(runtimePath(stage, path))
      excludedEmbeddedPostgres.push(path)
    }
  }
  const daemon = join(work, "daemon-build")
  await npm(["run", "daemon:build", "--", "--outDir", daemon])
  await checkSourceStatus("after the daemon build")
  await npm(["run", "build"])
  await checkSourceStatus("after the web build")
  await stageSource(stage)
  for (const path of await fileList(daemon)) {
    await copy(daemon, join(stage, "dist"), path)
  }
  if (fixtureVersion) {
    const daemonPackage = join(stage, "dist", "package.json")
    await writeJson(daemonPackage, {
      ...(await readJson(daemonPackage)),
      version: fixtureVersion,
    })
  }
  for (const path of helpers) await copy(root, stage, path)
  for (const path of await fileList(root, "public")) {
    assert(
      !/(?:^|\/)\.env(?:\.|$)|\.(?:pem|pfx|key)$/i.test(path),
      `Refusing to package a credential file: ${path}`
    )
    await copy(root, stage, path)
  }
  for (const path of await fileList(root, "prisma")) {
    if (
      path.startsWith("prisma/sqlite/migrations/")
    ) {
      await copy(root, stage, path)
    }
  }
  await stageNext(stage)
  await copy(root, stage, "LICENSE")
  for (const path of windowsRedistributionFiles.slice(1)) {
    await copy(join(root, "windows", "redistribution"), stage, path)
  }
  await run(runtimePath(stage, entryPoints.node), ["-e", `
    const assert = require("node:assert/strict")
    const path = require("node:path")
    const sharp = require("sharp")
    const native = path.join(process.cwd(), "node_modules", "@img", "sharp-win32-x64", "lib")
    const cache = Object.keys(require.cache)
    assert(cache.some((file) => path.dirname(file) === native && file.endsWith(".node")))
    async function verifyImage() {
      const input = { create: { width: 4, height: 4, channels: 3, background: "red" } }
      const { data, info } = await sharp(input).resize(2).webp().toBuffer({ resolveWithObject: true })
      assert.deepEqual([info.width, info.height, info.format], [2, 2, "webp"])
      assert.equal(data.toString("ascii", 8, 12), "WEBP")
    }
    verifyImage().catch((error) => { console.error(error); process.exitCode = 1 })
  `], { cwd: stage, env, signal })
  await copyFile(
    fileURLToPath(new URL("./windows-runtime.env.example", import.meta.url)),
    join(stage, "runtime.env.example")
  )
  const migrations = (await fileList(stage, "prisma/sqlite/migrations")).filter(
    (path) => path.endsWith("/migration.sql")
  )
  await stageWindowsLauncher(root, stage, metadata.version, { env, signal })
  await checkSourceStatus(
    "after staging the runtime and building the launcher and setup helper"
  )
  const build = {
    version: metadata.version,
    sourceCommit,
    dirty,
    builtAt: new Date().toISOString(),
    platform: "win32",
    architecture: "x64",
    nodeVersion: nodeRelease.version,
    prismaVersion: metadata.devDependencies.prisma,
    helpers,
    migrations,
    toolchain: {
      node: process.versions.node,
      npm: await npm(["--version"], root, env, true),
      next: metadata.dependencies.next,
      typescript: ts.version,
      dotnetSdk: launcherRelease.sdkVersion,
      dotnetRuntime: launcherRelease.runtimeVersion,
      csc: await run(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "(Get-Item -LiteralPath (Join-Path $env:SystemRoot 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')).VersionInfo.FileVersion",
        ],
        { env, capture: true, signal }
      ),
    },
  }
  assert.equal(
    await run("git", ["rev-parse", "HEAD"], {
      cwd: root,
      capture: true,
      signal,
    }),
    sourceCommit,
    "Source commit moved during build"
  )
  await writeJson(join(stage, "build-info.json"), build)
  await writeJson(join(stage, "third-party.json"), {
    node: { license: nodeRelease.license },
    dotnet: {
      license: launcherRelease.license,
      notices: launcherRelease.notices,
    },
    direct: {
      application: Object.keys(metadata.dependencies).filter(
        (name) => !["shadcn", "tw-animate-css"].includes(name)
      ),
      nextTrace: ["semver"],
      legacyMaintenance: ["pg"],
    },
    dependencies,
    excludedEmbeddedPostgres,
    redistribution: {
      notices: windowsRedistributionFiles,
      excludedPackages: windowsExcludedPackages,
    },
  })
  const manifest = await createManifest(stage, build, node, dependencies)
  await writeJson(join(stage, manifestName), manifest)
  await verifyManifest(stage)
  try {
    await promote(stage, work)
  } catch (error) {
    retainWork = error instanceof AggregateError
    throw error
  }
  console.log(
    `Verified ${manifest.files.length} runtime files. Windows x64 package: ${output}`
  )
} finally {
  try {
    if (work && !retainWork)
      await rm(work, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      })
  } finally {
    await lockHandle.close()
    await rm(lockPath)
    process.removeListener("SIGINT", interrupt)
    process.removeListener("SIGTERM", interrupt)
  }
}
