import assert from "node:assert/strict"
import test from "node:test"
import { LogReplayState, parseLogSse } from "../../lib/services/log-browser-client.ts"
import type { LogStreamEvent } from "../../lib/contracts/logs.ts"

const projectId = "11111111-1111-4111-8111-111111111111"
const serviceId = "22222222-2222-4222-8222-222222222222"
const executionId = "33333333-3333-4333-8333-333333333333"
const daemonInstanceId = "55555555-5555-4555-8555-555555555555"

const identity = { projectId, serviceId, executionId, daemonInstanceId }
const stamp = "2026-11-29T00:00:00.000Z"
const signal = new AbortController().signal
const metadata = (latestSequence: number): LogStreamEvent => ({
  type: "metadata", ...identity, earliestSequence: 1, latestSequence,
})
const record = (sequence: number, id = executionId): LogStreamEvent => ({
  type: "record", record: { projectId, serviceId, executionId: id, sequence, source: "stdout", capturedAt: stamp, text: String(sequence) },
})
function fixture() {
  const state = new LogReplayState(projectId, serviceId)
  state.receive(metadata(100), signal)
  for (let sequence = 1; sequence <= 100; sequence++) state.receive(record(sequence), signal)
  return state
}

test("disconnect after metadata resumes at the last accepted record", () => {
  const state = fixture()
  state.receive(metadata(150), signal)
  assert.equal(state.advertisedLatest, 150)
  assert.equal(state.cursor, `${daemonInstanceId}.${executionId}.100`)
})

test("partial replay resumes from the accepted sequence and deduplicates", () => {
  const state = fixture()
  const paused = state.view("live")
  state.receive(metadata(150), signal)
  for (let sequence = 101; sequence <= 120; sequence++) state.receive(record(sequence), signal)
  assert.ok(state.cursor?.endsWith(".120"))
  assert.equal(state.receive(record(120), signal), false)
  assert.throws(() => state.receive(record(122), signal), /discontinuity/)
  assert.ok(state.cursor?.endsWith(".120"))
  state.receive(record(121), signal)
  assert.equal(state.view("live").records.length, 121)
  assert.equal(paused.records.length, 100, "a frozen presentation does not affect consumption")
})

test("incomplete SSE frame and obsolete connection cannot advance the cursor", async () => {
  const state = fixture()
  const frame = new TextEncoder().encode(`data: ${JSON.stringify(record(101))}\n`)
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(frame); controller.close() } })
  for await (const event of parseLogSse(body, signal)) state.receive(event, signal)
  assert.ok(state.cursor?.endsWith(".100"))
  assert.equal(state.receive(record(101), AbortSignal.abort()), false)
  assert.ok(state.cursor?.endsWith(".100"))
})

test("an interrupted gap or reset resumes at its explicit baseline", () => {
  const state = fixture()
  state.receive({ type: "gap", executionId, requestedSequence: 100, earliestSequence: 125 }, signal)
  assert.ok(state.cursor?.endsWith(".124"))
  state.receive(metadata(150), signal)
  assert.ok(state.cursor?.endsWith(".124"))
  const replacement = "44444444-4444-4444-8444-444444444444"
  state.receive({ type: "reset", ...identity, executionId: replacement, reason: "EXECUTION_REPLACED" }, signal)
  assert.ok(state.cursor?.endsWith(`${replacement}.0`))
  assert.equal(state.receive(record(125), signal), false)
  assert.ok(state.cursor?.endsWith(".0"))
})
