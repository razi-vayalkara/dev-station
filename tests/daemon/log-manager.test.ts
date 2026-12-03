import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"

import { LogManager, LogManagerError, type LogLimits } from "../../daemon/src/logs/manager.ts"

const projectId = "11111111-1111-4111-8111-111111111111"
const serviceId = "22222222-2222-4222-8222-222222222222"
const executionId = "33333333-3333-4333-8333-333333333333"
const nextExecutionId = "44444444-4444-4444-8444-444444444444"
const daemonInstanceId = "55555555-5555-4555-8555-555555555555"

test("cursorless stream replays output captured after an empty snapshot", async () => {
  const logs = manager()
  assert.equal(logs.snapshot(projectId, serviceId).execution, null)
  logs.startExecution(projectId, serviceId, executionId)
  logs.ingest(serviceId, executionId, "stdout", Buffer.from("before subscription\n"))
  const subscriber = logs.subscribe(projectId, serviceId)
  try {
    logs.ingest(serviceId, executionId, "stdout", Buffer.from("after registration\n"))
    const reader = subscriber[Symbol.asyncIterator]()
    assert.equal((await reader.next()).value?.type, "metadata")
    const replay = (await reader.next()).value
    assert.equal(replay?.type === "record" && replay.record.sequence, 1)
    const startup = (await reader.next()).value
    assert.equal(startup?.type === "record" && startup.record.text, "before subscription\n")
    const live = (await reader.next()).value
    assert.equal(live?.type === "record" && live.record.text, "after registration\n")
  } finally { subscriber.close() }
})

test("aggregate eviction reclaims empty completed contexts across distinct services", () => {
  const logs = manager({ maxAggregateBytes: 800 })
  const serviceIds = Array.from({ length: 20 }, () => randomUUID())
  for (const id of serviceIds) {
    const execution = randomUUID()
    logs.startExecution(projectId, id, execution)
    logs.completeExecution(projectId, id, execution, "done")
  }
  assert.equal(logs.snapshot(projectId, serviceIds[0]).execution, null)
})

test("small histories and active decoder slots have independent global bounds", () => {
  const logs = manager({ maxCompletedContexts: 3, maxActiveContexts: 1, maxAggregateRecords: 10 })
  for (let index = 0; index < 30; index++) {
    const id = randomUUID()
    const execution = randomUUID()
    logs.startExecution(projectId, id, execution)
    logs.ingest(id, execution, "stdout", Buffer.from("final fragment"))
    logs.completeExecution(projectId, id, execution, "done")
  }
  assert.deepEqual(logs.resourceCounts(), { active: 0, completed: 3, services: 3, records: 9, decoders: 0 })
  logs.startExecution(projectId, serviceId, executionId)
  const denied = randomUUID()
  logs.startExecution(projectId, denied, nextExecutionId)
  assert.equal(logs.ingest(denied, nextExecutionId, "stdout", Buffer.from("drained by process manager")), false)
  assert.ok(logs.ingest(serviceId, executionId, "stdout", Buffer.from("still captured\n")))
  assert.equal(logs.resourceCounts().records, 10)
  assert.equal(logs.resourceCounts().decoders, 2)
  logs.shutdown()
  assert.deepEqual(logs.resourceCounts(), { active: 0, completed: 0, services: 0, records: 0, decoders: 0 })
})

test("eviction during replay accounts for missing records before live delivery", async () => {
  const logs = manager({ maxExecutionRecords: 3 })
  logs.startExecution(projectId, serviceId, executionId)
  logs.ingest(serviceId, executionId, "stdout", Buffer.from("two\nthree\n"))
  const subscription = logs.subscribe(projectId, serviceId)
  try {
    const reader = subscription[Symbol.asyncIterator]()
    assert.equal((await reader.next()).value?.type, "metadata")
    logs.ingest(serviceId, executionId, "stdout", Buffer.from("four\nfive\n"))
    assert.deepEqual((await reader.next()).value, { type: "gap", executionId, requestedSequence: 0, earliestSequence: 3 })
    for (const sequence of [3, 4, 5]) {
      const event = (await reader.next()).value
      assert.equal(event?.type === "record" && event.record.sequence, sequence)
    }
  } finally { subscription.close() }
})

test("a cursor ahead of its current execution is rejected", () => {
  const logs = manager()
  logs.startExecution(projectId, serviceId, executionId)
  assert.throws(() => logs.subscribe(projectId, serviceId, `${daemonInstanceId}.${executionId}.2`), { code: "INVALID_CURSOR" })
})

