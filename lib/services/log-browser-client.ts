"use client"

import { useCallback, useEffect, useState } from "react"

import { errorEnvelopeSchema } from "../contracts/api"
import {
  EMPTY_LOG_EXECUTION,
  logSnapshotResponseSchema,
  logStreamEventSchema,
  type LogRecord,
  type LogSnapshot,
  type LogStreamEvent,
} from "../contracts/logs"

export type LogConnectionState = "connecting" | "live" | "reconnecting" | "disconnected" | "unavailable"

export interface ServiceLogState {
  records: LogRecord[]
  executionId: string | null
  daemonInstanceId: string | null
  connection: LogConnectionState
  message: string | null
  gap: boolean
}

const INITIAL: ServiceLogState = {
  records: [], executionId: null, daemonInstanceId: null,
  connection: "connecting", message: null, gap: false,
}
const textEncoder = new TextEncoder()

class LogRequestError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

async function errorFor(response: Response): Promise<LogRequestError> {
  try {
    const parsed = errorEnvelopeSchema.safeParse(await response.json())
    if (parsed.success) return new LogRequestError(parsed.data.error.code, parsed.data.error.message)
  } catch { /* Use the sanitized fallback. */ }
  return new LogRequestError("REQUEST_FAILED", "The log request failed.")
}

export async function* parseLogSse(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<LogStreamEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let pending = ""
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read()
      if (signal.aborted) return
      pending = (pending + decoder.decode(value, { stream: !done })).replace(/\r\n/g, "\n")
      let boundary = pending.indexOf("\n\n")
      while (boundary !== -1) {
        if (signal.aborted) return
        if (boundary > 128 * 1024) throw new LogRequestError("INVALID_RESPONSE", "The log event is too large.")
        const block = pending.slice(0, boundary)
        pending = pending.slice(boundary + 2)
        const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n")
        if (data) yield logStreamEventSchema.parse(JSON.parse(data))
        boundary = pending.indexOf("\n\n")
      }
      if (pending.length > 128 * 1024) throw new LogRequestError("INVALID_RESPONSE", "The log event is too large.")
      if (done) return
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export class LogReplayState {
  private state = { ...INITIAL, records: [] as LogRecord[] }
  private accepted = 0
  private bytes = 0
  advertisedLatest = 0
  earliestRetained: number | null = null

  constructor(
    private readonly projectId: string,
    private readonly serviceId: string,
    private readonly executionId?: string
  ) {}

  get cursor() {
    const { daemonInstanceId, executionId } = this.state
    return daemonInstanceId ? `${daemonInstanceId}.${executionId ?? EMPTY_LOG_EXECUTION}.${this.accepted}` : undefined
  }

  view(connection: LogConnectionState): ServiceLogState {
    return { ...this.state, connection, records: [...this.state.records] }
  }

  load(snapshot: LogSnapshot) {
    if (!this.matches(snapshot)) throw new Error("Unexpected log snapshot scope.")
    const execution = snapshot.execution
    if (
      this.executionId &&
      execution &&
      execution.executionId !== this.executionId
    )
      throw new Error("Unexpected log execution.")
    this.reset(snapshot.daemonInstanceId, execution?.executionId ?? null)
    this.advertisedLatest = execution?.latestSequence ?? 0
    this.earliestRetained = execution?.earliestSequence ?? null
    if (snapshot.historyUnavailable || execution?.truncated) {
      this.state.gap = true
      this.state.message = snapshot.historyUnavailable
        ? "Log history is unavailable for this execution."
        : "Older output was evicted by the daemon retention limit."
    }
    if (execution?.truncated && this.earliestRetained) this.accepted = this.earliestRetained - 1
    for (const record of execution?.records ?? []) this.accept(record)
  }

  receive(event: LogStreamEvent, signal: AbortSignal): boolean {
    if (signal.aborted || event.type === "heartbeat") return false
    if (event.type === "record") return this.accept(event.record)
    if (event.type === "gap") {
      if (event.executionId !== this.state.executionId || event.earliestSequence <= this.accepted + 1) return false
      if (event.requestedSequence !== this.accepted) throw new Error("Unexpected log gap.")
      this.accepted = event.earliestSequence - 1
      this.state.gap = true
      this.state.message = `Some output is no longer available. Replay resumes at sequence ${event.earliestSequence}.`
      return true
    }
    if (
      !this.matches(event) ||
      (this.executionId &&
        event.executionId !== null &&
        event.executionId !== this.executionId)
    )
      return false
    if (event.type === "reset") {
      const sameIdentity = event.daemonInstanceId === this.state.daemonInstanceId &&
        event.executionId === this.state.executionId
      if (sameIdentity && event.reason !== "HISTORY_UNAVAILABLE") return false
      this.reset(event.daemonInstanceId, event.executionId)
      this.state.gap = event.reason !== "EXECUTION_REPLACED" || this.hadHistory
      this.state.message = event.reason === "DAEMON_REPLACED"
        ? "The daemon restarted. Earlier in-memory log history is unavailable."
        : event.reason === "HISTORY_UNAVAILABLE"
          ? "Log history is unavailable for this execution."
          : this.state.gap
            ? "The service started a new execution. Replay for the previous execution is unavailable."
            : "The service started a new execution."
      return true
    }
    if (this.state.daemonInstanceId === null) this.reset(event.daemonInstanceId, event.executionId)
    if (this.state.daemonInstanceId !== event.daemonInstanceId || this.state.executionId !== event.executionId) {
      throw new Error("Log stream identity changed without a reset.")
    }
    this.advertisedLatest = event.latestSequence
    this.earliestRetained = event.earliestSequence
    if (event.historyUnavailable) {
      this.state.gap = true
      this.state.message ??= "Log history is unavailable for this execution."
    }
    return true
  }

  private hadHistory = false

  private reset(daemonInstanceId: string, executionId: string | null) {
    this.hadHistory = this.state.executionId !== null
    this.state = { ...INITIAL, records: [], daemonInstanceId, executionId }
    this.accepted = 0
    this.bytes = 0
    this.advertisedLatest = 0
    this.earliestRetained = null
  }

  private matches(value: { projectId: string; serviceId: string }) {
    return value.projectId === this.projectId && value.serviceId === this.serviceId
  }

  private accept(record: LogRecord): boolean {
    if (!this.matches(record) || record.executionId !== this.state.executionId || record.sequence <= this.accepted) return false
    if (record.sequence !== this.accepted + 1) throw new Error("Unexplained log sequence discontinuity.")
    this.state.records.push(record)
    this.bytes += textEncoder.encode(record.text).byteLength + 192
    while (this.state.records.length > 5_000 || this.bytes > 2 * 1024 * 1024) {
      this.bytes -= textEncoder.encode(this.state.records.shift()!.text).byteLength + 192
    }
    this.accepted = record.sequence
    return true
  }
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    const abort = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort)
      resolve()
    }, milliseconds)
    signal.addEventListener("abort", abort, { once: true })
  })
}

