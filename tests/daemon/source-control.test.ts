import test from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { mkdir, rm, writeFile, readFile } from "node:fs/promises"
import { Hono } from "hono"
import { openSqliteFixture } from "../persistence/sqlite-fixture.ts"
import { createTemporaryProjectDirectory } from "./project-fixture.ts"
import { registerSourceControl } from "../../daemon/src/routes/source-control.ts"
import { ProcessManager } from "../../daemon/src/process/manager.ts"
import { sourceResponseSchema } from "../../lib/contracts/source-control.ts"
import { handleProjectGateway } from "../../lib/daemon/project-gateway.ts"
import {
  gitExecutable,
  readRepository,
} from "../../daemon/src/services/source-control.ts"

test("project source control verifies working trees and switches only reviewed clean local branches", async (t) => {
  const db = await openSqliteFixture(t)
  const root = await createTemporaryProjectDirectory("Git 金 ")
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args: string[]) =>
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
        cwd: root,
        stdio: "pipe",
        env: {
          NODE_ENV: "test",
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: root,
          TEMP: root,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "NUL",
        },
      }
    )
  git("init", "-q", "--template=", "-b", "main", ".")
  const api = path.join(root, "api")
  await mkdir(api)
  await writeFile(path.join(api, "package.json"), "{}")
  await writeFile(path.join(root, ".gitignore"), "ignored.txt\n")
  git("add", ".")
  git("commit", "-qm", "initial")
  git("branch", "feature/api")
  git("switch", "-q", "-c", "collision")
  const ignored = path.join(root, "ignored.txt")
  await writeFile(ignored, "tracked on collision branch")
  git("add", "-f", "ignored.txt")
  git("commit", "-qm", "track ignored path")
  git("switch", "-q", "main")
  git("remote", "add", "origin", "https://private-value@example.invalid/repo")
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  git("branch", "--set-upstream-to=origin/main", "main")
  git("commit", "--allow-empty", "-qm", "next")
  const project = await db.project.create({
    data: {
      name: "Test",
      rootPath: api,
      normalizedRootPath: api.toLowerCase(),
      services: {
        create: [
          {
            name: "Service",
            category: "CUSTOM",
            executable: "node",
            workingDirectory: api,
          },
        ],
      },
    },
    include: { services: true },
  })
  const projectId = project.id
  const app = new Hono()
  const manager = new ProcessManager()
  let running: string[] = []
  let installed = true
  registerSourceControl(
    app,
    { withBranchSwitch: (fn) => manager.withBranchSwitch(() => fn(running)) },
    async (signal) => (installed ? gitExecutable(signal) : null)
  )
  const post = (body: unknown, csrf = "1") =>
    handleProjectGateway(
      new Request("http://127.0.0.1:7700/api/source-control", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:7700",
          Origin: "http://127.0.0.1:7700",
          "X-DevStation-CSRF": csrf,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      { kind: "source-control" },
      {
        DAEMON_HOST: "127.0.0.1",
        DAEMON_PORT: "7701",
        DAEMON_URL: "http://127.0.0.1:7701",
        DAEMON_AUTH_TOKEN: "b".repeat(43),
      },
      async (url, init) => app.request(String(url), init)
    )
  const query = { action: "status", projectId, refresh: true }
  const status = async () =>
    sourceResponseSchema.parse(await (await post(query)).json()).data
  assert.equal((await post(query, "")).status, 403)
  const exe = await gitExecutable(new AbortController().signal)
  assert.ok(exe)
  const repo = await readRepository(exe, root, new AbortController().signal)
  assert.equal(repo.branch, "main")
  assert.equal(repo.ahead, 1)
  assert.equal(repo.behind, 0)
  assert.equal(repo.upstream, "origin/main")
  assert.deepEqual(repo.remote, ["origin/main"])
  const initial = await status()
  assert.doesNotMatch(JSON.stringify(initial), /private-value/)
  assert.equal(initial.repositories[0].services[0].name, "Service")
  assert.deepEqual(initial.repositories[0].applications, ["."])
  const change = {
    action: "switch",
    projectId,
    repository: repo.id,
    revision: repo.revision,
    target: "feature/api",
    confirmed: true,
  }
  assert.equal((await post({ ...change, confirmed: false })).status, 400)
  assert.equal(
    (await post({ ...change, target: "--discard-changes" })).status,
    400
  )
  assert.equal((await post({ ...change, root })).status, 400)
  const rejected = async (body: unknown, code: string) => {
    const response = await post(body)
    assert.equal(response.status, 409)
    assert.equal((await response.json()).error.code, code)
  }
  await rejected({ ...change, target: "origin/main" }, "GIT_STALE")
  await writeFile(ignored, "local configuration")
  await rejected({ ...change, target: "collision" }, "GIT_FAILED")
  assert.equal(await readFile(ignored, "utf8"), "local configuration")
  assert.equal(git("branch", "--show-current").toString().trim(), "main")
  const operation = path.join(root, ".git", "BISECT_START")
  await writeFile(operation, "main")
  const busy = (await status()).repositories[0]
  assert.equal(busy.busy, true)
  await rejected({ ...change, revision: busy.revision }, "GIT_BUSY")
  await rm(operation)
  running = [project.services[0].id]
  await rejected(change, "GIT_ACTIVE")
  running = []
  const untracked = path.join(root, "scratch")
  await writeFile(untracked, "preserved")
  assert.equal((await status()).repositories[0].untracked, true)
  await rejected(change, "GIT_STALE")
  assert.equal(await readFile(untracked, "utf8"), "preserved")
  await rm(untracked)
  await writeFile(path.join(api, "package.json"), "edited")
  const dirty = (await status()).repositories[0]
  assert.equal(dirty.dirty, true)
  await rejected({ ...change, revision: dirty.revision }, "GIT_DIRTY")
  await writeFile(path.join(api, "package.json"), "{}")
  const switched = await post(change)
  assert.equal(switched.status, 200)
  assert.equal(
    sourceResponseSchema.parse(await switched.json()).data.repositories[0]
      .branch,
    "feature/api"
  )
  await rejected(change, "GIT_STALE")
  git("switch", "--detach", "HEAD")
  assert.equal((await status()).repositories[0].branch, null)
  git("init", "-q", "--template=", "-b", "nested", "api/child")
  git("-C", "api/child", "commit", "--allow-empty", "-qm", "nested")
  const child = path.join(api, "child")
  await writeFile(path.join(child, "go.mod"), "module fixture")
  await db.service.create({
    data: {
      name: "Child",
      projectId,
      workingDirectory: child,
      category: "CUSTOM",
      executable: "node",
    },
  })
  const nested = await status()
  assert.equal(nested.repositories.length, 2)
  assert.deepEqual(
    nested.repositories.map((r) => r.services.map((s) => s.name)),
    [["Service"], ["Child"]]
  )
  assert.equal(nested.repositories[1].branch, "nested")
  git("add", "api/child")
  git("commit", "-qm", "register submodule")
  assert.equal((await status()).repositories[1].kind, "submodule")
  git("config", "filter.fixture.clean", "unused")
  const partial = await status()
  assert.equal(partial.partial, true)
  assert.equal(partial.repositories.length, 1)
  await rejected(change, "GIT_PARTIAL")
  installed = false
  assert.equal((await status()).available, false)
  await rejected(change, "GIT_UNAVAILABLE")
  await manager.withBranchSwitch(async () => {
    await assert.rejects(manager.start(projectId, project.services[0].id), {
      code: "SERVICE_BUSY",
    })
    await assert.rejects(
      manager.withBranchSwitch(async () => {}),
      { code: "SERVICE_BUSY" }
    )
  })
})