test("evicted execution releases its records and old cursors report unavailable history", async () => {
  const logs = manager({ maxCompletedContexts: 1 })
  logs.startExecution(projectId, serviceId, executionId)
  logs.completeExecution(projectId, serviceId, executionId, "done")
  const subscriber = logs.subscribe(projectId, serviceId)
  try {
    const reader = subscriber[Symbol.asyncIterator]()
    assert.equal((await reader.next()).value?.type, "metadata")
    const otherService = randomUUID()
    logs.startExecution(projectId, otherService, nextExecutionId)
    logs.completeExecution(projectId, otherService, nextExecutionId, "done")
    assert.deepEqual((await reader.next()).value, {
      type: "gap", executionId, requestedSequence: 0, earliestSequence: 3,
    })
    const reconnect = logs.subscribe(projectId, serviceId, `${daemonInstanceId}.${executionId}.2`)
    try {
      const reset = (await reconnect[Symbol.asyncIterator]().next()).value
      assert.ok(reset?.type === "reset" && reset.reason === "HISTORY_UNAVAILABLE")
    } finally { reconnect.close() }
    assert.equal(logs.resourceCounts().services, 1)
  } finally { subscriber.close() }
  assert.equal(logs.subscriberCount(), 0)
})

function manager(limits: Partial<LogLimits> = {}) {
  return new LogManager({ daemonInstanceId, limits })
}

function applicationRecords(logs: LogManager) {
  return logs.snapshot(projectId, serviceId).execution!.records.filter((record) => record.source !== "system")
}

test("log manager preserves split UTF-8, stream identity, CRLF, LF, CR, and final fragments", () => {
  const logs = manager()
  logs.startExecution(projectId, serviceId, executionId, new Date("2026-11-29T00:00:00.000Z"))
  const unicode = Buffer.from("one 🧪\r\ntwo\nprogress\rfinal")
  const split = unicode.indexOf(Buffer.from("🧪")) + 2
  logs.ingest(serviceId, executionId, "stdout", unicode.subarray(0, split))
  const carriage = unicode.indexOf(Buffer.from("\r\n")) + 1
  logs.ingest(serviceId, executionId, "stdout", unicode.subarray(split, carriage))
  logs.ingest(serviceId, executionId, "stdout", unicode.subarray(carriage))
  logs.ingest(serviceId, executionId, "stderr", Buffer.from("warning\n"))
  logs.completeExecution(projectId, serviceId, executionId, "Execution exited.", new Date("2026-11-29T00:00:01.000Z"))
  const records = applicationRecords(logs)
  assert.deepEqual(records.map(({ source, text }) => ({ source, text })), [
    { source: "stdout", text: "one 🧪\n" },
    { source: "stdout", text: "two\n" },
    { source: "stdout", text: "progress\n" },
    { source: "stderr", text: "warning\n" },
    { source: "stdout", text: "final" },
  ])
  assert.deepEqual(logs.snapshot(projectId, serviceId).execution!.records.map((record) => record.sequence), [1, 2, 3, 4, 5, 6, 7])
})

test("log manager strips ANSI, OSC clipboard, device strings, HTML controls, and unsafe C0 bytes", () => {
  const logs = manager()
  logs.startExecution(projectId, serviceId, executionId)
  const first = Buffer.from("\u001b[31mred\u001b[0m <script>alert(1)</script>\u001b]52;c;Y29weQ==")
  logs.ingest(serviceId, executionId, "stdout", first)
  logs.ingest(serviceId, executionId, "stdout", Buffer.from("\u0007safe\u0000\n"))
  logs.completeExecution(projectId, serviceId, executionId, "done")
  assert.equal(applicationRecords(logs)[0].text, "red <script>alert(1)</script>safe\n")
})

test("log manager bounds long records, record count, bytes, and preserves sequence progression", () => {
  const logs = manager({ maxRecordBytes: 8, maxExecutionRecords: 3, maxExecutionBytes: 1_000 })
  logs.startExecution(projectId, serviceId, executionId)
  logs.ingest(serviceId, executionId, "stdout", Buffer.from("abcdefghijklmnop\nq\nr\n"))
  const execution = logs.snapshot(projectId, serviceId).execution!
  assert.equal(execution.records.length, 3)
  assert.equal(execution.truncated, true)
  assert.ok(execution.records.every((record) => Buffer.byteLength(record.text) <= 8))
  assert.ok(execution.earliestSequence! > 1)
  assert.equal(execution.latestSequence, 6)
})

test("log manager retains only bounded executions and rejects stale output", () => {
  const logs = manager({ maxExecutionsPerService: 1 })
  logs.startExecution(projectId, serviceId, executionId)
  logs.ingest(serviceId, executionId, "stdout", Buffer.from("old\n"))
  logs.completeExecution(projectId, serviceId, executionId, "done")
  logs.startExecution(projectId, serviceId, nextExecutionId)
  assert.equal(logs.ingest(serviceId, executionId, "stdout", Buffer.from("stale\n")), false)
  logs.ingest(serviceId, nextExecutionId, "stderr", Buffer.from("new\n"))
  const snapshot = logs.snapshot(projectId, serviceId)
  assert.equal(snapshot.execution?.executionId, nextExecutionId)
  assert.doesNotMatch(JSON.stringify(snapshot), /stale|old/)
})

test("log manager enforces aggregate bytes and service cleanup", () => {
  const logs = manager({ maxAggregateBytes: 800, maxExecutionBytes: 10_000 })
  logs.startExecution(projectId, serviceId, executionId)
  for (let index = 0; index < 20; index++) logs.ingest(serviceId, executionId, "stdout", Buffer.from(`${index.toString().padStart(2, "0")} payload\n`))
  assert.ok(logs.retainedBytes() <= 800)
  assert.equal(logs.snapshot(projectId, serviceId).execution?.truncated, true)
  logs.forgetService(serviceId)
  assert.equal(logs.retainedBytes(), 0)
  assert.equal(logs.snapshot(projectId, serviceId).execution, null)
})

