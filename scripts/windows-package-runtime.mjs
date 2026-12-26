import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, open, readdir, readFile, writeFile } from "node:fs/promises"
import { isAbsolute, join, win32 } from "node:path"

export const nodeRelease = {
  version: "22.23.5",
  platform: "win32",
  architecture: "x64",
  archive: "node-v22.23.5-win-x64.zip",
  url: "https://nodejs.org/dist/v22.23.5/node-v22.23.5-win-x64.zip",
  expectedSha256:
    "4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3",
  executableSha256:
    "247e9693d316da9857e44990e5e11709f596f18112251b8026ec6eed80bdf38a",
  checksumSource: "https://nodejs.org/en/blog/release/v22.23.5/",
  license: "node/LICENSE",
}

export const launcherRelease = {
  sdkVersion: "10.0.404",
  runtimeVersion: "10.0.15",
  rid: "win-x64",
  sdkArchive:
    "https://builds.dotnet.microsoft.com/dotnet/Sdk/10.0.404/dotnet-sdk-10.0.404-win-x64.zip",
  sdkArchiveSha512:
    "330ddd2665b43cd2e428216a0d8ea1ac7bb19b5434fdc530e62010dc3b52823a620bf95489d628e1ed6f5122401793ee4887cca4a019122361a1231497f632ee",
  runtimePackage:
    "https://api.nuget.org/v3-flatcontainer/microsoft.netcore.app.runtime.win-x64/10.0.15/microsoft.netcore.app.runtime.win-x64.10.0.15.nupkg",
  runtimePackageSha512:
    "MEGAkRGHrAXYA2t/Lo0mDxH+/O5NLqgWTcVh70iOZJTpoOCL/jKfOgDqYoDi3W9WcnviL4DhMl+5lWC8cxttSw==",
  license: "dotnet/LICENSE.TXT",
  notices: "dotnet/THIRD-PARTY-NOTICES.TXT",
}

const legacyEntryPoints = {
  node: "node/node.exe",
  web: {
    path: "scripts/web-server.mjs",
    args: ["--experimental-transform-types", "{entry}", "start"],
  },
  daemon: { path: "dist/daemon/src/index.js", args: ["{entry}"] },
  migrate: {
    path: "node_modules/prisma/build/index.js",
    args: ["{entry}", "migrate"],
    config: "prisma7.config.ts",
  },
}
const previousEntryPoints = { ...legacyEntryPoints, launcher: "DevStation.exe" }
export const entryPoints = {
  node: legacyEntryPoints.node, web: legacyEntryPoints.web, daemon: legacyEntryPoints.daemon,
  launcher: "DevStation.exe",
}

export const helpers = [
  "JobSupervisor",
  "TerminalSupervisor",
  "PortManager",
  "FolderPicker",
].map((name) => `dist/daemon/windows/DevStation.${name}.exe`)
export const manifestName = "runtime-manifest.json"
export const windowsSharpPackages = [
  "node_modules/sharp",
  "node_modules/@img/colour",
  "node_modules/@img/sharp-wasm32",
  "node_modules/@img/sharp-win32-x64",
]
export const windowsExcludedPackages = [
  ...windowsSharpPackages,
  "node_modules/next/dist/compiled/@vercel/og",
]
export const windowsRedistributionFiles = [
  "LICENSE",
  "THIRD-PARTY-NOTICES.txt",
  "THIRD-PARTY-LICENSES.txt",
  "SWC-THIRD-PARTY-LICENSES.txt",
  "NEXT-VENDOR-NOTICES.txt",
  "MPL-SOURCE.json",
  "Inno-Setup-7.1.1.txt",
]
export const embeddedPostgresPayload =
  /^node_modules\/(?:@electric-sql\/pglite(?:-tools)?\/dist\/|@prisma\/dev\/dist\/runtime-assets\/).+\.(?:wasm|data|tar\.gz)$/i
const legacyRequiredFiles = [
  entryPoints.node,
  entryPoints.web.path,
  entryPoints.daemon.path,
  legacyEntryPoints.migrate.path,
  legacyEntryPoints.migrate.config,
  nodeRelease.license,
  ...helpers,
  "package.json",
  "build-info.json",
  "third-party.json",
  "runtime.env.example",
  "prisma/schema.prisma",
  "prisma/migrations/migration_lock.toml",
  ".next/BUILD_ID",
  ".next/required-server-files.json",
  ".next/server/app-paths-manifest.json",
  "next.config.ts",
  "scripts/web-http-listener.mjs",
  "generated/prisma/client.ts",
  "dist/generated/prisma/client.js",
  "dist/package.json",
  "node_modules/next/package.json",
  "node_modules/@next/swc-win32-x64-msvc/package.json",
  "node_modules/@prisma/client/package.json",
  "node_modules/@prisma/adapter-pg/package.json",
  "node_modules/@prisma/engines/schema-engine-windows.exe",
  "node_modules/pg/package.json",
  "node_modules/ws/package.json",
]
export const sqliteBinding =
  "node_modules/better-sqlite3/build/Release/better_sqlite3.node"
