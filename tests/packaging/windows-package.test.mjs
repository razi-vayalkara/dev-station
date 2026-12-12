import assert from "node:assert/strict"
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import {
  controlledEnvironment,
  disposableDatabaseUrl,
} from "../../scripts/windows-package-process.mjs"
import {
  createManifest,
  entryPoints,
  helpers,
  launcherRelease,
  manifestName,
  nodeRelease,
  requiredFiles,
  sqliteBinding,
  sqliteRequiredFiles,
  runtimePath,
  verifyArchive,
  verifyManifest,
  verifyNodeExecutable,
  writeJson,
} from "../../scripts/windows-package-runtime.mjs"

test("isolates the PowerShell module cache from the ambient environment", (t) => {
  const inheritedKey = "psmoduleanalysiscachepath"
  const original = process.env[inheritedKey]
  const inheritedPath = join(tmpdir(), "inherited-module-cache")
  process.env[inheritedKey] = inheritedPath
  t.after(() => {
    if (original === undefined) delete process.env[inheritedKey]
    else process.env[inheritedKey] = original
  })

  const workspace = join("dist", "package", ".stage-cache-test")
  const env = controlledEnvironment(workspace)
  assert.deepEqual(
    Object.entries(env).filter(([key]) => key.toLowerCase() === inheritedKey),
    [["PSModuleAnalysisCachePath", resolve(workspace, "ModuleAnalysisCache")]]
  )
  assert.equal(process.env[inheritedKey], inheritedPath)
})

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "devstation-package-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const migrations = ["prisma/migrations/example/migration.sql"]
  const build = {
    version: "0.0.1",
    sourceCommit: "a".repeat(40),
    dirty: true,
    builtAt: new Date().toISOString(),
    nodeVersion: nodeRelease.version,
    platform: "win32",
    architecture: "x64",
    prismaVersion: "7.10.1",
    helpers,
    migrations,
    toolchain: {
      dotnetSdk: launcherRelease.sdkVersion,
      dotnetRuntime: launcherRelease.runtimeVersion,
    },
  }
  const node = {
    ...nodeRelease,
    verifiedSha256: nodeRelease.expectedSha256,
    authenticodePublisher: "OpenJS Foundation",
  }
  const pe = Buffer.alloc(90)
  pe.write("MZ")
  pe.writeUInt32LE(64, 60)
  pe.writeUInt32LE(0x4550, 64)
  pe.writeUInt16LE(0x8664, 68)
  pe.writeUInt16LE(0x20b, 88)
  for (const file of [
    ...requiredFiles,
    ...sqliteRequiredFiles,
    ...migrations,
    ".next/static/chunks/test.js",
    "node_modules/prisma/package.json",
  ]) {
    const path = runtimePath(root, file)
    await mkdir(dirname(path), { recursive: true })
    if (file === sqliteBinding)
      await copyFile(new URL("../../" + sqliteBinding, import.meta.url), path)
    else await writeFile(path, file.endsWith(".exe") ? pe : "placeholder")
  }
  for (const file of ["package.json", "dist/package.json"]) {
    await writeJson(runtimePath(root, file), {
      version: build.version,
      type: "module",
    })
  }
  for (const name of ["prisma", "@prisma/client", "@prisma/adapter-pg"]) {
    await writeJson(runtimePath(root, `node_modules/${name}/package.json`), {
      version: build.prismaVersion,
    })
  }
  await writeJson(join(root, "build-info.json"), build)
  await writeJson(join(root, "third-party.json"), {
    dependencies: [],
    dotnet: {
      license: launcherRelease.license,
      notices: launcherRelease.notices,
    },
  })
  async function save(change = () => {}) {
    await rm(join(root, manifestName), { force: true })
    const manifest = await createManifest(root, build, node, [])
    change(manifest)
    await writeJson(join(root, manifestName), manifest)
  }
  await save()
  return { root, save }
}

test("accepts a complete file inventory", async (t) => {
  const { root } = await fixture(t)
  await verifyManifest(root)
})

test("rejects a mismatched Node distribution archive before extraction", async (t) => {
  const { root } = await fixture(t)
  await assert.rejects(
    verifyArchive(runtimePath(root, entryPoints.node)),
    /archive SHA-256 mismatch/
  )
})

test("rejects a substituted x64 Node executable with a regenerated manifest", async (t) => {
  const { root } = await fixture(t)
  await verifyManifest(root)
  await assert.rejects(
    verifyNodeExecutable(runtimePath(root, entryPoints.node)),
    /executable SHA-256 mismatch/
  )
})

