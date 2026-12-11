import assert from "node:assert/strict"
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  compileInstaller,
  installerPayloadFiles,
  joinInstallerPreparation,
  verifiedInstallerInput,
  verifyProductionInstallerManifest,
} from "../../scripts/package-windows-installer.mjs"
import { withSmokeCleanup } from "../../scripts/windows-launcher-fixtures.mjs"
import { migrationInventory } from "../../scripts/windows-installer-migrations.mjs"
import { installerOpenSsl } from "../../scripts/windows-installer-fixtures.mjs"
import { powershell, run } from "../../scripts/windows-package-process.mjs"
import { readJson, sha256 } from "../../scripts/windows-package-runtime.mjs"
import { fileURLToPath } from "node:url"

test("OpenSSL discovery fails closed for a malformed candidate or an absent explicit override", async (t) => {
  const directory = await mkdtemp(
    join(tmpdir(), "devstation-openssl-discovery-")
  )
  t.after(() => rm(directory, { recursive: true, force: true }))
  const original = process.env.ProgramFiles
  t.after(() => {
    if (original === undefined) delete process.env.ProgramFiles
    else process.env.ProgramFiles = original
  })
  process.env.ProgramFiles = directory
  const installed = join(directory, "OpenSSL", "bin")
  const git = join(directory, "Git", "mingw64", "bin")
  await mkdir(installed, { recursive: true })
  await mkdir(git, { recursive: true })
  await writeFile(join(installed, "openssl.exe"), Buffer.alloc(64))
  await writeFile(join(git, "openssl.exe"), Buffer.alloc(1))
  await assert.rejects(installerOpenSsl(), /Missing DOS header/)
  await assert.rejects(installerOpenSsl(join(directory, "missing.exe")), {
    code: "ENOENT",
  })
  await rm(join(installed, "openssl.exe"))
  await assert.rejects(installerOpenSsl(), /Incomplete DOS header/)
})

test(
  "restricted token default DACL preserves same-account child access and existing ACEs",
  {
    skip: process.platform !== "win32",
  },
  async () => {
    await run(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        fileURLToPath(
          new URL("./fixtures/restricted-token-dacl.ps1", import.meta.url)
        ),
        process.execPath,
      ],
      { timeout: 30_000 }
    )
  }
)

test("installer cleanup waits for archive work after a bridge failure", async () => {
  const primary = new Error("Injected MSBuild failure")
  const cleanup = new Error("Injected cleanup failure")
  const archive = Promise.withResolvers()
  let cleaned = false
  const result = withSmokeCleanup(
    () => joinInstallerPreparation([archive.promise, Promise.reject(primary)]),
    () => {
      cleaned = true
      throw cleanup
    }
  )
  const rejected = assert.rejects(result, (error) => {
    assert(error instanceof AggregateError)
    assert.deepEqual(error.errors, [primary, cleanup])
    return true
  })
  await new Promise((done) => setImmediate(done))
  assert.equal(cleaned, false)
  archive.resolve()
  await rejected
  assert.equal(cleaned, true)
})

test("installer excludes dependency tests without classifying scoped package names as test directories", () => {
  const files = [
    "node_modules/@standard-schema/spec/dist/index.js",
    "node_modules/zod/src/v4/classic/tests/parse.test.ts",
    "node_modules/a/node_modules/json-schema-traverse/spec/index.spec.js",
    "node_modules/safe-regex2/test/basic.js",
    "node_modules/zod/LICENSE",
    "runtime.env.example",
  ].map((path) => ({ path }))
  assert.deepEqual(installerPayloadFiles(files), [files[0], files[4], files[5]])
})

test("installer refuses workspace secrets, source-control metadata and project tests", () => {
  for (const path of [
    ".env",
    ".env.production",
    "public/.git/config",
    "node_modules/a/.npmrc",
  ]) {
    assert.throws(
      () => installerPayloadFiles([{ path }]),
      /Development or workspace file/
    )
  }
  for (const path of ["tests/fixture.json", "scripts/installer.test.mjs"]) {
    assert.throws(() => installerPayloadFiles([{ path }]), /Project test file/)
  }
})

test("installer rejects an unpinned or redirected runtime before compilation", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "stage-a-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const runtime = join(root, "package")
  await mkdir(runtime)
  await writeFile(join(runtime, "runtime-manifest.json"), "{}")
  await assert.rejects(
    verifiedInstallerInput(runtime, "a".repeat(64), "b".repeat(40)),
    /Input runtime manifest digest mismatch/
  )
  const redirected = join(root, "redirected")
  await symlink(
    runtime,
    redirected,
    process.platform === "win32" ? "junction" : "dir"
  )
  await assert.rejects(
    verifiedInstallerInput(redirected, "a".repeat(64), "b".repeat(40)),
    /Redirected runtime root/
  )
})

test("production installer rejects fixture versions and synthetic or modified migrations", async () => {
  const root = new URL("../../", import.meta.url)
  const { version } = await readJson(new URL("package.json", root))
  const migrations = (await migrationInventory()).map(
    ({ name }) => `prisma/migrations/${name}/migration.sql`
  )
  const files = await Promise.all(
    [
      ...migrations,
      "prisma/migrations/migration_lock.toml",
      "prisma/schema.prisma",
      "scripts/windows-installer-schema.json",
    ].map(async (path) => ({ path, sha256: await sha256(new URL(path, root)) }))
  )
  const manifest = { build: { version, migrations }, files }
  await verifyProductionInstallerManifest(manifest)
  await assert.rejects(
    verifyProductionInstallerManifest({
      ...manifest,
      build: { ...manifest.build, version: `${version}-fixture` },
    }),
    /requires the checkout package version/
  )
  await assert.rejects(
    verifyProductionInstallerManifest({
      ...manifest,
      build: {
        ...manifest.build,
        migrations: [...migrations, "prisma/migrations/fixture/migration.sql"],
      },
    }),
    /migration inventory differs/
  )
  files[0].sha256 = "a".repeat(64)
  await assert.rejects(
    verifyProductionInstallerManifest(manifest),
    /input differs from the checkout/
  )
})

test("fixture ID must be isolated and cannot select an existing product AppId or path", async () => {
  for (const FixtureId of [
    "{F38C34E1-67D9-471D-B659-4BBA88712C91}",
    "..\\DevStation",
    "production",
  ]) {
    await assert.rejects(
      compileInstaller("unused", "unused", { FixtureId }),
      /regular expression/
    )
    await assert.rejects(
      compileInstaller("unused", "unused", { InstallFixtureId: FixtureId }),
      /regular expression/
    )
  }
  await assert.rejects(
    compileInstaller("unused", "unused", {
      FixtureId: "a".repeat(32),
      InstallFixtureId: "b".repeat(32),
    }),
    /Select one fixture identity/
  )
  await assert.rejects(
    compileInstaller("unused", "unused", { FixtureVersion: "0.0.2" }),
    /version override requires a disposable fixture/
  )
})
