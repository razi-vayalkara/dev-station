import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { Hono } from "hono"
import { registerWorkspaceRoutes } from "../../daemon/src/routes/workspace-import.ts"
import { handleProjectGateway } from "../../lib/daemon/project-gateway.ts"
import { workspacePreviewResponseSchema } from "../../lib/contracts/workspace-import.ts"
import { projectResponseSchema } from "../../lib/contracts/projects.ts"
import { createTemporaryProjectDirectory } from "./project-fixture.ts"
import { openSqliteFixture } from "../persistence/sqlite-fixture.ts"

test("reviewed import rejects stale, forged and escaping selections and commits once", async (t) => {
  const db = await openSqliteFixture(t)
  const rootPath = await createTemporaryProjectDirectory("Review 金 ")
  t.after(() => rm(rootPath, { recursive: true, force: true }))
  const api = path.join(rootPath, "api")
  await mkdir(api)
  const file = path.join(api, "package.json")
  await writeFile(file, JSON.stringify({ scripts: { dev: "node server.js" } }))
  const app = new Hono()
  registerWorkspaceRoutes(app)
  const env = {
    DAEMON_HOST: "127.0.0.1",
    DAEMON_PORT: "7701",
    DAEMON_URL: "http://127.0.0.1:7701",
    DAEMON_AUTH_TOKEN: "b".repeat(43),
  }
  const post = (
    kind: "workspace-scan" | "workspace-import",
    body: unknown,
    csrf = "1"
  ) =>
    handleProjectGateway(
      new Request("http://127.0.0.1:7700/api/" + kind + "s", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:7700",
          Origin: "http://127.0.0.1:7700",
          "X-DevStation-CSRF": csrf,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      { kind },
      env,
      async (url, init) => app.request(String(url), init)
    )
  assert.equal((await post("workspace-scan", { rootPath }, "")).status, 403)
  const scan = async () =>
    workspacePreviewResponseSchema.parse(
      await (await post("workspace-scan", { rootPath })).json()
    ).data
  const preview = await scan()
  const appInfo = preview.applications[0]
  const service = appInfo.suggestions[0]
  const configuration = {
    ...service.configuration,
    name: "Server",
    configuredPort: 8123,
    arguments: ["run", "custom"],
  }
  const input = {
    project: { name: "Example", rootPath },
    scanId: preview.scanId,
    revision: preview.revision,
    requestId: randomUUID(),
    applications: [
      {
        applicationId: appInfo.id,
        services: [{ suggestionId: service.id, configuration }],
      },
    ],
    manualServices: [
      { ...configuration, name: "Worker", workingDirectory: rootPath },
    ],
  }
  const save = (data: unknown) => post("workspace-import", data)
  assert.equal(
    (
      await save({
        ...input,
        applications: [{ applicationId: randomUUID(), services: [] }],
      })
    ).status,
    409
  )
  assert.equal(
    (
      await save({
        ...input,
        manualServices: [
          {
            ...configuration,
            name: "Outside",
            workingDirectory: path.dirname(rootPath),
          },
        ],
      })
    ).status,
    400
  )
  await writeFile(file, JSON.stringify({ scripts: { dev: "node changed.js" } }))
  assert.equal((await save(input)).status, 409)
  assert.equal(await db.project.count(), 0)
  await writeFile(file, JSON.stringify({ scripts: { dev: "node server.js" } }))
  await db.$executeRawUnsafe(
    "CREATE TRIGGER reject_import BEFORE INSERT ON WorkspaceImport BEGIN SELECT RAISE(ABORT, 'fixture'); END"
  )
  assert.equal((await save(input)).status, 503)
  assert.equal(await db.project.count(), 0)
  assert.equal(await db.service.count(), 0)
  await db.$executeRawUnsafe("DROP TRIGGER reject_import")
  const result = projectResponseSchema.parse(
    await (await save(input)).json()
  ).data
  assert.equal(result.serviceCount, 2)
  assert.equal(
    projectResponseSchema.parse(await (await save(input)).json()).data.id,
    result.id
  )
  assert.equal((await save({ ...input, requestId: randomUUID() })).status, 409)
  assert.equal((await save({ ...input, manualServices: [] })).status, 409)
  assert.equal(await db.service.count(), 2)
  const saved = await db.service.findFirstOrThrow({ where: { name: "Server" } })
  assert.equal(saved.configuredPort, 8123)
  assert.deepEqual(saved.arguments, ["run", "custom"])
  const receipt = await db.workspaceImport.findFirstOrThrow()
  assert.match(JSON.stringify(receipt.baseline), /run","dev/)
  assert.doesNotMatch(JSON.stringify(receipt.baseline), /server\.js/)
})
