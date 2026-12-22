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
  await writeFile(
    file,
    JSON.stringify({ scripts: { dev: "node server.js", lint: "eslint ." } })
  )
  const app = new Hono()
  let launches = 0
  registerWorkspaceRoutes(app, {
    async create(input, signal, prepare) {
      const launch = await prepare!(process.env, signal!)
      assert.equal(launch.directory, api)
      assert.equal(launch.args.at(-1), "install")
      launches++
      return {
        id: randomUUID(),
        instanceId: randomUUID(),
        name: "Install dependencies",
        projectId: input.projectId!,
        startingDirectory: api,
        shell: "WINDOWS_POWERSHELL",
        status: "RUNNING",
        createdAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
        attached: false,
        dimensions: { columns: 80, rows: 24 },
        exit: null,
      }
    },
  })
  const env = {
    DAEMON_HOST: "127.0.0.1",
    DAEMON_PORT: "7701",
    DAEMON_URL: "http://127.0.0.1:7701",
    DAEMON_AUTH_TOKEN: "b".repeat(43),
  }
  const post = (
    kind: "workspace-scan" | "workspace-import" | "workspace-install",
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
  await writeFile(
    file,
    JSON.stringify({ scripts: { dev: "node server.js", lint: "eslint ." } })
  )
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
  const projectId = result.id
  const rescan = async () =>
    workspacePreviewResponseSchema.parse(
      await (await post("workspace-scan", { projectId })).json()
    ).data
  assert.deepEqual((await rescan()).rescan?.changes, [])
  const web = path.join(rootPath, "web")
  await mkdir(web)
  await mkdir(path.join(web, ".git"))
  await writeFile(
    path.join(web, "package.json"),
    JSON.stringify({ scripts: { dev: "vite" } })
  )
  await writeFile(
    file,
    JSON.stringify({
      scripts: {
        dev: "node changed.js",
        test: "node tests.js",
        lint: "eslint .",
        install: "node custom.js",
      },
    })
  )
  await writeFile(path.join(api, ".nvmrc"), "20")
  const current = await rescan()
  const changes = current.rescan!.changes.join("\n")
  assert.match(changes, /New repository/)
  assert.match(changes, /New application · web/)
  assert.match(changes, /New command · api · test/)
  assert.match(changes, /Command source changed · api · dev/)
  assert.doesNotMatch(changes, /Command source changed · api · lint/)
  assert.match(changes, /runtime evidence changed · api/)
  const apply = {
    projectId,
    scanId: current.scanId,
    revision: current.revision,
    baselineRevision: current.rescan!.revision,
    suggestions: current.rescan!.eligible,
  }
  assert.equal(apply.suggestions.length, 1)
  assert.equal(
    (await save({ ...apply, suggestions: [randomUUID()] })).status,
    409
  )
  assert.equal(await db.service.count(), 2)
  assert.equal((await save(apply)).status, 200)
  assert.equal((await save(apply)).status, 409)
  assert.equal(await db.service.count(), 3)
  assert.deepEqual(
    await db.service.findUnique({ where: { id: saved.id } }),
    saved
  )
  const now = await rescan()
  assert.deepEqual(now.rescan!.changes, [])
  const target = now.applications.find((a) => a.directory === "api")!
  const install = (commandId: string) =>
    post("workspace-install", {
      projectId,
      scanId: now.scanId,
      revision: now.revision,
      applicationId: target.id,
      commandId,
    })
  assert.equal(
    (await install(target.commands.find((c) => c.name === "install")!.id))
      .status,
    409
  )
  assert.equal(launches, 0)
  const suggested = target.commands.find(
    (c) => c.category === "suggested" && c.purpose === "install"
  )!
  assert.equal((await install(suggested.id)).status, 200)
  assert.equal(launches, 1)
  assert.equal((await install(suggested.id)).status, 409)
  await rm(web, { recursive: true })
  const removed = await rescan()
  assert.ok(removed.rescan!.changes.includes("No longer detected · web"))
  await db.service.update({
    where: { id: saved.id },
    data: { name: "Renamed manually" },
  })
  assert.equal(
    (
      await save({
        projectId,
        scanId: removed.scanId,
        revision: removed.revision,
        baselineRevision: removed.rescan!.revision,
        suggestions: [],
      })
    ).status,
    409
  )
  assert.equal(await db.service.count(), 3)
})
