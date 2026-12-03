import "dotenv/config"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import test from "node:test"

import { createDaemonApp } from "../../daemon/src/app.ts"
import { validateDaemonEnvironment } from "../../daemon/src/config/environment.ts"
import { ProcessManager } from "../../daemon/src/process/manager.ts"
import {
  disconnectDatabaseClient,
  getDatabaseClient,
} from "../../lib/persistence/client.ts"
import { validateDatabaseUrl } from "../../lib/persistence/environment.ts"
import { updateService } from "../../lib/persistence/services.ts"

async function eventually<T>(
  read: () => T | Promise<T>,
  timeout = 8_000
): Promise<NonNullable<T>> {
  const deadline = performance.now() + timeout
  do {
    const result = await read()
    if (result) return result
    await delay(20)
  } while (performance.now() < deadline)
  throw new Error("Fixture state did not arrive.")
}

test(
  "authenticated operations admit preparation and preserve configuration and restart protections",
  { timeout: 30_000 },
  async (context) => {
    Reflect.set(process.env, "NODE_ENV", "test")
    process.env.DATABASE_URL = validateDatabaseUrl(
      process.env.TEST_DATABASE_URL,
      "devstation_test"
    )
    const database = getDatabaseClient()
    const root = await mkdtemp(join(tmpdir(), "devstation-pre-command-test-"))
    const config = validateDaemonEnvironment({
      DAEMON_URL: "http://127.0.0.1:7701",
      DAEMON_AUTH_TOKEN: "p".repeat(43),
    })
    const processes = new ProcessManager()
    const app = createDaemonApp(config, { processManager: processes })
    const request = async (path: string, method = "POST", body?: object) =>
      app.request(new URL(path, config.url), {
        method,
        headers: {
          Host: config.expectedHost,
          Authorization: "Bearer " + config.authToken,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      })
    let projectId: string | undefined
    try {
      const project = await request("/projects", "POST", {
        name: "Pre-command lifecycle fixture",
        rootPath: root,
      })
      assert.equal(project.status, 201)
      const owner: string = (await project.json()).data.id
      projectId = owner
      const projectRoute = "/projects/" + owner
      const preCommands = [
        { executable: process.execPath, arguments: ["-e", "process.exit(37)"] },
      ]
      async function create(name: string, fails = false) {
        const response = await request(projectRoute + "/services", "POST", {
          name,
          category: "CUSTOM",
          workingDirectory: root,
          executable: process.execPath,
          arguments: ["-e", "setInterval(() => {}, 1000)"],
          ...(fails ? { preCommands } : {}),
        })
        assert.equal(response.status, 201)
        return (await response.json()).data.id as string
      }
      const failing = await create("Failing", true)
      const normal = await create("Normal")
      const route = (id: string) => projectRoute + "/services/" + id
      const failed = (id: string) =>
        eventually(() => {
          const entry = processes.registry.get(id)
          return entry?.status === "FAILED" ? entry : undefined
        })
      const initial = await request(route(failing) + "/start")
      assert.equal(initial.status, 200)
      assert.equal((await initial.json()).data.status, "PREPARING")
      const initialFailure = await failed(failing)
      assert.equal(initialFailure.exitCode, 37)
      assert.equal(initialFailure.pid, null)
      assert.ok(processes.logs.snapshot(owner, failing).execution?.completedAt)

      const bulk = await request(projectRoute + "/start")
      assert.equal(bulk.status, 200)
      const results = (await bulk.json()).data.results
      assert.equal(
        results.find(
          ({ serviceId }: { serviceId: string }) => serviceId === failing
        ).runtime.status,
        "PREPARING"
      )
      assert.equal(
        results.find(
          ({ serviceId }: { serviceId: string }) => serviceId === normal
        ).runtime.status,
        "RUNNING"
      )
      await failed(failing)

      const rejectedEdit = await request(route(normal), "PATCH", {
        preCommands,
      })
      assert.equal(rejectedEdit.status, 409)
      const rejectedRemove = await request(route(normal), "DELETE")
      assert.equal(rejectedRemove.status, 409)
      // Simulate a stored configuration change outside this daemon's lifecycle lock.
      await updateService(
        owner,
        normal,
        {
          preCommands: [
            { executable: "devstation-fixture-absent.exe", arguments: [] },
          ],
        },
        database
      )
      const execution = processes.registry.get(normal)?.executionId
      const invalidRestart = await request(route(normal) + "/restart")
      assert.equal(invalidRestart.status, 400)
      assert.equal(
        (await invalidRestart.json()).error.code,
        "EXECUTABLE_NOT_FOUND"
      )
      assert.ok(execution)
      assert.equal(processes.registry.get(normal)?.executionId, execution)
      assert.equal(processes.registry.get(normal)?.status, "RUNNING")
      assert.equal((await request(route(normal) + "/stop")).status, 200)

      assert.equal(
        (await request(route(failing), "PATCH", { preCommands: [] })).status,
        200
      )
      assert.equal((await request(route(failing) + "/start")).status, 200)
      assert.equal((await request(route(failing) + "/stop")).status, 200)

      const racing = await create("Concurrent")
      let enter!: () => void
      let release!: () => void
      const entered = new Promise<void>((resolve) => {
        enter = resolve
      })
      const resume = new Promise<void>((resolve) => {
        release = resolve
      })
      const edit = processes.withConfigurationMutation(
        owner,
        racing,
        async () => {
          enter()
          await resume
          await updateService(owner, racing, { preCommands }, database)
        }
      )
      await entered
      let markQueued!: () => void
      const queued = new Promise<void>((resolve) => {
        markQueued = resolve
      })
      const start = processes.start.bind(processes)
      context.mock.method(
        processes,
        "start",
        (...args: Parameters<typeof start>) => {
          const operation = start(...args)
          markQueued()
          return operation
        }
      )
      const startup = request(route(racing) + "/start")
      const joinedLifecycleQueue = await Promise.race([
        queued.then(() => true),
        startup.then(() => false),
      ])
      release()
      await edit
      assert.equal(joinedLifecycleQueue, true)
      const admittedAfterEdit = await startup
      assert.equal(admittedAfterEdit.status, 200)
      assert.equal((await admittedAfterEdit.json()).data.status, "PREPARING")
      assert.equal((await failed(racing)).exitCode, 37)
    } finally {
      try {
        await processes.shutdown()
        if (projectId)
          await database.project.delete({ where: { id: projectId } })
      } finally {
        await disconnectDatabaseClient()
        await rm(root, { recursive: true, force: true })
      }
    }
  }
)
