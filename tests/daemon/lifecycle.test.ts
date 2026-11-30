import assert from "node:assert/strict"
import { test } from "node:test"

import { createDaemonApp } from "../../daemon/src/app.js"
import type { DaemonConfig } from "../../daemon/src/config/environment.js"
import { DatabaseShutdownTimeout, DaemonStartupError, startDaemon } from "../../daemon/src/lifecycle/server.js"
import { createDatabaseReadinessCheck } from "../../daemon/src/services/readiness.ts"

const TOKEN = "a".repeat(43)

function config(port = 0): DaemonConfig {
  return {
    host: "127.0.0.1",
    port,
    authToken: TOKEN,
    url: new URL(`http://127.0.0.1:${port || 80}`),
    expectedHost: `127.0.0.1:${port}`,
    requestTimeoutMs: 250,
    databaseTimeoutMs: 50,
  }
}

function app(daemonConfig: DaemonConfig) {
  return createDaemonApp(daemonConfig, {
    checkReadiness: async () => ({ ready: true, latencyMs: 1 }),
  })
}

test("starts on an isolated loopback port and shuts down", async () => {
  const daemonConfig = config()
  const controller = await startDaemon(daemonConfig, app(daemonConfig))
  assert.equal(controller.address.address, "127.0.0.1")
  assert.ok(controller.address.port > 0)
  await controller.shutdown()
})

test("reports port conflicts without terminating the process", async () => {
  const firstConfig = config()
  const first = await startDaemon(firstConfig, app(firstConfig))
  const conflictingConfig = config(first.address.port)

  await assert.rejects(
    startDaemon(conflictingConfig, app(conflictingConfig)),
    (error: unknown) => error instanceof DaemonStartupError && error.code === "EADDRINUSE"
  )
  await first.shutdown()
})

test("shutdown releases database resources", async () => {
  let disconnectCount = 0
  const daemonConfig = config()
  const controller = await startDaemon(daemonConfig, app(daemonConfig), {
    disconnectDatabase: async () => {
      disconnectCount += 1
    },
  })

  await controller.shutdown()
  assert.equal(disconnectCount, 1)
})

test("shutdown attempts database cleanup after process cleanup and bounds a stalled driver", async () => {
  const daemonConfig = { ...config(), requestTimeoutMs: 25 }
  const cleanup = Promise.withResolvers<void>()
  const events: string[] = []
  const controller = await startDaemon(daemonConfig, app(daemonConfig), {
    beginShutdown: () => { events.push("admission closed") },
    shutdownProcesses: async () => { events.push("processes stopped") },
    disconnectDatabase: () => {
      events.push("disconnect attempted")
      return cleanup.promise
    },
  })
  try {
    await assert.rejects(controller.shutdown(), DatabaseShutdownTimeout)
    assert.deepEqual(events, ["admission closed", "processes stopped", "disconnect attempted"])
  } finally { cleanup.resolve() }
})

test("repeated shutdown calls share one safe cleanup", async () => {
  let disconnectCount = 0
  const daemonConfig = config()
  const controller = await startDaemon(daemonConfig, app(daemonConfig), {
    disconnectDatabase: async () => {
      disconnectCount += 1
    },
  })

  const first = controller.shutdown()
  const second = controller.shutdown()
  assert.strictEqual(first, second)
  await Promise.all([first, second])
  assert.equal(disconnectCount, 1)
})

test("shutdown reaches database cleanup after a readiness timeout", async () => {
  const pending = Promise.withResolvers<void>()
  const checkReadiness = createDatabaseReadinessCheck(() => pending.promise, 15)
  const daemonConfig = config()
  let disconnected = false
  const controller = await startDaemon(
    daemonConfig,
    createDaemonApp(daemonConfig, { checkReadiness }),
    {
      disconnectDatabase: async () => {
        disconnected = true
        pending.resolve()
      },
    }
  )

  try {
    assert.equal((await checkReadiness()).reason, "timeout")
    await controller.shutdown()
    assert.equal(controller.server.listening, false)
    assert.equal(disconnected, true)
  } finally {
    pending.resolve()
    await controller.shutdown()
  }
})
