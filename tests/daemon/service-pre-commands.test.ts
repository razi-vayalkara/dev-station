import "dotenv/config"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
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

test(
  "authoritative pre-command guard covers authenticated Start, Restart, Start All and concurrent edits",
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
        name: "Pre-command guard fixture",
        rootPath: root,
      })
      assert.equal(project.status, 201)
      const owner: string = (await project.json()).data.id
      projectId = owner
      const projectRoute = "/projects/" + owner
      const preCommands = [
        { executable: process.execPath, arguments: ["-e", "process.exit(37)"] },
      ]
      async function create(name: string, blocked = false) {
        const response = await request(projectRoute + "/services", "POST", {
          name,
          category: "CUSTOM",
          workingDirectory: root,
          executable: process.execPath,
          arguments: ["-e", "setInterval(() => {}, 1000)"],
          ...(blocked ? { preCommands } : {}),
        })
        assert.equal(response.status, 201)
        return (await response.json()).data.id as string
      }
      const blocked = await create("Blocked", true)
      const normal = await create("Normal")
      const route = (id: string) => projectRoute + "/services/" + id
      for (const operation of ["start", "restart"]) {
        const response = await request(route(blocked) + "/" + operation)
        assert.equal(response.status, 409)
        assert.equal(
          (await response.json()).error.code,
          "PRE_COMMAND_EXECUTION_UNAVAILABLE"
        )
      }
      assert.equal(processes.registry.get(blocked), undefined)
      assert.equal(processes.logs.snapshot(owner, blocked).execution, null)
      const bulk = await request(projectRoute + "/start")
      assert.equal(bulk.status, 200)
      const results = (await bulk.json()).data.results
      assert.equal(
        results.find(
          ({ serviceId }: { serviceId: string }) => serviceId === blocked
        ).error.code,
        "PRE_COMMAND_EXECUTION_UNAVAILABLE"
      )
      assert.equal(
        results.find(
          ({ serviceId }: { serviceId: string }) => serviceId === normal
        ).runtime.status,
        "RUNNING"
      )

      assert.equal(processes.registry.get(blocked), undefined)
      const rejectedEdit = await request(route(normal), "PATCH", {
        preCommands,
      })
      assert.equal(rejectedEdit.status, 409)
      // Simulate pre-existing configuration changed outside this daemon's lifecycle lock.
      await updateService(owner, normal, { preCommands }, database)
      const execution = processes.registry.get(normal)?.executionId
      assert.equal((await request(route(normal) + "/restart")).status, 409)
      assert.ok(execution)
      assert.equal(processes.registry.get(normal)?.executionId, execution)
      assert.equal(processes.registry.get(normal)?.status, "RUNNING")
      assert.equal((await request(route(normal) + "/stop")).status, 200)

      assert.equal(
        (await request(route(blocked), "PATCH", { preCommands: [] })).status,
        200
      )
      assert.equal((await request(route(blocked) + "/start")).status, 200)
      assert.equal((await request(route(blocked) + "/stop")).status, 200)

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
      assert.equal((await startup).status, 409)
      assert.equal(processes.registry.get(racing), undefined)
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
