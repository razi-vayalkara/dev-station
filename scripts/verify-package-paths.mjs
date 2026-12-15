import assert from "node:assert/strict"
import { open, realpath, stat } from "node:fs/promises"
import { createRequire } from "node:module"
import { isAbsolute, join, relative, sep } from "node:path"

export async function verifyPackagedDependencies(runtimeRoot, dependencies) {
  const moduleRoot = join(runtimeRoot, "node_modules")
  const [canonicalRuntime, canonicalRoot] = await Promise.all([
    realpath(runtimeRoot),
    realpath(moduleRoot),
  ])
  assert.equal(
    relative(canonicalRuntime, canonicalRoot),
    "node_modules",
    "Expected node_modules directly inside the relocated runtime"
  )
  assert(
    (await stat(canonicalRoot)).isDirectory(),
    "Expected node_modules to be a directory"
  )

  const require = createRequire(join(runtimeRoot, "package.json"))
  for (const dependency of dependencies) {
    const resolved = require.resolve(dependency)
    const canonicalResolved = await realpath(resolved)
    const withinModules = relative(canonicalRoot, canonicalResolved)
    assert(
      withinModules &&
        withinModules !== ".." &&
        !withinModules.startsWith(`..${sep}`) &&
        !isAbsolute(withinModules),
      `${dependency} resolved outside the relocated package (${JSON.stringify({ runtimeRoot, moduleRoot, canonicalRoot, resolved, canonicalResolved, relative: withinModules })})`
    )
    assert(
      (await stat(canonicalResolved)).isFile(),
      `${dependency} did not resolve to a file`
    )
    const file = await open(canonicalResolved, "r")
    await file.close()
  }
}
