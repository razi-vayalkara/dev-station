import assert from "node:assert/strict"
import { constants } from "node:fs"
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import {
  controlledEnvironment,
  run,
  powershell,
  system32,
} from "./windows-package-process.mjs"
import { installerStage } from "./windows-installer-fixtures.mjs"
import { withSmokeCleanup } from "./windows-launcher-fixtures.mjs"
import {
  isStableWindowsReleaseBuild,
  windowsReleaseVersion,
} from "./windows-release-version.mjs"
import { signAuthenticode } from "./windows-authenticode.mjs"
import {
  manifestName,
  entryPoints,
  helpers,
  readJson,
  runtimePath,
  sha256,
  verifyManifest,
  verifyNodeExecutable,
  verifyX64Executable,
  windowsExcludedPackages,
  windowsRedistributionFiles,
  writeJson,
} from "./windows-package-runtime.mjs"

export const installerRoot = fileURLToPath(new URL("../", import.meta.url))
export const artifactName = "LocalStation-Setup-x64"
export const artifactDirectory = join(installerRoot, "dist", "installer")
const toolCache = join(installerRoot, "dist", "installer-tools")
const script = join(installerRoot, "windows", "installer", "DevStation.iss")
const versionFile = join(installerRoot, "package.json")
const pathKey = (path) => resolve(path).toLowerCase()
const bridgeSdk = "10.0.26100.0"

async function realDirectory(path) {
  await mkdir(path, { recursive: true })
  assert.equal(
    pathKey(await realpath(path)),
    pathKey(path),
    "Redirected installer directory"
  )
}

export async function withInstallerWorkspace(callback) {
  assert.equal(process.platform, "win32", "Installer tooling requires Windows")
  assert.equal(process.arch, "x64", "Installer tooling requires x64 Node")
  await realDirectory(artifactDirectory)
  await realDirectory(toolCache)
  const workspace = await mkdtemp(join(artifactDirectory, ".work-"))
  return withSmokeCleanup(
    () => callback(workspace),
    () =>
      installerStage("Installer workspace cleanup", async () => {
        assert.equal(pathKey(await realpath(workspace)), pathKey(workspace))
        await rm(workspace, { recursive: true, force: true, maxRetries: 3 })
      }),
    "Installer workspace"
  )
}

export async function prepareCompiler(workspace, offline) {
  const output = await run(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      join(installerRoot, "scripts", "build-windows-installer.ps1"),
      "-WorkDirectory",
      workspace,
      "-CacheDirectory",
      toolCache,
      ...(offline ? ["-Offline"] : []),
    ],
    { cwd: installerRoot, capture: true, timeout: 180_000 }
  )
  const compiler = join(workspace, "inno", "ISCC.exe")
  await verifyX64Executable(compiler)
  const provenance = JSON.parse(output)
  assert.equal(await sha256(compiler), provenance.compilerSha256)
  return { compiler, provenance }
}

export async function compileInstaller(compiler, workspace, values) {
  const { FixtureVersion, ...defines } = values
  assert(
    !FixtureVersion || defines.InstallFixtureId,
    "A version override requires a disposable fixture"
  )
  const { version } = FixtureVersion
    ? { version: FixtureVersion }
    : await readJson(versionFile)
  const { fileVersion } = windowsReleaseVersion(version)
  if (values.FixtureId) assert.match(values.FixtureId, /^[a-f0-9]{32}$/)
  if (values.InstallFixtureId)
    assert.match(values.InstallFixtureId, /^[a-f0-9]{32}$/)
  assert(
    !(values.FixtureId && values.InstallFixtureId),
    "Select one fixture identity"
  )
  const started = performance.now()
  await run(
    compiler,
    [
      "--no-ide-signtools",
      "--no-signing",
      "--quiet-progress",
      `--output-dir=${workspace}`,
      `-dProductVersion=${version}`,
      `-dWindowsFileVersion=${fileVersion}`,
      ...Object.entries(defines).map(([key, value]) => `-d${key}=${value}`),
      script,
    ],
    { cwd: workspace, timeout: 12 * 60_000 }
  )
  const executable = join(workspace, `${values.OutputName}.exe`)
  await verifyX64Executable(executable)
  return {
    executable,
    compilationMilliseconds: Math.round(performance.now() - started),
  }
}