export const sqliteBindingSha256 =
  "b936c55e4d59433fce3e84b6e98ccdc8af0e7eb9243d0c12f1570045da972b9f"
export const sqliteRequiredFiles = [
  sqliteBinding,
  "node_modules/better-sqlite3/package.json",
  "node_modules/@prisma/adapter-better-sqlite3/package.json",
  "dist/lib/persistence/application-database.js",
  "dist/lib/persistence/sqlite-runtime.mjs",
  "dist/generated/sqlite/client.js",
  "scripts/windows-sqlite-maintenance.mjs",
  "prisma/sqlite/migrations/20261211120000_foundation/migration.sql", "prisma/sqlite/migrations/20261222120000_workspace_import/migration.sql",
  "prisma/sqlite/migrations/20261222170000_run_profiles/migration.sql",
]
const launcherRequiredFiles = [
  entryPoints.launcher,
  launcherRelease.license,
  launcherRelease.notices,
  "lib/launcher/runtime-control.ts",
  "lib/launcher/web-control-http.ts",
  "dist/lib/launcher/runtime-control.js",
]
const retiredRuntimeFile = /^(?:generated\/prisma\/|dist\/generated\/prisma\/|prisma\/migrations\/|prisma\/schema\.prisma$|prisma7\.|node_modules\/(?:prisma|@prisma\/(?:adapter-pg|engines|dev))\/)/
export const requiredFiles = [
  ...legacyRequiredFiles.filter((file) => !retiredRuntimeFile.test(file)),
  ...launcherRequiredFiles,
  ...sqliteRequiredFiles,
]

export function runtimePath(root, relative) {
  assert.equal(typeof relative, "string", "Runtime path must be a string")
  assert(
    !isAbsolute(relative) && !win32.isAbsolute(relative),
    `Absolute runtime path: ${relative}`
  )
  for (const part of relative.split("/")) {
    assert(
      part && !/[\\:<>"|?*\x00-\x1f]/.test(part) && !/[. ]$/.test(part),
      `Invalid runtime path: ${relative}`
    )
    assert(
      !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part),
      `Reserved runtime path: ${relative}`
    )
  }
  return join(root, ...relative.split("/"))
}

export async function fileList(root, prefix = "") {
  const directory = prefix ? runtimePath(root, prefix) : root
  const names = await readdir(directory, { withFileTypes: true })
  const files = []
  const caseInsensitive = new Set()
  for (const entry of names.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  )) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    runtimePath(root, relative)
    const key = entry.name.toLowerCase()
    assert(!caseInsensitive.has(key), `Case collision at ${relative}`)
    caseInsensitive.add(key)
    if (entry.isDirectory()) files.push(...(await fileList(root, relative)))
    else {
      assert(entry.isFile(), `Unsupported file or link at ${relative}`)
      files.push(relative)
    }
  }
  return files
}

export async function sha256(path) {
  const hash = createHash("sha256")
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest("hex")
}

export async function verifyArchive(path) {
  const actual = await sha256(path)
  assert.equal(
    actual,
    nodeRelease.expectedSha256,
    "Node.js archive SHA-256 mismatch"
  )
  return actual
}

export async function verifyNodeExecutable(path) {
  assert.equal(
    await sha256(path),
    nodeRelease.executableSha256,
    "Node.js executable SHA-256 mismatch"
  )
}

export async function verifyX64Executable(path, { unsigned = false } = {}) {
  const file = await open(path, "r")
  try {
    const dos = Buffer.alloc(64)
    assert.equal(
      (await file.read(dos, 0, dos.length, 0)).bytesRead,
      dos.length,
      `Incomplete DOS header: ${path}`
    )
    assert.equal(
      dos.toString("ascii", 0, 2),
      "MZ",
      `Missing DOS header: ${path}`
    )
    const pe = Buffer.alloc(26)
    assert.equal(
      (await file.read(pe, 0, pe.length, dos.readUInt32LE(60))).bytesRead,
      pe.length,
      `Incomplete PE header: ${path}`
    )
    assert.equal(pe.readUInt32LE(0), 0x4550, `Invalid PE signature: ${path}`)
    assert.equal(pe.readUInt16LE(4), 0x8664, `Expected x64 binary: ${path}`)
    assert.equal(pe.readUInt16LE(24), 0x20b, `Expected PE32+ binary: ${path}`)
    if (unsigned) {
      const certificateDirectory = Buffer.alloc(8)
      const offset = 112 + 4 * 8
      assert(pe.readUInt16LE(20) >= offset + certificateDirectory.length)
      const { bytesRead } = await file.read(
        certificateDirectory,
        0,
        certificateDirectory.length,
        dos.readUInt32LE(60) + 24 + offset
      )
      assert.equal(bytesRead, certificateDirectory.length)
      assert(
        certificateDirectory.every((byte) => byte === 0),
        `Expected unsigned PE certificate directory: ${path}`
      )
    }
  } finally {
    await file.close()
  }
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"))
}

