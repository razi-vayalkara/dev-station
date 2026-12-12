import assert from "node:assert/strict"
import test from "node:test"
import { request as httpRequest } from "node:http"

import type { Service } from "../../lib/persistence/services.ts"
import { createDaemonApp } from "../../daemon/src/app.ts"
import type { DaemonConfig } from "../../daemon/src/config/environment.ts"
import { ProcessManager } from "../../daemon/src/process/manager.ts"
import { logSnapshotResponseSchema } from "../../lib/contracts/logs.ts"
import { LogAdmission } from "../../lib/log-admission.ts"
import { LogManager } from "../../daemon/src/logs/manager.ts"
import { serve } from "@hono/node-server"

const token = "a".repeat(43)
const projectId = "11111111-1111-4111-8111-111111111111"
const serviceId = "22222222-2222-4222-8222-222222222222"
const executionId = "33333333-3333-4333-8333-333333333333"
const config: DaemonConfig = {
  host: "127.0.0.1",
  port: 7701,
  authToken: token,
  url: new URL("http://127.0.0.1:7701"),
  expectedHost: "127.0.0.1:7701",
  requestTimeoutMs: 50,
  databaseTimeoutMs: 25,
  webPort: 7700,
}
const service: Service = {
  id: serviceId,
  projectId,
  name: "fixture",
  category: "CUSTOM",
  workingDirectory: "C:\\fixture",
  executable: "node",
  arguments: [],
  configuredPort: null,
  portStrategy: "MONITOR_ONLY",
  portEnvironmentVariable: null,
  portArguments: [],
  developmentRevision: 0,
  testingRevision: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
}

function setup(
  logAdmission = new LogAdmission(32, 4),
  logs = new LogManager(),
  requestTimeoutMs = config.requestTimeoutMs
) {
  const processes = new ProcessManager({
    getProject: async (id) =>
      id === projectId
        ? {
            id: projectId,
            name: "fixture",
            description: null,
            rootPath: "C:\\fixture",
            createdAt: new Date(),
            updatedAt: new Date(),
            _count: { services: 1 },
          }
        : null,
    getService: async (project, id) => {
      if (project !== projectId || id !== serviceId)
        throw new Error("not found")
      return service
    },
    listServices: async () => [service],
    logAdmission,
    logManager: logs,
  })
  const app = createDaemonApp(
    { ...config, requestTimeoutMs },
    {
      processManager: processes,
      checkReadiness: async () => ({ ready: true, latencyMs: 1 }),
    }
  )
  return { app, processes }
}

function headers(overrides: Record<string, string> = {}) {
  return {
    Host: config.expectedHost,
    Authorization: `Bearer ${token}`,
    ...overrides,
  }
}

const streamPath = `/projects/${projectId}/services/${serviceId}/logs/stream`