export function installerPayloadFiles(files) {
  return files.filter(({ path }) => {
    const parts = path.split("/")
    const dependencyIndex = parts.lastIndexOf("node_modules")
    assert(
      !parts.some((part) =>
        /^(?:\.git|\.env(?:\..*)?|\.npmrc|\.codex|\.agents|\.aws)$/i.test(part)
      ),
      `Development or workspace file in verified runtime: ${path}`
    )
    const versionControlMetadata = parts.some((part) =>
      /^(?:\.gitignore|\.gitmodules|\.gitattributes|\.github|\.travis\.yml)$/i.test(
        part
      )
    )
    if (versionControlMetadata) {
      assert(
        dependencyIndex >= 0,
        `Project repository metadata in verified runtime: ${path}`
      )
      return false
    }
    if (path === "public/.gitkeep") return false
    const vendorStart =
      dependencyIndex + (parts[dependencyIndex + 1]?.startsWith("@") ? 3 : 2)
    const internalPath =
      dependencyIndex === -1 ? parts : parts.slice(vendorStart)
    const isTest =
      internalPath
        .slice(0, -1)
        .some((part) => /^(?:tests?|__tests__|__fixtures__)$/i.test(part)) ||
      /\.(?:test|spec)\.[cm]?[jt]sx?(?:\.map)?$/i.test(parts.at(-1)) ||
      (parts.includes("json-schema-traverse") && internalPath[0] === "spec")
    if (!isTest) return true
    assert(
      dependencyIndex >= 0,
      `Project test file in verified runtime: ${path}`
    )
    return false
  })
}

export async function verifiedInstallerInput(
  source,
  expectedDigest,
  expectedCommit
) {
  assert.equal(
    pathKey(await realpath(source)),
    pathKey(source),
    "Redirected runtime root"
  )
  assert.match(expectedDigest, /^[a-f0-9]{64}$/)
  const manifestPath = join(source, manifestName)
  assert.equal(
    await sha256(manifestPath),
    expectedDigest,
    "Input runtime manifest digest mismatch"
  )
  const manifest = await verifyManifest(source)
  assert.equal(
    await sha256(manifestPath),
    expectedDigest,
    "Input runtime manifest changed during verification"
  )
  assert.equal(
    manifest.build.sourceCommit,
    expectedCommit,
    "Package source commit does not match checkout HEAD"
  )
  await verifyNodeExecutable(runtimePath(source, manifest.entryPoints.node))
  return manifest
}

export async function verifyProductionInstallerManifest(manifest) {
  assert.equal(
    manifest.build.version,
    (await readJson(versionFile)).version,
    "Production installer requires the checkout package version"
  )
  const tracked = await run("git", ["ls-files", "--", "prisma/sqlite/migrations"], {
    cwd: installerRoot,
    capture: true,
  })
  const migrations = tracked
    .split(/\r?\n/)
    .filter((path) => /^prisma\/sqlite\/migrations\/[^/]+\/migration\.sql$/.test(path))
    .sort()
  assert.deepEqual(
    manifest.build.migrations,
    migrations,
    "Production installer migration inventory differs from the checkout"
  )
  const files = new Map(
    manifest.files.map(({ path, sha256 }) => [path, sha256])
  )
  for (const path of [
    ...migrations,
    "prisma/sqlite/migrations/migration_lock.toml",
    ...windowsRedistributionFiles,
  ])
    assert.equal(
      files.get(path),
      await sha256(join(
        installerRoot,
        windowsRedistributionFiles.slice(1).includes(path) ? "windows/redistribution" : "",
        path
      )),
      `Production installer input differs from the checkout: ${path}`
    )
  for (const path of files.keys()) {
    assert(
      !windowsExcludedPackages.some((prefix) => path.startsWith(`${prefix}/`)),
      `Unexpected package in Windows installer input: ${path}`
    )
  }
}

