import test from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile, rm } from "node:fs/promises"
import path from "node:path"
import { createTemporaryProjectDirectory } from "./project-fixture.ts"
import { incompatible } from "../../daemon/src/discovery/workspace-environment.ts"

test("version checks report only known mismatches", () => {
  assert.ok(incompatible("20.4.2", ">=22"))
  assert.ok(incompatible("20.4.2", "^18.1"))
  assert.equal(incompatible("20.4.2", "20"), false)
  assert.equal(incompatible("20.4.2", "18 || 20"), false)
})

test("workspace environment evidence omits secret values and identifies conflicting configured and default ports", async (t) => {
  const { planWorkspace } =
    await import("../../daemon/src/discovery/workspace-planner.ts")
  const rootPath = await createTemporaryProjectDirectory("Workspace evidence ")
  t.after(() => rm(rootPath, { recursive: true, force: true }))
  for (const dir of ["api", "web"]) {
    await mkdir(path.join(rootPath, dir))
    await writeFile(
      path.join(rootPath, dir, "package.json"),
      JSON.stringify({
        scripts: { dev: "next dev" },
        dependencies: { next: "16" },
      })
    )
  }
  const file = path.join(rootPath, "api", ".env")
  await writeFile(file, "PORT=3000\nAPI_KEY=private-value")
  await writeFile(
    path.join(rootPath, "api", ".env.example"),
    'DATABASE_URL=private-url\nMULTI="line\nSECRET_FRAGMENT=value\nend"'
  )
  await writeFile(path.join(rootPath, "api", ".nvmrc"), "999")
  const scan = () => planWorkspace({ rootPath })
  const preview = await scan()
  assert.equal(preview.status, "complete")
  assert.doesNotMatch(JSON.stringify(preview), /private-value|private-url/)
  const api = preview.applications.find(
    (a) => a.directory === "api"
  )!.environment!
  assert.deepEqual(api.keys, ["API_KEY", "DATABASE_URL", "MULTI", "PORT"])
  assert.equal(api.dependencies[0].state, "missing")
  assert.equal(api.ports[0].kind, "configured")
  assert.ok(api.ports[0].conflict)
  const web = preview.applications.find(
    (a) => a.directory === "web"
  )!.environment!
  assert.equal(web.ports[0].kind, "default")
  assert.ok(web.ports[0].conflict)
  await writeFile(file, "PORT=3000\nAPI_KEY=rotated")
  assert.equal((await scan()).revision, preview.revision)
  await writeFile(file, "PORT=3001\nAPI_KEY=rotated")
  assert.notEqual((await scan()).revision, preview.revision)
  await writeFile(
    path.join(rootPath, "api", "compose.yaml"),
    "services:\n  db:\n    image: postgres:17\n    ports:\n      - '127.0.0.1:5454:5432'\n    environment:\n      PASSWORD: private-compose"
  )
  const next = await scan()
  assert.doesNotMatch(JSON.stringify(next), /private-compose/)
  const env = next.applications.find((a) => a.directory === "api")!.environment!
  assert.deepEqual(env.infrastructure, ["postgres"])
  assert.ok(env.ports.some((p) => p.port === 5454))
})