test("subscription atomically replays after a cursor, delivers live records once, and reports gaps", async () => {
  const logs = manager({ maxExecutionRecords: 4 })
  logs.startExecution(projectId, serviceId, executionId)
  logs.ingest(serviceId, executionId, "stdout", Buffer.from("one\ntwo\nthree\nfour\nfive\n"))
  const retained = logs.snapshot(projectId, serviceId).execution!
  const cursor = `${daemonInstanceId}.${executionId}.1`
  const subscription = logs.subscribe(projectId, serviceId, cursor)
  const iterator = subscription[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).value?.type, "metadata")
  const gap = (await iterator.next()).value
  assert.deepEqual(gap, { type: "gap", executionId, requestedSequence: 1, earliestSequence: retained.earliestSequence })
  const replayed: number[] = []
  for (let index = 0; index < retained.records.length; index++) {
    const event = (await iterator.next()).value
    if (event?.type === "record") replayed.push(event.record.sequence)
  }
  logs.ingest(serviceId, executionId, "stderr", Buffer.from("live\n"))
  const live = (await iterator.next()).value
  assert.equal(live?.type, "record")
  if (live?.type === "record") assert.equal(live.record.text, "live\n")
  assert.deepEqual(new Set(replayed).size, replayed.length)
  subscription.close()
  assert.equal(logs.subscriberCount(), 0)
})

test("subscription detects daemon and execution replacement cursors and rejects malformed cursors", async () => {
  const logs = manager()
  logs.startExecution(projectId, serviceId, executionId)
  assert.throws(() => logs.subscribe(projectId, serviceId, "not-a-cursor"), (error) => error instanceof LogManagerError && error.code === "INVALID_CURSOR")
  const replaced = logs.subscribe(projectId, serviceId, `66666666-6666-4666-8666-666666666666.${executionId}.1`)
  const event = (await replaced[Symbol.asyncIterator]().next()).value
  assert.equal(event?.type, "reset")
  if (event?.type === "reset") assert.equal(event.reason, "DAEMON_REPLACED")
  replaced.close()
})

test("subscriber limits, slow subscriber overflow, and shutdown are bounded and independent", async () => {
  const logs = manager({ maxSubscribers: 2, maxSubscribersPerService: 2, maxSubscriberBytes: 500 })
  logs.startExecution(projectId, serviceId, executionId)
  const first = logs.subscribe(projectId, serviceId)
  const second = logs.subscribe(projectId, serviceId)
  assert.throws(() => logs.subscribe(projectId, serviceId), (error) => error instanceof LogManagerError && error.code === "SUBSCRIBER_LIMIT")
  for (let index = 0; index < 20; index++) logs.ingest(serviceId, executionId, "stdout", Buffer.from(`${index} verbose output\n`))
  assert.ok(logs.subscriberCount() < 2)
  assert.ok(logs.snapshot(projectId, serviceId).execution!.latestSequence > 10)
  first.close()
  second.close()
  const active = logs.subscribe(projectId, serviceId)
  logs.shutdown()
  assert.equal(logs.subscriberCount(), 0)
  assert.deepEqual(await active[Symbol.asyncIterator]().next(), { value: undefined, done: true })
})

test("a pinned log subscription replays only its retained execution after restart", async () => {
  const logs = new LogManager()
  const project = "e79bdd42-4087-411e-bd4d-3581da380703"
  const service = "ade18ad3-1ac4-4f5a-ae76-79f1ec0ddfcf"
  const oldId = "3efc9124-e731-4c6e-892a-0fc9bebe27a1"
  const newId = "519c08d8-b818-4c22-a760-98582304e52e"
  logs.startExecution(project, service, oldId)
  logs.ingest(service, oldId, "stdout", Buffer.from("first fixture\n"))
  logs.completeExecution(project, service, oldId, "first fixture completed")
  const subscription = logs.subscribe(project, service, undefined, true, oldId)
  const iterator = subscription[Symbol.asyncIterator]()
  try {
    logs.startExecution(project, service, newId)
    logs.ingest(service, newId, "stdout", Buffer.from("replacement fixture\n"))
    const retained = logs.snapshot(project, service, oldId).execution
    assert.equal(retained?.executionId, oldId)
    assert.equal(logs.snapshot(project, service).execution?.executionId, newId)
    assert.equal(logs.snapshot(newId, service, oldId).execution, null)
    const events = []
    for (let index = 0; index <= retained!.records.length; index++)
      events.push((await iterator.next()).value)
    subscription.push({
      type: "heartbeat",
      capturedAt: new Date().toISOString(),
    })
    assert.equal((await iterator.next()).value?.type, "heartbeat")
    assert.ok(
      events.every((event) =>
        event.type === "record"
          ? event.record.executionId === oldId
          : event.executionId === oldId
      )
    )
  } finally {
    subscription.close()
    await iterator.return?.()
  }
})