async function verifyBuildCheckout() {
  const allowed = new Set([
    "docs/IMPLEMENTATION_TIMELINE.md",
    "docs/DATABASE.md",
    "docs/DEVELOPMENT_WORKFLOW.md",
    "docs/WINDOWS_DISTRIBUTION_PLAN.md",
    "docs/prs/PR-35-windows-installer.md",
    "package.json",
    "scripts/build-windows-installer.ps1",
    "scripts/package-windows-installer.mjs",
    "scripts/verify-windows-installer.mjs",
    "scripts/windows-installer-fixtures.mjs",
    "scripts/windows-package-runtime.mjs",
    "scripts/windows-launcher-fixtures.mjs",
    "scripts/invoke-installer-standard-user.ps1",
    "windows/installer/postgresql-toolchain.json",
    ".github/workflows/ci.yml",
    "scripts/verify-windows-installer-foundation.mjs",
    "scripts/verify-windows-installer-lifecycle.mjs",
    "lib/persistence/installed-database.ts",
    "lib/persistence/environment-crypto.ts",
    "daemon/src/process/environment.ts",
    "daemon/src/services/readiness.ts",
    "daemon/src/terminals/manager.ts",
    "scripts/build-windows-launcher.mjs",
    "scripts/package-windows.mjs",
    "tests/packaging/windows-installer-database.test.mjs",
    "tests/packaging/windows-installer.test.mjs",
    "windows/installer/DevStation.iss",
    "windows/installer/InstallationWizard.iss",
    "windows/installer/InstallationFixture.iss",
    "windows/installer/inno-toolchain.json",
    "windows/installer/helper/DevStation.Setup.csproj",
    "windows/installer/helper/.gitignore",
    "windows/installer/helper/SetupHost.cs",
    "windows/installer/helper/InstallationLifecycle.cs",
    "windows/installer/helper/MaintenanceLifecycle.cs",
    "windows/installer/helper/EnvironmentKeyBackup.cs",
    "windows/installer/helper/AccountRecovery.cs",
    "windows/installer/helper/InstalledShortcut.cs",
    "windows/installer/helper/ProvisioningClient.cs",
    "windows/installer/bridge/DevStation.SetupBridge.cpp",
    "windows/installer/bridge/DevStation.SetupBridge.vcxproj",
    "windows/launcher/DevStation.Launcher.csproj",
    "windows/launcher/LauncherConfiguration.cs",
    "windows/launcher/ChromeLauncher.cs",
    "windows/launcher/Program.cs",
    "windows/launcher/RuntimeController.cs",
    "windows/launcher/RuntimeRpc.cs",
    "windows/shared/SecureConfiguration.cs",
    "windows/shared/InstallationActivation.cs",
    "windows/shared/MaintenanceChannel.cs",
    "windows/shared/WindowsProtection.cs",
  ])
  const git = (args) => run("git", args, { cwd: installerRoot, capture: true })
  const [head, tracked, untracked] = await Promise.all([
    git(["rev-parse", "HEAD"]),
    git(["diff", "--name-only", "-z", "HEAD"]),
    git(["ls-files", "--others", "--exclude-standard", "-z"]),
  ])
  for (const path of (tracked + untracked).split("\0").filter(Boolean)) {
    assert(
      allowed.has(path),
      `Unexpected change while building the installer: ${path}`
    )
  }
  return head
}

export async function prepareArchive(workspace, source, manifest) {
  const staging = join(workspace, "runtime")
  const extracted = join(workspace, "extracted")
  const archive = join(workspace, "DevStation-runtime.tar")
  const list = join(workspace, "tar-files.txt")
  const files = installerPayloadFiles(manifest.files)
  const normalizedTime = new Date("2000-01-01T00:00:00Z")
  const directories = new Set()
  for (const { path } of files) {
    const directory = join(staging, ...path.split("/").slice(0, -1))
    if (!directories.has(directory)) {
      await mkdir(directory, { recursive: true })
      directories.add(directory)
    }
    const destination = runtimePath(staging, path)
    await copyFile(
      runtimePath(source, path),
      destination,
      constants.COPYFILE_EXCL
    )
    await utimes(destination, normalizedTime, normalizedTime)
  }
  const stagedManifest = join(staging, manifestName)
  await writeJson(stagedManifest, { ...manifest, files })
  await utimes(stagedManifest, normalizedTime, normalizedTime)
  const stagedManifestSha256 = await sha256(stagedManifest)
  const archivePaths = [manifestName, ...files.map(({ path }) => path)].sort()
  await writeFile(list, archivePaths.map((path) => `./${path}\n`).join(""))
  const tar = join(system32, "tar.exe")
  await run(tar, ["-cf", archive, "-C", staging, "-T", list], {
    cwd: workspace,
    timeout: 180_000,
  })
  await mkdir(extracted)
  await run(tar, ["-xf", archive, "-C", extracted], {
    cwd: workspace,
    timeout: 180_000,
  })
  assert.equal(
    await sha256(join(extracted, manifestName)),
    stagedManifestSha256
  )
  await verifyManifest(extracted)
  return {
    archive,
    archiveBytes: (await stat(archive)).size,
    extractedBytes:
      (await stat(stagedManifest)).size +
      files.reduce((total, file) => total + file.size, 0),
    archiveSha256: await sha256(archive),
    runtimeFiles: files.length,
    stagedManifestSha256,
    excludedNonRuntimeFiles: manifest.files.length - files.length,
    longestPath: Math.max(...archivePaths.map((path) => path.length)),
  }
}

