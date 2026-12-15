import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { copyFile, mkdir, readFile, stat } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import {
  entryPoints,
  launcherRelease,
  readJson,
  verifyX64Executable,
} from "./windows-package-runtime.mjs"
import { powershell, run } from "./windows-package-process.mjs"
import { windowsReleaseVersion } from "./windows-release-version.mjs"

export async function verifyLauncherVersion(path, version, options) {
  const actual = await run(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-Item -LiteralPath $env:DEVSTATION_LAUNCHER_VERSION_PATH).VersionInfo.ProductVersion",
    ],
    {
      ...options,
      env: { ...options.env, DEVSTATION_LAUNCHER_VERSION_PATH: path },
      capture: true,
    }
  )
  assert.equal(actual, version, "Incorrect launcher product version")
}

export async function stageWindowsLauncher(root, stage, version, options) {
  const { fileVersion } = windowsReleaseVersion(version)
  const project = join(root, "windows", "launcher")
  const executable = process.env.DEVSTATION_DOTNET_EXE ?? "dotnet.exe"
  assert(
    executable === "dotnet.exe" || isAbsolute(executable),
    "DEVSTATION_DOTNET_EXE must point to the pinned .NET Windows x64 SDK"
  )
  const dotnetEnv = {
    ...options.env,
    PATH: process.env.PATH,
    DOTNET_CLI_HOME:
      process.env.DOTNET_CLI_HOME ?? join(root, "dist", "dotnet-home"),
    DOTNET_GENERATE_ASPNET_CERTIFICATE: "false",
    DOTNET_CLI_TELEMETRY_OPTOUT: "1",
    DOTNET_NOLOGO: "1",
    NUGET_PACKAGES: process.env.NUGET_PACKAGES,
  }
  const invoke = (args, capture = false) =>
    run(executable, args, {
      ...options,
      cwd: project,
      env: dotnetEnv,
      capture,
      timeout: 180_000,
    })
  assert.equal(
    await invoke(["--version"], true),
    launcherRelease.sdkVersion,
    "Install the pinned .NET SDK or set DEVSTATION_DOTNET_EXE to the verified user-local SDK"
  )
  await invoke(["restore", "--source", "https://api.nuget.org/v3/index.json"])
  await invoke([
    "publish",
    "--no-restore",
    "--disable-build-servers",
    "--configuration",
    "Release",
    "--output",
    stage,
    `-p:Version=${version}`,
    `-p:FileVersion=${fileVersion}`,
  ])
  const launcher = join(stage, entryPoints.launcher)
  await verifyX64Executable(launcher)
  await verifyLauncherVersion(launcher, version, { ...options, cwd: project })

  const assets = await readJson(join(project, "obj", "project.assets.json"))
  const packageName = "microsoft.netcore.app.runtime.win-x64"
  let packageRoot
  for (const folder of Object.keys(assets.packageFolders)) {
    const candidate = join(folder, packageName, launcherRelease.runtimeVersion)
    const archive = join(
      candidate,
      `${packageName}.${launcherRelease.runtimeVersion}.nupkg`
    )
    const exists = await stat(archive).catch((error) => {
      if (error.code !== "ENOENT") throw error
    })
    if (!exists?.isFile()) continue
    const digest = createHash("sha512")
    for await (const chunk of createReadStream(archive)) digest.update(chunk)
    assert.equal(
      digest.digest("base64"),
      launcherRelease.runtimePackageSha512,
      "Unexpected .NET runtime pack checksum"
    )
    const versionFile = await readFile(
      join(candidate, "Microsoft.NETCore.App.versions.txt"),
      "utf8"
    )
    assert(
      versionFile.split(/\r?\n/).includes(launcherRelease.runtimeVersion),
      "Unexpected .NET runtime pack version"
    )
    packageRoot = candidate
    break
  }
  assert(packageRoot, "Could not locate the pinned .NET runtime pack")
  await mkdir(join(stage, "dotnet"))
  await copyFile(
    join(packageRoot, "LICENSE.TXT"),
    join(stage, launcherRelease.license)
  )
  await copyFile(
    join(packageRoot, "THIRD-PARTY-NOTICES.TXT"),
    join(stage, launcherRelease.notices)
  )
  const { size } = await stat(launcher)
  console.log(
    `DevStation.exe: ${size} bytes (.NET ${launcherRelease.runtimeVersion}, SDK ${launcherRelease.sdkVersion})`
  )
  assert(
    size <= 100 * 1024 * 1024,
    "Launcher bundle exceeded the 100 MiB review threshold"
  )

  const setupProject = join(
    root,
    "windows",
    "installer",
    "helper",
    "DevStation.Setup.csproj"
  )
  const setupStage = join(stage, "installer")
  await invoke([
    "restore",
    setupProject,
    "--source",
    "https://api.nuget.org/v3/index.json",
  ])
  await invoke([
    "publish",
    setupProject,
    "--no-restore",
    "--disable-build-servers",
    "--configuration",
    "Release",
    "--output",
    setupStage,
    `-p:Version=${version}`,
    `-p:FileVersion=${fileVersion}`,
  ])
  const setup = join(setupStage, "DevStation.Setup.exe")
  await verifyX64Executable(setup)
  await verifyLauncherVersion(setup, version, { ...options, cwd: project })
}