export async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`)
}

async function describeFile(root, relative) {
  const path = runtimePath(root, relative)
  const { size } = await lstat(path)
  return { path: relative, size, sha256: await sha256(path) }
}

export async function createManifest(root, build, node, dependencies) {
  const files = []
  for (const relative of await fileList(root))
    files.push(await describeFile(root, relative))
  return {
    formatVersion: 3,
    sqliteSchema: 2,
    build,
    node,
    launcher: launcherRelease,
    entryPoints,
    inventory: "third-party.json",
    dependencyCount: dependencies.length,
    files,
  }
}

export async function verifyManifest(root, { allowLegacy = false } = {}) {
  const rootStat = await lstat(root)
  assert(
    rootStat.isDirectory() && !rootStat.isSymbolicLink(),
    "Expected a real runtime directory"
  )
  const actual = await fileList(root)
  assert(
    !actual.some(
      (path) =>
        embeddedPostgresPayload.test(path) ||
        /(?:^|\/)(?:postgres|pg_ctl|initdb|psql)\.exe$/i.test(path)
    ),
    "Embedded PostgreSQL payload is outside the runtime contract"
  )
  assert(actual.includes(manifestName), "Missing runtime manifest")
  const manifest = await readJson(join(root, manifestName))
  const legacy = allowLegacy && manifest.formatVersion === 1
  const previous = allowLegacy && manifest.formatVersion === 2
  const sqlite = manifest.formatVersion === 3
  assert(
    legacy || previous || sqlite,
    "Unsupported runtime manifest version"
  )
  assert.deepEqual(
    manifest.entryPoints,
    legacy ? legacyEntryPoints : previous ? previousEntryPoints : entryPoints,
    "Invalid runtime entry points"
  )
  assert.equal(manifest.inventory, "third-party.json")
  const expected = new Map()
  for (const file of manifest.files) {
    runtimePath(root, file.path)
    assert(
      file.path !== manifestName && !expected.has(file.path),
      `Duplicate or self-referential entry: ${file.path}`
    )
    expected.set(file.path, file)
  }
  if (sqlite) {
    assert.equal(manifest.sqliteSchema, 2, "Invalid SQLite schema compatibility")
    const retired = actual.find((path) => retiredRuntimeFile.test(path))
    assert(!retired, "Retired PostgreSQL tooling in SQLite runtime: " + retired)
  }
  const required = sqlite ? requiredFiles : legacy ? legacyRequiredFiles : [...legacyRequiredFiles, ...launcherRequiredFiles]
  for (const file of required)
    assert(expected.has(file), `Missing required file: ${file}`)
  if (!allowLegacy || sqliteRequiredFiles.some((path) => expected.has(path))) {
    for (const file of sqliteRequiredFiles)
      assert(expected.has(file), `Missing required file: ${file}`)
    assert.equal(
      expected.get(sqliteBinding).sha256,
      sqliteBindingSha256,
      "Unqualified native SQLite binding"
    )
    await verifyX64Executable(runtimePath(root, sqliteBinding))
  }
  assert(
    actual.some(
      (path) => path.startsWith(".next/static/") && path.endsWith(".js")
    ),
    "Missing Next.js static assets"
  )
  assert.deepEqual(
    actual.filter((path) => path !== manifestName).sort(),
    [...expected.keys()].sort(),
    "Runtime files differ from manifest"
  )
  for (const path of actual) {
    if (path === manifestName) continue
    assert.deepEqual(
      await describeFile(root, path),
      expected.get(path),
      `Integrity mismatch: ${path}`
    )
  }

  const build = await readJson(join(root, "build-info.json"))
  const application = await readJson(join(root, "package.json"))
  const daemon = await readJson(join(root, "dist", "package.json"))
  const inventory = await readJson(join(root, manifest.inventory))
  assert.deepEqual(build, manifest.build, "Inconsistent build metadata")
  if (!legacy) {
    assert.deepEqual(
      manifest.launcher,
      launcherRelease,
      "Inconsistent launcher provenance"
    )
    assert.equal(build.toolchain?.dotnetSdk, launcherRelease.sdkVersion)
    assert.equal(build.toolchain?.dotnetRuntime, launcherRelease.runtimeVersion)
    assert.deepEqual(inventory.dotnet, {
      license: launcherRelease.license,
      notices: launcherRelease.notices,
    })
    await verifyX64Executable(runtimePath(root, entryPoints.launcher))
  }
  assert.equal(
    application.version,
    build.version,
    "Inconsistent application version"
  )
  assert.equal(daemon.version, build.version, "Inconsistent daemon version")
  assert.equal(application.type, "module")
  assert.equal(daemon.type, "module")
  assert.match(build.sourceCommit, /^[0-9a-f]{40}$/)
  assert.equal(typeof build.dirty, "boolean")
  assert.equal(build.nodeVersion, nodeRelease.version)
  assert.equal(build.platform, nodeRelease.platform)
  assert.equal(build.architecture, nodeRelease.architecture)
  assert.deepEqual(build.helpers, helpers)
  assert.deepEqual(
    build.migrations,
    actual.filter((path) => (sqlite ? /^prisma\/sqlite\/migrations\/[^/]+\/migration\.sql$/ : /^prisma\/migrations\/[^/]+\/migration\.sql$/).test(path))
  )
  assert(build.migrations.length > 0, "Missing migrations")
  for (const path of build.migrations)
    assert(expected.has(path), `Missing migration: ${path}`)
  const { verifiedSha256, authenticodePublisher, ...release } = manifest.node
  assert.deepEqual(
    release,
    nodeRelease,
    "Inconsistent Node.js distribution metadata"
  )
  assert.equal(verifiedSha256, nodeRelease.expectedSha256)
  assert.equal(authenticodePublisher, "OpenJS Foundation")
  assert.equal(inventory.dependencies.length, manifest.dependencyCount)
  if (inventory.redistribution) {
    const hasSourceInventory = expected.has("MPL-SOURCE.json")
    const notices = allowLegacy && !hasSourceInventory
      ? windowsRedistributionFiles.filter((path) => path !== "MPL-SOURCE.json" && path !== "NEXT-VENDOR-NOTICES.txt")
      : windowsRedistributionFiles
    assert.deepEqual(inventory.redistribution, {
      notices,
      excludedPackages: windowsExcludedPackages,
    })
    assert.equal(application.license, "MIT")
    for (const path of notices) {
      assert(expected.get(path)?.size > 0, `Missing redistribution notice: ${path}`)
    }
    const swcNotices = await readFile(join(root, "SWC-THIRD-PARTY-LICENSES.txt"), "utf8")
    const swcDigest = swcNotices.match(/^Binary SHA-256: ([a-f0-9]{64})$/m)?.[1]
    const swcPath = "node_modules/@next/swc-win32-x64-msvc/next-swc.win32-x64-msvc.node"
    const swc = expected.get(swcPath)
    assert(swcDigest && swc?.sha256 === swcDigest, "SWC notices must match the shipped binary")
    if (hasSourceInventory) {
      const mplSource = await readJson(join(root, "MPL-SOURCE.json"))
      assert.equal(mplSource.schemaVersion, 1)
      assert.equal(mplSource.binary, swcPath)
      assert.equal(mplSource.binarySha256, swcDigest, "MPL source inventory must match the shipped binary")
      assert.equal(mplSource.nextRelease, build.toolchain.next)
      assert.equal(mplSource.archiveName, "DevStation-Windows-MPL-Source.zip")
      assert.match(mplSource.archiveSha256, /^[a-f0-9]{64}$/)
      const nextNotices = await readFile(join(root, "NEXT-VENDOR-NOTICES.txt"), "utf8")
      const nextRelease = nextNotices.match(/^Next\.js npm package version: (\S+)$/m)?.[1]
      assert.equal(nextRelease, build.toolchain.next, "Next.js notices must match the shipped version")
    }
    for (const prefix of inventory.redistribution.excludedPackages) {
      assert(
        !actual.some((path) => path.startsWith(`${prefix}/`)),
        `Excluded package in runtime: ${prefix}`
      )
    }
  }
  for (const packageName of sqlite ? ["@prisma/client", "@prisma/adapter-better-sqlite3"] : ["prisma", "@prisma/client", "@prisma/adapter-pg"]) {
    const metadata = await readJson(
      join(root, "node_modules", packageName, "package.json")
    )
    assert.equal(
      metadata.version,
      build.prismaVersion,
      `Incorrect ${packageName} version`
    )
  }
  for (const path of [
    entryPoints.node,
    ...helpers,
    ...(sqlite ? [] : ["node_modules/@prisma/engines/schema-engine-windows.exe"]),
  ]) {
    await verifyX64Executable(runtimePath(root, path))
  }
  return manifest
}