export async function joinInstallerPreparation(operations) {
  try {
    return await Promise.all(operations)
  } catch (primary) {
    const results = await Promise.allSettled(operations)
    const otherFailures = results
      .filter(
        ({ status, reason }) => status === "rejected" && reason !== primary
      )
      .map(({ reason }) => reason)
    if (otherFailures.length)
      throw new AggregateError(
        [primary, ...otherFailures],
        "Installer preparation failed"
      )
    throw primary
  }
}

export function verifyBridgeCompiler(provenance) {
  assert.equal(provenance.platformToolset, "v143")
  assert.match(provenance.toolsVersion, /^14\.44\.\d+$/)
  assert.match(provenance.compilerVersion, /^19\.44\.\d+\.\d+$/)
  assert.match(provenance.visualStudioVersion, /^(17|18)\.\d+\.\d+\.\d+$/)
  assert.equal(provenance.windowsSdk, bridgeSdk)
  assert.equal(provenance.architecture, "x64")
  assert.equal(provenance.publisher, "Microsoft Corporation")
  assert.match(provenance.sha256, /^[a-f0-9]{64}$/)
}

async function installedFile(path) {
  const entry = await stat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error
  })
  return entry?.isFile() === true
}

export async function resolveBridgeCompiler(workspace) {
  const programFiles =
    process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)"
  const sdk = join(programFiles, "Windows Kits", "10")
  await installerStage(
    `Windows SDK ${bridgeSdk} x64 verification`,
    async () => {
      for (const path of [
        join(sdk, "Include", bridgeSdk, "um", "Windows.h"),
        join(sdk, "Lib", bridgeSdk, "um", "x64", "kernel32.lib"),
        join(sdk, "Lib", bridgeSdk, "ucrt", "x64", "ucrt.lib"),
      ]) {
        assert(
          await installedFile(path),
          `Install Windows SDK ${bridgeSdk} with x64 desktop tools. Missing: ${path}`
        )
      }
    }
  )
  const { compiler, compilerDir, msbuild, installationVersion, toolsVersion } =
    await discoverBridgeCompiler(workspace)
  console.log(
    JSON.stringify({ visualStudioVersion: installationVersion, toolsVersion })
  )
  const identity = await installerStage("MSVC signature and identity", () =>
    readCompilerIdentity(workspace, compiler)
  )
  const provenance = await installerStage(
    "MSVC provenance verification",
    async () => {
      const result = {
        platformToolset: "v143",
        toolsVersion,
        compilerVersion: identity.version,
        visualStudioVersion: installationVersion,
        windowsSdk: bridgeSdk,
        architecture: "x64",
        publisher: identity.publisher,
        sha256: await sha256(compiler),
      }
      verifyBridgeCompiler(result)
      return result
    }
  )
  return { msbuild, compilerDir, provenance }
}

export async function discoverBridgeCompiler(workspace) {
  const vswhere = join(
    process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
    "Microsoft Visual Studio",
    "Installer",
    "vswhere.exe"
  )
  const instances = await installerStage(
    "Visual Studio discovery",
    async () => {
      assert(
        await installedFile(vswhere),
        "Install Visual Studio Build Tools with MSVC v143 14.44 x64 and Windows SDK 10.0.26100.0 (vswhere.exe is missing)."
      )
      return JSON.parse(
        await run(
          vswhere,
          [
            "-products",
            "*",
            "-requires",
            "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
            "-format",
            "json",
            "-utf8",
          ],
          { cwd: workspace, capture: true }
        )
      )
    }
  )
  return installerStage("MSVC candidate selection", () =>
    findBridgeCompiler(instances)
  )
}

