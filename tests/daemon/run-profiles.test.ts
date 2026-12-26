import assert from "node:assert/strict"
import test from "node:test"
import path from "node:path"
import { createServer } from "node:net"
import { setTimeout as delay } from "node:timers/promises"
import { randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdir, rm, writeFile, readFile } from "node:fs/promises"
import { Hono } from "hono"
import { openSqliteFixture } from "../persistence/sqlite-fixture.ts"
import { createTemporaryProjectDirectory } from "./project-fixture.ts"
import { registerProfiles } from "../../daemon/src/routes/run-profiles.ts"
import { ProcessManager } from "../../daemon/src/process/manager.ts"
import {
  gitExecutable,
  readRepository,
} from "../../daemon/src/services/source-control.ts"
import { handleProjectGateway } from "../../lib/daemon/project-gateway.ts"
import { profileResponse, type Step } from "../../lib/contracts/run-profiles.ts"

async function freePort() {
  const server = createServer()
  await new Promise<void>((resolve, reject) =>
    server.on("error", reject).listen(0, "127.0.0.1", resolve)
  )
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return address.port
}

test("saved run profiles coordinate independent branches, readiness, dependency order and execution-only overrides", async (t) => {
  const db = await openSqliteFixture(t)
  const root = await createTemporaryProjectDirectory("Profiles 金 ")
  t.after(() => rm(root, { force: true, recursive: true }))
  const directories = ["api", "web"].map((name) => path.join(root, name))
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "core.hooksPath=NUL",
        ...args,
      ],
      {
        cwd,
        stdio: "pipe",
        env: {
          NODE_ENV: "test",
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "NUL",
        },
      }
    )
      .toString()
      .trim()
  for (const dir of directories) {
    await mkdir(dir)
    git(dir, "init", "--template=", "-b", "main")
    git(dir, "commit", "--allow-empty", "-qm", "fixture")
    git(dir, "branch", "review")
  }
  const project = await db.project.create({
    data: {
      name: "Fixture",
      rootPath: root,
      normalizedRootPath: root.toLowerCase(),
    },
  })
  const projectId = project.id
  const ids = [randomUUID(), randomUUID(), randomUUID()]
  for (const [i, id] of ids.entries())
    await db.service.create({
      data: {
        projectId,
        id,
        name: "Service " + i,
        category: "CUSTOM",
        workingDirectory: directories[i % 2],
        executable: process.execPath,
        arguments: ["-e", "setInterval(()=>{},1000)"],
        ...(i === 0
          ? {
              configuredPort: 1234,
              portStrategy: "ENVIRONMENT_VARIABLE",
              portEnvironmentVariable: "FIXTURE_PORT",
            }
          : {}),
      },
    })
  const manager = new ProcessManager()
  t.after(async () => {
    await manager.shutdown()
  })
  const app = new Hono()
  registerProfiles(app, manager)
  const post = (body: object, csrf = "1") =>
    handleProjectGateway(
      new Request("http://127.0.0.1:7700/api/run-profiles", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:7700",
          Origin: "http://127.0.0.1:7700",
          "X-DevStation-CSRF": csrf,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ projectId, ...body }),
      }),
      { kind: "run-profiles" },
      {
        DAEMON_HOST: "127.0.0.1",
        DAEMON_PORT: "7701",
        DAEMON_URL: "http://127.0.0.1:7701",
        DAEMON_AUTH_TOKEN: "b".repeat(43),
      },
      async (url, init) => app.request(String(url), init)
    )
  const ok = async (body: object) =>
    profileResponse.parse(await (await post(body)).json()).data
  const signal = new AbortController().signal
  const exe = await gitExecutable(signal)
  assert.ok(exe)
  const repos = await Promise.all(
    directories.map((d) => readRepository(exe, d, signal))
  )
  const branches = repos.map((r) => ({ repository: r.id, target: "review" }))
  const port = await freePort()
  const steps: Step[] = ids.slice(0, 2).map((serviceId, i) => ({
    serviceId,
    dependsOn: i ? [ids[0]] : [],
    environment: i ? "DEVELOPMENT" : "TESTING",
    port: i ? null : port,
    healthCheck: !i,
    command: i
      ? null
      : {
          executable: process.execPath,
          arguments: [
            "-e",
            "require('node:net').createServer().listen(Number(process.env.FIXTURE_PORT),'127.0.0.1')",
          ],
        },
  }))
  const create = {
    action: "create",
    name: "Review",
    configuration: { branches, steps },
  }
  assert.equal((await post(create, "")).status, 403)
  assert.equal(
    (
      await post({
        ...create,
        configuration: { steps: [...steps].reverse(), branches },
      })
    ).status,
    400
  )
  assert.equal(
    (
      await post({
        ...create,
        configuration: {
          steps,
          branches: [...branches, { ...branches[0], target: "main" }],
        },
      })
    ).status,
    400
  )
  assert.equal(
    (
      await post({
        ...create,
        configuration: {
          steps: [{ ...steps[0], serviceId: randomUUID() }],
          branches,
        },
      })
    ).status,
    409
  )
  const saved = (await ok(create)).profiles[0]
  assert.equal((await post({ ...create, name: " review " })).status, 409)
  assert.deepEqual((await ok({ action: "list" })).profiles, [saved])
  const review = repos.map((r) => ({
    repository: r.id,
    revision: r.revision,
    confirmSwitch: true,
  }))
  const run = { action: "run", id: saved.id, revision: saved.revision, review }
  assert.match(
    (
      await ok({
        ...run,
        review: review.map((r) => ({ ...r, confirmSwitch: false })),
      })
    ).failure!.message,
    /Confirm/
  )
  const scratch = path.join(directories[1], "scratch")
  await writeFile(scratch, "keep")
  assert.ok((await ok(run)).failure)
  assert.equal(git(directories[0], "branch", "--show-current"), "main")
  assert.equal(await readFile(scratch, "utf8"), "keep")
  await rm(scratch)
  await manager.start(projectId, ids[2])
  assert.match((await ok(run)).failure!.message, /Stop affected/)
  await manager.stop(projectId, ids[2])
  const launched = await ok(run)
  assert.equal(launched.failure, null)
  assert.deepEqual(launched.started, ids.slice(0, 2))
  assert.deepEqual(
    launched.switched,
    branches.map((b) => b.repository)
  )
  for (const dir of directories)
    assert.equal(git(dir, "branch", "--show-current"), "review")
  const runtime = await manager.getRuntime(projectId, ids[0])
  assert.equal(runtime.launchEnvironment, "TESTING")
  assert.equal(runtime.configuredPort, port)
  assert.equal((await manager.getRuntime(projectId, ids[2])).status, "STOPPED")
  assert.equal(
    (await db.service.findUniqueOrThrow({ where: { id: ids[0] } }))
      .configuredPort,
    1234
  )
  for (const id of launched.started) await manager.stop(projectId, id)
  const updated = (
    await ok({
      ...create,
      action: "update",
      id: saved.id,
      revision: saved.revision,
      configuration: {
        branches: [],
        steps: [
          {
            ...steps[0],
            healthCheck: false,
            command: {
              executable: "missing-local-station-fixture-executable",
              arguments: [],
            },
          },
          steps[1],
        ],
      },
    })
  ).profiles[0]
  assert.equal(
    (await post({ ...run, action: "delete", review: undefined })).status,
    409
  )
  const failed = await ok({ ...run, revision: updated.revision, review: [] })
  assert.equal(failed.failure?.serviceId, ids[0])
  assert.deepEqual(failed.started, [])
  assert.equal((await manager.getRuntime(projectId, ids[1])).status, "STOPPED")
  await manager.start(projectId, ids[1])
  await manager.stop(projectId, ids[1])
  const waiting = (
    await ok({
      ...create,
      action: "update",
      id: saved.id,
      revision: updated.revision,
      configuration: {
        branches: [],
        steps: [{ ...steps[0], command: null }, steps[1]],
      },
    })
  ).profiles[0]
  const pending = ok({ ...run, revision: waiting.revision, review: [] })
  const deadline = Date.now() + 10000
  while ((await manager.getRuntime(projectId, ids[0])).status !== "RUNNING") {
    assert.ok(Date.now() < deadline, "first profile service did not start")
    await delay(50)
  }
  assert.equal(
    (await post({ ...run, revision: waiting.revision, review: [] })).status,
    409
  )
  await manager.operateProject(projectId, "stop")
  const cancelled = await pending
  assert.ok(cancelled.failure)
  assert.deepEqual(cancelled.started, [ids[0]])
  assert.equal((await manager.getRuntime(projectId, ids[1])).status, "STOPPED")
  assert.deepEqual(
    (await ok({ action: "delete", id: waiting.id, revision: waiting.revision }))
      .profiles,
    []
  )
})
