import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, parse, relative } from "node:path"
import { test } from "node:test"
import { verifyPackagedDependencies } from "../../scripts/verify-package-paths.mjs"
import { powershell } from "../../scripts/windows-package-process.mjs"

async function temporaryDirectory(t, parent = tmpdir()) {
  const directory = await mkdtemp(join(parent, "DevStation Path Fixture "))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function runtimeFixture(t) {
  const parent = await temporaryDirectory(t)
  const name = "DevStation installé 日本語"
  const runtime = join(parent, name)
  const modules = join(runtime, "node_modules")
  await mkdir(modules, { recursive: true })
  await writeFile(join(modules, "dependency.js"), "module.exports = true\n")
  return { parent, name, runtime, modules }
}

test("accepts a dependency inside a runtime with spaces and Unicode", async (t) => {
  const { runtime } = await runtimeFixture(t)
  await verifyPackagedDependencies(runtime, ["dependency.js"])
})

test(
  "accepts a dependency reached through a genuine Windows short ancestor",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { parent, name, runtime } = await runtimeFixture(t)
    const alias = execFileSync(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `
    $ErrorActionPreference = 'Stop'
    Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using System.Text;
public static class PackagingShortPath {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern uint GetShortPathName(string path, StringBuilder buffer, uint length);
}
'@
    $buffer = [Text.StringBuilder]::new(32768)
    $length = [PackagingShortPath]::GetShortPathName($env:DEVSTATION_PATH_FIXTURE, $buffer, $buffer.Capacity)
    if (!$length -or $length -ge $buffer.Capacity) { throw 'GetShortPathName failed' }
    $buffer.ToString()
  `,
      ],
      {
        encoding: "utf8",
        timeout: 30_000,
        windowsHide: true,
        env: { ...process.env, DEVSTATION_PATH_FIXTURE: parent },
      }
    ).trim()
    const canonicalParent = await realpath(parent)
    assert.equal(relative(canonicalParent, await realpath(alias)), "")
    if (!relative(canonicalParent, alias)) {
      t.diagnostic(
        "This temporary volume has no short alias for the fixture. The long-path containment tests still run."
      )
      return
    }
    const installed = join(alias, name)
    assert.notEqual(relative(await realpath(runtime), installed), "")
    await verifyPackagedDependencies(installed, ["dependency.js"])
  }
)

test("rejects external files and prefix-sharing node_modules siblings", async (t) => {
  const { parent, runtime, modules } = await runtimeFixture(t)
  const external = join(parent, "external.js")
  const sibling = `${modules}-sibling`
  await mkdir(sibling)
  await writeFile(external, "")
  const sharedPrefix = join(sibling, "dependency.js")
  await writeFile(sharedPrefix, "")
  for (const file of [external, sharedPrefix]) {
    await assert.rejects(
      verifyPackagedDependencies(runtime, [file]),
      /resolved outside the relocated package/
    )
  }
})

test("rejects a dependency routed outside node_modules by a junction or symlink", async (t) => {
  const { parent, runtime, modules } = await runtimeFixture(t)
  const target = join(parent, "external")
  await mkdir(target)
  await writeFile(join(target, "index.js"), "")
  await symlink(
    target,
    join(modules, "linked"),
    process.platform === "win32" ? "junction" : "dir"
  )
  await assert.rejects(
    verifyPackagedDependencies(runtime, ["linked"]),
    /resolved outside the relocated package/
  )
  await rm(join(modules, "linked"))
  await rm(modules, { recursive: true })
  await symlink(
    target,
    modules,
    process.platform === "win32" ? "junction" : "dir"
  )
  await assert.rejects(
    verifyPackagedDependencies(runtime, ["index.js"]),
    /Expected node_modules directly inside the relocated runtime/
  )
})

test("rejects a missing dependency and a broken dependency link", async (t) => {
  const { parent, runtime, modules } = await runtimeFixture(t)
  await symlink(
    join(parent, "missing"),
    join(modules, "broken"),
    process.platform === "win32" ? "junction" : "dir"
  )
  for (const name of ["missing-dependency", "broken"]) {
    await assert.rejects(verifyPackagedDependencies(runtime, [name]), {
      code: "MODULE_NOT_FOUND",
    })
  }
  await rm(join(modules, "broken"))
  await rm(modules, { recursive: true })
  await writeFile(modules, "")
  await assert.rejects(
    verifyPackagedDependencies(runtime, ["dependency.js"]),
    /Expected node_modules to be a directory/
  )
})

test("rejects dependencies on another drive when the checkout and temp directory differ", async (t) => {
  const { runtime } = await runtimeFixture(t)
  const checkout = await realpath(process.cwd())
  if (
    parse(checkout).root.toLowerCase() ===
    parse(await realpath(runtime)).root.toLowerCase()
  ) {
    t.diagnostic("Checkout and fixture use the same filesystem root.")
    return
  }
  const otherDrive = await temporaryDirectory(t, checkout)
  const dependency = join(otherDrive, "external.js")
  await writeFile(dependency, "")
  await assert.rejects(
    verifyPackagedDependencies(runtime, [dependency]),
    /resolved outside the relocated package/
  )
})