async function findBridgeCompiler(instances) {
  instances.sort(
    (a, b) =>
      b.installationVersion.localeCompare(a.installationVersion, "en", {
        numeric: true,
      }) || a.installationPath.localeCompare(b.installationPath, "en")
  )
  const inventory = []
  for (const { installationPath, installationVersion } of instances) {
    const toolsRoot = join(installationPath, "VC", "Tools", "MSVC")
    const tools = await readdir(toolsRoot).catch((error) => {
      if (error.code !== "ENOENT") throw error
      return []
    })
    inventory.push({ installationVersion, tools })
    if (!/^(17|18)\./.test(installationVersion)) continue
    const msbuild = join(
      installationPath,
      "MSBuild",
      "Current",
      "Bin",
      "amd64",
      "MSBuild.exe"
    )
    if (!(await installedFile(msbuild))) continue
    for (const toolsVersion of tools
      .filter((name) => /^14\.44\.\d+$/.test(name))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))) {
      const compilerDir = join(toolsRoot, toolsVersion, "bin", "Hostx64", "x64")
      const compiler = join(compilerDir, "cl.exe")
      if (
        !(await installedFile(compiler)) ||
        !(await installedFile(join(compilerDir, "link.exe")))
      )
        continue
      await verifyX64Executable(compiler)
      return {
        msbuild,
        compilerDir,
        compiler,
        installationVersion,
        toolsVersion,
      }
    }
  }
  throw new Error(
    `Install MSVC v143 14.44 x64 (VS 2022 v17.14 component) and Windows SDK ${bridgeSdk}. Discovered Visual Studio toolchains: ${JSON.stringify(inventory)}`
  )
}

async function readCompilerIdentity(workspace, compiler) {
  const phaseFile = join(workspace, "msvc-identity-phases.txt")
  const started = performance.now()
  let processExit
  const command = `
    $ErrorActionPreference = 'Stop'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    function Mark([string]$stage) {
      [IO.File]::AppendAllText($env:DEVSTATION_BRIDGE_PHASE, "$stage $($clock.ElapsedMilliseconds)" + [Environment]::NewLine)
    }
    Mark 'powershell-started'
    Mark 'inbox-modules-started'
    $PSModuleAutoLoadingPreference = 'None'
    foreach ($module in 'Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Utility') {
      Microsoft.PowerShell.Core\\Import-Module -Name ([IO.Path]::Combine($PSHOME, 'Modules', $module, "$module.psd1"))
    }
    Mark 'inbox-modules-loaded'
    $compiler = Get-Item -LiteralPath $env:DEVSTATION_BRIDGE_COMPILER
    Mark 'compiler-file-opened'
    Mark 'authenticode-started'
    $signature = Get-AuthenticodeSignature -LiteralPath $compiler.FullName
    if ($signature.Status -ne 'Valid') { throw 'Invalid MSVC compiler signature' }
    Mark 'authenticode-valid'
    Mark 'metadata-started'
    $identity = @{ version = $compiler.VersionInfo.FileVersion; publisher = $signature.SignerCertificate.GetNameInfo('SimpleName', $false) } | ConvertTo-Json -Compress
    Mark 'metadata-read'
    $identity
    [Console]::Out.Flush()
    Mark 'shutdown-started'
  `
  try {
    return JSON.parse(
      await run(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(command, "utf16le").toString("base64"),
        ],
        {
          cwd: workspace,
          env: {
            ...controlledEnvironment(workspace),
            DEVSTATION_BRIDGE_COMPILER: compiler,
            DEVSTATION_BRIDGE_PHASE: phaseFile,
          },
          capture: true,
          timeout: 15_000,
          onExit: (code, signal) => {
            processExit = {
              code,
              signal,
              elapsedMilliseconds: Math.round(performance.now() - started),
            }
          },
        }
      )
    )
  } finally {
    const trace = await readFile(phaseFile, "utf8").catch(() => "")
    const phases = trace
      .split(/\r?\n/)
      .filter((line) =>
        /^(powershell-started|inbox-modules-started|inbox-modules-loaded|compiler-file-opened|authenticode-started|authenticode-valid|metadata-started|metadata-read|shutdown-started) \d{1,8}$/.test(
          line
        )
      )
    console.log(
      JSON.stringify({
        msvcIdentityPhases: phases,
        processExit: processExit ?? null,
      })
    )
  }
}

