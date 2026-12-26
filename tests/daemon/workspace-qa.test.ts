import assert from "node:assert/strict"
import { access, mkdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { planWorkspace } from "../../daemon/src/discovery/workspace-planner.ts"
import { scanWorkspace } from "../../daemon/src/discovery/workspace-scanner.ts"
import { createTemporaryProjectDirectory } from "./project-fixture.ts"

test("broad workspace keeps generated packages out of traversal and planning", async (t) => {
  const rootPath = await createTemporaryProjectDirectory("Large workspace 金 ")
  t.after(() => rm(rootPath, { recursive: true, force: true }))
  const manifest = JSON.stringify({
    dependencies: { next: "16" },
    scripts: { dev: "next dev" },
  })
  await writeFile(path.join(rootPath, "package.json"), manifest)
  const before = await scanWorkspace({ rootPath })
  // More than the candidate budget would be consumed if dependencies leaked in.
  for (let batch = 0; batch < 32; batch++) {
    await Promise.all(
      Array.from({ length: 16 }, async (_, i) => {
        const id = String(batch * 16 + i)
        const dependency = path.join(rootPath, "node_modules", id)
        await mkdir(dependency, { recursive: true })
        await writeFile(path.join(dependency, "package.json"), manifest)
        const folder = path.join(rootPath, "src", id)
        await mkdir(folder, { recursive: true })
        await writeFile(path.join(folder, "index.txt"), "")
      })
    )
  }
  const start = performance.now()
  const scan = await scanWorkspace({ rootPath })
  const middle = performance.now()
  const preview = await planWorkspace({ rootPath })
  const end = performance.now()
  t.diagnostic(
    `${scan.entries} entries, scan ${Math.round(middle - start)} ms, full preview ${Math.round(end - middle)} ms`
  )
  assert.equal(scan.status, "complete")
  assert.equal(scan.entries - before.entries, 2 + 512 * 2)
  assert.equal(preview.status, "complete")
  assert.deepEqual(
    preview.applications.map((app) => app.directory),
    ["."]
  )
})

test("missing runtimes leave a reviewable preview without executing project code", async (t) => {
  const rootPath = await createTemporaryProjectDirectory("Offline workspace ")
  t.after(() => rm(rootPath, { recursive: true, force: true }))
  const marker = path.join(rootPath, "executed.txt")
  await writeFile(
    path.join(rootPath, "next.config.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "executed")`
  )
  await writeFile(
    path.join(rootPath, "package.json"),
    JSON.stringify({
      dependencies: { next: "16" },
      scripts: { dev: "next dev", postinstall: "node next.config.js" },
    })
  )
  await writeFile(path.join(rootPath, ".tool-versions"), "nodejs 22")
  const original = process.env.PATH
  try {
    process.env.PATH = rootPath
    const preview = await planWorkspace({ rootPath })
    const [app] = preview.applications
    assert.equal(preview.status, "complete")
    assert.equal(app.suggestions.length, 1)
    assert.equal(
      app.environment?.tools.find((tool) => tool.name === "node")?.state,
      "missing"
    )
    await assert.rejects(access(marker), { code: "ENOENT" })
  } finally {
    if (original === undefined) delete process.env.PATH
    else process.env.PATH = original
  }
})