export function useServiceLogs(
  projectId: string,
  serviceId: string,
  executionId?: string
) {
  const [state, setState] = useState<ServiceLogState>(INITIAL)
  const [retryVersion, setRetryVersion] = useState(0)
  const retry = useCallback(() => setRetryVersion((value) => value + 1), [])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const base = `/api/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}/logs`
    const replay = new LogReplayState(projectId, serviceId, executionId)
    let connection: LogConnectionState = "connecting"
    let flushTimer: ReturnType<typeof setTimeout> | undefined
    const flush = () => {
      if (flushTimer) clearTimeout(flushTimer)
      flushTimer = undefined
      if (!signal.aborted) setState(replay.view(connection))
    }

    async function run() {
      flush()
      try {
        let loaded = false
        let attempt = 0
        while (!signal.aborted) {
          const streamController = new AbortController()
          const streamSignal = AbortSignal.any([signal, streamController.signal])
          try {
            if (!loaded) {
              const snapshot = await fetch(
                executionId
                  ? `${base}?execution=${encodeURIComponent(executionId)}`
                  : base,
                {
                  cache: "no-store",
                  headers: { Accept: "application/json" },
                  signal: streamSignal,
                }
              )
              if (!snapshot.ok) throw await errorFor(snapshot)
              const data = logSnapshotResponseSchema.parse(await snapshot.json()).data
              streamSignal.throwIfAborted()
              replay.load(data)
              loaded = true
              flush()
            }
            const streamUrl = new URL(`${base}/stream`, window.location.origin)
            if (replay.cursor)
              streamUrl.searchParams.set("cursor", replay.cursor)
            if (executionId)
              streamUrl.searchParams.set("execution", executionId)
            const response = await fetch(streamUrl, {
              cache: "no-store",
              headers: { Accept: "text/event-stream" },
              signal: streamSignal,
            })
            if (!response.ok) throw await errorFor(response)
            if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) throw new LogRequestError("INVALID_RESPONSE", "Local Station returned an invalid log stream.")
            for await (const event of parseLogSse(response.body, streamSignal)) {
              if (replay.receive(event, streamSignal)) {
                if (event.type === "metadata") { connection = "live"; flush() }
                else flushTimer ??= setTimeout(flush, 50)
              }
              if (event.type === "record" || event.type === "heartbeat") attempt = 0
            }
            throw new LogRequestError("STREAM_CLOSED", "The log stream closed.")
          } catch (error) {
            streamController.abort()
            if (signal.aborted) return
            if (error instanceof LogRequestError && ["INVALID_CURSOR", "PROJECT_NOT_FOUND", "SERVICE_NOT_FOUND"].includes(error.code)) throw error
            if (++attempt > 8) {
              if (error instanceof LogRequestError && error.code !== "STREAM_CLOSED") throw error
              throw new LogRequestError("STREAM_CLOSED", "The log stream is disconnected. Retry to reconnect.")
            }
            connection = "reconnecting"
            flush()
            await delay(Math.min(10_000, 500 * 2 ** (attempt - 1)), signal)
          } finally {
            streamController.abort()
          }
        }
      } catch (error) {
        if (signal.aborted) return
        if (flushTimer) clearTimeout(flushTimer)
        const unavailable = error instanceof LogRequestError && ["PROJECT_NOT_FOUND", "SERVICE_NOT_FOUND"].includes(error.code)
        setState({
          ...replay.view(unavailable ? "unavailable" : "disconnected"),
          message: error instanceof LogRequestError ? error.message : "Logs are unavailable.",
        })
      }
    }
    void run()
    return () => {
      controller.abort()
      if (flushTimer) clearTimeout(flushTimer)
    }
  }, [projectId, serviceId, executionId, retryVersion])

  return { ...state, retry }
}