export async function buildSetupBridge(workspace, toolchain) {
  const { msbuild, compilerDir, provenance } =
    toolchain ?? (await resolveBridgeCompiler(workspace))
  const project = join(
    installerRoot,
    "windows",
    "installer",
    "bridge",
    "DevStation.SetupBridge.vcxproj"
  )
  const output = join(workspace, "bridge")
  await run(
    msbuild,
    [
      project,
      "/nologo",
      "/v:minimal",
      "/p:Configuration=Release",
      "/p:Platform=x64",
      "/p:PreferredToolArchitecture=x64",
      `/p:PlatformToolset=${provenance.platformToolset}`,
      `/p:VCToolsVersion=${provenance.toolsVersion}`,
      `/p:WindowsTargetPlatformVersion=${provenance.windowsSdk}`,
      `/p:CLToolPath=${compilerDir}`,
      `/p:LinkToolPath=${compilerDir}`,
      `/p:OutDir=${output}\\`,
      `/p:IntDir=${join(output, "obj")}\\`,
    ],
    { cwd: workspace, timeout: 120_000 }
  )
  const path = join(output, "DevStation.SetupBridge.dll")
  await verifyX64Executable(path)
  return {
    path,
    compiler: provenance,
    sha256: await sha256(path),
    projectSha256: await sha256(project),
    sourceSha256: await sha256(
      join(
        installerRoot,
        "windows",
        "installer",
        "bridge",
        "DevStation.SetupBridge.cpp"
      )
    ),
  }
}

export async function compileLifecycleInstaller(
  compiler,
  workspace,
  source,
  manifest,
  payload,
  bridge,
  fixtureId
) {
  if (!fixtureId)
    assert.equal(manifest.build.version, (await readJson(versionFile)).version)
  const helper = runtimePath(source, "installer/DevStation.Setup.exe")
  const helperDigest = await sha256(helper)
  assert.equal(
    manifest.files.find(({ path }) => path === "installer/DevStation.Setup.exe")
      ?.sha256,
    helperDigest
  )
  await verifyX64Executable(helper)
  const notice = join(workspace, "Setup-notices.txt")
  const notices = await Promise.all(
    [
      "LICENSE",
      "THIRD-PARTY-NOTICES.txt",
      "Inno-Setup-7.1.1.txt",
      "node/LICENSE",
      "dotnet/LICENSE.TXT",
      "dotnet/THIRD-PARTY-NOTICES.TXT",
    ].map((path) => readFile(runtimePath(source, path), "utf8"))
  )
  await writeFile(
    notice,
    "\uFEFFLocal Station bundled software notices\r\n\r\n" +
      notices.join("\r\n\r\n")
  )
  return compileInstaller(compiler, workspace, {
    OutputName: artifactName,
    PayloadPath: payload.archive,
    PayloadBytes: payload.archiveBytes,
    PayloadSha256: payload.archiveSha256,
    ManifestSha256: payload.stagedManifestSha256,
    LongestPayloadPath: payload.longestPath,
    SetupHelperPath: helper,
    SetupHelperSha256: helperDigest,
    BridgePath: bridge.path,
    BridgeSha256: bridge.sha256,
    NoticePath: notice,
    ...(fixtureId ? { InstallFixtureId: fixtureId } : {}),
    ...(fixtureId ? { FixtureVersion: manifest.build.version } : {}),
  })
}