test("restricts smoke migrations to the disposable public schema and omits credentials from input errors", () => {
  const fixture = "postgresql://test:fixture-password@127.0.0.1:5544/devstation"
  assert.equal(disposableDatabaseUrl(fixture, "devstation"), fixture)
  assert.equal(
    disposableDatabaseUrl(`${fixture}?schema=public`, "devstation"),
    `${fixture}?schema=public`
  )
  for (const value of [
    `${fixture}?schema=another_schema`,
    `${fixture}?host=another-host`,
    `${fixture}?schema=public&schema=other`,
    fixture.replace("127.0.0.1", "[fixture-password]"),
    fixture.replace("/devstation", "/another_database"),
  ]) {
    assert.throws(
      () => disposableDatabaseUrl(value, "devstation"),
      (error) => {
        assert.match(error.message, /disposable loopback devstation URL/)
        assert(!error.message.includes("fixture-password"))
        assert.equal(error.input, undefined)
        return true
      }
    )
  }
})

test("rejects escaped and Windows-special manifest paths", async (t) => {
  const { root, save } = await fixture(t)
  for (const path of [
    "../outside",
    "C:/Windows",
    "sub\\escape",
    "node/../other",
    "node/NUL.txt",
    "node/file:stream",
  ]) {
    assert.throws(() => runtimePath(root, path))
  }
  await save((manifest) => manifest.files.push({ path: "../outside" }))
  await assert.rejects(verifyManifest(root), /Invalid runtime path/)
})

test("rejects changed entry-point commands", async (t) => {
  const { root, save } = await fixture(t)
  await save((manifest) => {
    manifest.entryPoints = {
      ...manifest.entryPoints,
      daemon: { path: "other.js" },
    }
  })
  await assert.rejects(verifyManifest(root), /Invalid runtime entry points/)
})

test("rejects a launcher with incorrect runtime provenance", async (t) => {
  const { root, save } = await fixture(t)
  await save((manifest) => {
    manifest.launcher = { ...manifest.launcher, runtimeVersion: "10.0.0" }
  })
  await assert.rejects(verifyManifest(root), /Inconsistent launcher provenance/)
})

for (const [name, path] of [
  ["a runtime file", entryPoints.web.path],
  ["a native helper", helpers[0]],
  ["the launcher executable", entryPoints.launcher],
  ["the generated Prisma client", "dist/generated/prisma/client.js"],
  ["a Prisma runtime dependency", "node_modules/@prisma/client/package.json"],
  ["the migration CLI", entryPoints.migrate.path],
]) {
  test(`rejects missing ${name} even after inventory regeneration`, async (t) => {
    const { root, save } = await fixture(t)
    await rm(runtimePath(root, path))
    await save()
    await assert.rejects(verifyManifest(root), /Missing required file/)
  })
}

test("rejects tampering and unexpected files", async (t) => {
  const { root } = await fixture(t)
  const extra = join(root, "unexpected")
  await writeFile(extra, "extra")
  await assert.rejects(
    verifyManifest(root),
    /Runtime files differ from manifest/
  )
  await rm(extra)
  await writeFile(runtimePath(root, entryPoints.web.path), "tampered")
  await assert.rejects(verifyManifest(root), /Integrity mismatch/)
})

test("rejects an embedded PostgreSQL server payload", async (t) => {
  const { root, save } = await fixture(t)
  const binary = runtimePath(
    root,
    "node_modules/@prisma/dev/dist/runtime-assets/pglite.wasm"
  )
  await mkdir(dirname(binary), { recursive: true })
  await writeFile(binary, "embedded-server-fixture")
  await save()
  await assert.rejects(verifyManifest(root), /Embedded PostgreSQL payload/)
})

test("rejects inconsistent application versions even with valid file digests", async (t) => {
  const { root, save } = await fixture(t)
  await writeJson(join(root, "package.json"), {
    version: "1.0.0",
    type: "module",
  })
  await save()
  await assert.rejects(verifyManifest(root), /Inconsistent application version/)
})

test("rejects a wrong PE architecture even with valid file digests", async (t) => {
  const { root, save } = await fixture(t)
  const binary = Buffer.alloc(90)
  binary.write("MZ")
  binary.writeUInt32LE(64, 60)
  binary.writeUInt32LE(0x4550, 64)
  binary.writeUInt16LE(0xaa64, 68)
  await writeFile(runtimePath(root, helpers[0]), binary)
  await save()
  await assert.rejects(verifyManifest(root), /Expected x64 binary/)
})