test("cancelled establishments settle without waiting for a stalled lookup or delaying lifecycle work", async () => {
  const { app, processes } = setup()
  const held = deferred()
  const entered = deferred()
  const runtime = await processes.getRuntime(projectId, serviceId)
  let lookups = 0
  processes.getRuntime = async () => {
    if (++lookups === 1) {
      entered.resolve()
      await held.promise
    }
    return runtime
  }
  const controllers = Array.from({ length: 3 }, () => new AbortController())
  let settled = 0
  const start = async (controller: AbortController) => {
    const response = await app.request(streamPath, {
      headers: headers(),
      signal: controller.signal,
    })
    await response.body?.cancel()
    settled++
  }
  const results = [start(controllers[0])]
  await entered.promise
  results.push(...controllers.slice(1).map(start))
  await new Promise(setImmediate)
  controllers.forEach((controller) => controller.abort())
  let stopped = false
  const lifecycle = processes.stop(projectId, serviceId).then(() => {
    stopped = true
  })
  try {
    await new Promise(setImmediate)
    assert.deepEqual(
      {
        settled,
        stopped,
        lookups,
        subscribers: processes.logs.subscriberCount(),
      },
      { settled: 3, stopped: true, lookups: 3, subscribers: 0 }
    )
  } finally {
    held.resolve()
    await Promise.all([...results, lifecycle])
    assert.equal(lookups, 3)
  }
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test("pre-aborted and busy service requests never run lookups or enter a lifecycle queue", async () => {
  const { app, processes } = setup()
  const release = deferred()
  const entered = deferred()
  const lifecycle = processes.withConfigurationMutation(
    projectId,
    serviceId,
    async () => {
      entered.resolve()
      await release.promise
    }
  )
  await entered.promise
  let lookups = 0
  const lookup = processes.getRuntime.bind(processes)
  processes.getRuntime = (...args) => {
    lookups++
    return lookup(...args)
  }
  try {
    assert.equal(
      (
        await app.request(streamPath, {
          headers: headers(),
          signal: AbortSignal.abort(),
        })
      ).status,
      408
    )
    assert.equal(
      (await app.request(streamPath, { headers: headers() })).status,
      503
    )
    assert.equal(lookups, 0)
    assert.deepEqual(processes.logAdmission.counts(), {
      pending: 0,
      services: 0,
    })
  } finally {
    release.resolve()
    await lifecycle
  }
})

test("timeout and cancellation churn retain an occupied lookup slot until actual settlement", async () => {
  const admission = new LogAdmission(2, 1)
  const { app, processes } = setup(admission)
  const held = deferred()
  const entered = deferred()
  const runtime = await processes.getRuntime(projectId, serviceId)
  let lookups = 0
  processes.getRuntime = async () => {
    lookups++
    entered.resolve()
    await held.promise
    return runtime
  }
  const first = app.request(streamPath, { headers: headers() })
  await entered.promise
  try {
    assert.equal((await first).status, 504)
    assert.deepEqual(admission.counts(), { pending: 1, services: 1 })
    for (let i = 0; i < 12; i++) {
      const path =
        i % 2
          ? streamPath
              .toUpperCase()
              .replace("/PROJECTS/", "/projects/")
              .replace("/SERVICES/", "/services/")
              .replace("/LOGS/STREAM", "/logs/stream")
          : streamPath
      assert.equal(
        (await app.request(path, { headers: headers() })).status,
        429
      )
    }
    assert.equal(lookups, 1)
  } finally {
    held.resolve()
    await new Promise(setImmediate)
  }
  assert.deepEqual(admission.counts(), { pending: 0, services: 0 })
  assert.equal(processes.logs.subscriberCount(), 0)
  const recovered = await app.request(streamPath, { headers: headers() })
  assert.equal(recovered.status, 200)
  await recovered.body!.cancel()
})

test("distinct service work is globally bounded and late lookup rejection releases capacity", async () => {
  const admission = new LogAdmission(2, 1)
  const caller = new AbortController()
  const held = deferred()
  const occupied = ["a", "b"].map((id) =>
    admission.run(id, caller.signal, 1_000, async () => {
      await held.promise
      throw new Error("late database rejection")
    })
  )
  await new Promise(setImmediate)
  caller.abort()
  await Promise.all(
    occupied.map((request) =>
      assert.rejects(request, { code: "LOG_REQUEST_CANCELLED" })
    )
  )
  assert.deepEqual(admission.counts(), { pending: 2, services: 2 })
  await assert.rejects(
    admission.run("c", new AbortController().signal, 1_000, async () =>
      assert.fail()
    ),
    {
      code: "LOG_ESTABLISHMENT_LIMIT",
    }
  )
  held.resolve()
  await new Promise(setImmediate)
  assert.deepEqual(admission.counts(), { pending: 0, services: 0 })
})

test("service removal invalidates late log lookups while an execution replacement uses current logs", async () => {
  const { app, processes } = setup()
  const original = processes.getRuntime.bind(processes)
  const runtime = await original(projectId, serviceId)
  let held = deferred()
  let entered = deferred()
  processes.getRuntime = async () => {
    entered.resolve()
    await held.promise
    return runtime
  }
  let request = app.request(streamPath, { headers: headers() })
  await entered.promise
  await processes.withConfigurationMutation(projectId, serviceId, async () => {
    processes.forgetServiceLogs(serviceId)
  })
  assert.equal((await request).status, 404)
  held.resolve()
  await new Promise(setImmediate)
  assert.equal(processes.logs.subscriberCount(), 0)

  held = deferred()
  entered = deferred()
  request = app.request(streamPath, { headers: headers() })
  await entered.promise
  processes.logs.startExecution(projectId, serviceId, executionId)
  held.resolve()
  const response = await request
  const reader = response.body!.getReader()
  assert.match(
    new TextDecoder().decode((await reader.read()).value),
    new RegExp(executionId)
  )
  await reader.cancel()
  assert.equal(processes.logs.subscriberCount(), 0)
})

test("subscriber capacity and cancellation at registration release admission exactly once", async () => {
  const logs = new LogManager({ limits: { maxSubscribers: 1 } })
  const { app, processes } = setup(new LogAdmission(4, 2), logs)
  const occupying = logs.subscribe(projectId, serviceId)
  assert.equal(
    (await app.request(streamPath, { headers: headers() })).status,
    429
  )
  assert.equal(processes.logAdmission.counts().pending, 0)
  occupying.close()
  const controller = new AbortController()
  const subscribe = logs.subscribe.bind(logs)
  logs.subscribe = (...args) => {
    const subscriber = subscribe(...args)
    controller.abort()
    return subscriber
  }
  assert.equal(
    (
      await app.request(streamPath, {
        headers: headers(),
        signal: controller.signal,
      })
    ).status,
    408
  )
  assert.deepEqual(processes.logAdmission.counts(), { pending: 0, services: 0 })
  assert.equal(logs.subscriberCount(), 0)
})

test("shutdown cancels pending requests and established subscribers without waiting for the lookup", async () => {
  const { app, processes } = setup()
  const live = await app.request(streamPath, { headers: headers() })
  const held = deferred()
  const entered = deferred()
  const runtime = await processes.getRuntime(projectId, serviceId)
  processes.getRuntime = async () => {
    entered.resolve()
    await held.promise
    return runtime
  }
  const pending = app.request(streamPath, { headers: headers() })
  await entered.promise
  try {
    await processes.shutdown()
    assert.equal((await pending).status, 503)
    assert.equal(
      (await app.request(streamPath, { headers: headers() })).status,
      503
    )
    assert.equal(processes.logAdmission.counts().pending, 1)
    assert.equal(processes.logs.subscriberCount(), 0)
  } finally {
    held.resolve()
    await live.body!.cancel()
    await new Promise(setImmediate)
  }
  assert.equal(processes.logAdmission.counts().pending, 0)
})

test(
  "real authenticated HTTP cancellation releases the request and bounds the outstanding lookup",
  { timeout: 6_000 },
  async () => {
    const { app, processes } = setup(
      new LogAdmission(2, 1),
      new LogManager(),
      5_000
    )
    const entered = deferred()
    const cancelled = deferred()
    const held = deferred()
    const runtime = await processes.getRuntime(projectId, serviceId)
    let cancellationCode: string | undefined
    processes.getRuntime = async (_project, _service, signal) => {
      signal!.addEventListener(
        "abort",
        () => {
          cancellationCode = signal!.reason.code
          cancelled.resolve()
        },
        { once: true }
      )
      entered.resolve()
      await held.promise
      return runtime
    }
    let port = 0
    const listening = deferred()
    const server = serve(
      { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
      (info) => {
        port = info.port
        listening.resolve()
      }
    )
    await listening.promise
    const client = httpRequest({
      hostname: "127.0.0.1",
      port,
      path: streamPath,
      headers: headers(),
    })
    const disconnected = deferred()
    client.on("error", () => disconnected.resolve())
    client.end()
    try {
      await bounded(entered.promise)
      client.destroy()
      await bounded(disconnected.promise)
      await bounded(cancelled.promise)
      assert.equal(cancellationCode, "LOG_REQUEST_CANCELLED")
      assert.equal(processes.logAdmission.counts().pending, 1)
      assert.equal(processes.logs.subscriberCount(), 0)
    } finally {
      client.destroy()
      held.resolve()
      await new Promise(setImmediate)
      processes.beginShutdown()
      if ("closeAllConnections" in server) server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
    }
    assert.equal(processes.logAdmission.counts().pending, 0)
  }
)

async function bounded(promise: Promise<void>) {
  const { setTimeout: delay } = await import("node:timers/promises")
  await Promise.race([
    promise,
    delay(2_000, undefined, { ref: false }).then(() => {
      throw new Error("Timed out waiting for the fixture.")
    }),
  ])
}

test("daemon log history requires credentials and preserves structured hostile-looking output", async () => {
  const { app, processes } = setup()
  processes.logs.startExecution(projectId, serviceId, executionId)
  processes.logs.ingest(
    serviceId,
    executionId,
    "stdout",
    Buffer.from("data: forged\n\n<script>alert(1)</script>\n")
  )
  const path = `/projects/${projectId}/services/${serviceId}/logs`
  assert.equal(
    (await app.request(path, { headers: { Host: config.expectedHost } }))
      .status,
    401
  )
  assert.equal(
    (
      await app.request(path, {
        headers: headers({ Origin: "http://127.0.0.1:7700" }),
      })
    ).status,
    403
  )
  const response = await app.request(path, { headers: headers() })
  assert.equal(response.status, 200)
  const parsed = logSnapshotResponseSchema.parse(await response.json())
  assert.ok(
    parsed.data.execution?.records.some((record) =>
      record.text.includes("data: forged")
    )
  )
  assert.ok(
    parsed.data.execution?.records.some((record) =>
      record.text.includes("<script>")
    )
  )
})

test("daemon stream is not cut off by the JSON timeout and cleans up on cancellation", async () => {
  const { app, processes } = setup()
  processes.logs.startExecution(projectId, serviceId, executionId)
  const response = await app.request(
    `/projects/${projectId}/services/${serviceId}/logs/stream`,
    { headers: headers() }
  )
  assert.equal(response.status, 200)
  assert.match(
    response.headers.get("content-type") ?? "",
    /^text\/event-stream/
  )
  const reader = response.body!.getReader()
  const first = await reader.read()
  assert.match(new TextDecoder().decode(first.value), /event: metadata/)
  const retained = await reader.read()
  assert.match(new TextDecoder().decode(retained.value), /Execution started/)
  await new Promise((resolve) =>
    setTimeout(resolve, config.requestTimeoutMs * 2)
  )
  processes.logs.ingest(
    serviceId,
    executionId,
    "stderr",
    Buffer.from("still live\n")
  )
  const second = await reader.read()
  const text = new TextDecoder().decode(second.value)
  assert.match(text, /event: record/)
  assert.match(text, /still live/)
  await reader.cancel()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(processes.logs.subscriberCount(), 0)
})