async function buildInstaller() {
  const { values } = parseArgs({
    options: {
      offline: { type: "boolean" },
      "manifest-sha256": { type: "string" },
      "sandbox-release-evidence": { type: "string" },
    },
  })
  const source = join(installerRoot, "dist", "package", "windows-x64")
  await withInstallerWorkspace(async (workspace) => {
    const started = performance.now()
    const head = await verifyBuildCheckout()
    const inputManifestSha256 =
      values["manifest-sha256"] ?? (await sha256(join(source, manifestName)))
    const manifest = await verifiedInstallerInput(
      source,
      inputManifestSha256,
      head
    )
    await verifyProductionInstallerManifest(manifest)
    const evidencePath = values["sandbox-release-evidence"]
    const evidence = evidencePath ? await readJson(evidencePath) : null
    const signing = evidence && {
      adapter: process.env.DEVSTATION_SIGN_ADAPTER,
      certificateSha256: process.env.DEVSTATION_SIGN_CERTIFICATE_SHA256,
      sandbox: true,
    }
    if (evidence) {
      assert.equal(evidence.sourceSha, head)
      assert.equal(evidence.version, manifest.build.version)
      assert.equal(evidence.manifestSha256, values["manifest-sha256"])
      assert.equal(manifest.build.dirty, false)
      const firstParty = [entryPoints.launcher, ...helpers, "installer/DevStation.Setup.exe"]
      for (const path of firstParty) {
        const item = manifest.files.find((file) => file.path === path)
        assert(item, `Missing first-party executable: ${path}`)
        const executable = runtimePath(source, path)
        await signAuthenticode(executable, signing)
        item.sha256 = await sha256(executable)
        item.size = (await stat(executable)).size
      }
      await writeJson(join(source, manifestName), manifest)
      await verifyManifest(source)
    }
    const toolchain = await resolveBridgeCompiler(workspace)
    const { compiler, provenance } = await prepareCompiler(
      workspace,
      values.offline
    )
    const [payload, bridge] = await joinInstallerPreparation([
      prepareArchive(workspace, source, manifest),
      buildSetupBridge(workspace, toolchain),
    ])
    if (signing) {
      await signAuthenticode(bridge.path, signing)
      bridge.sha256 = await sha256(bridge.path)
    }
    const { executable, compilationMilliseconds } =
      await compileLifecycleInstaller(
        compiler,
        workspace,
        source,
        manifest,
        payload,
        bridge
      )
    const signature = signing ? await signAuthenticode(executable, signing) : null
    assert.equal(await verifyBuildCheckout(), head)
    const metadata = {
      schemaVersion: 1,
      developmentOnly:
        Boolean(signing) || !isStableWindowsReleaseBuild(manifest.build.version),
      installsRuntime: true,
      architecture: "x64",
      minimumWindowsBuild: 26100,
      version: manifest.build.version,
      windowsFileVersion: windowsReleaseVersion(manifest.build.version).fileVersion,
      sourceCommit: head,
      runtimeBuildDirty: manifest.build.dirty,
      inputManifestSha256,
      independentlyPinnedInputDigest: Boolean(values["manifest-sha256"]),
      ...(signing && {
        sandboxRelease: evidence,
        authenticode: signature,
        signedRuntimeManifestSha256: await sha256(join(source, manifestName)),
        runtimeToolchain: manifest.build.toolchain,
      }),
      embeddedManifestSha256: payload.stagedManifestSha256,
      embeddedArchiveSha256: payload.archiveSha256,
      embeddedArchiveBytes: payload.archiveBytes,
      projectedRuntimeBytes: payload.extractedBytes,
      runtimeFiles: payload.runtimeFiles,
      unpackingLogicalBytes:
        payload.archiveBytes +
        payload.extractedBytes +
        (await stat(bridge.path)).size +
        (await stat(runtimePath(source, "installer/DevStation.Setup.exe")))
          .size,
      excludedNonRuntimeFiles: payload.excludedNonRuntimeFiles,
      migrations: manifest.build.migrations,
      compiler: provenance,
      setupBridge: {
        compiler: bridge.compiler,
        sha256: bridge.sha256,
        projectSha256: bridge.projectSha256,
        sourceSha256: bridge.sourceSha256,
      },
      setupHelperSha256: await sha256(
        runtimePath(source, "installer/DevStation.Setup.exe")
      ),
      installer: {
        name: basename(executable),
        bytes: (await stat(executable)).size,
        sha256: await sha256(executable),
      },
      compilationMilliseconds,
      buildMilliseconds: Math.round(performance.now() - started),
    }
    const checksums = "SHA256SUMS.txt"
    const build = `${artifactName}.build.json`
    await writeJson(join(workspace, build), metadata)
    await writeFile(
      join(workspace, checksums),
      `${metadata.installer.sha256}  ${metadata.installer.name}\n` +
        `${await sha256(join(workspace, build))}  ${build}\n`
    )
    // Publish only after compile and validation. The checksum file is the completion indicator.
    for (const name of [metadata.installer.name, build, checksums]) {
      await rename(join(workspace, name), join(artifactDirectory, name))
    }
    console.log(JSON.stringify(metadata, null, 2))
  })
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await buildInstaller()
}
