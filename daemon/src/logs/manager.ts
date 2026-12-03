import { randomUUID } from "node:crypto"

import type {
  LogRecord,
  LogSnapshot,
  LogSource,
  LogStreamEvent,
} from "../../../lib/contracts/logs.ts"
import { EMPTY_LOG_EXECUTION, logCursorSchema } from "../../../lib/contracts/logs.ts"

const RECORD_OVERHEAD = 192

export interface LogLimits {
  maxExecutionBytes: number
  maxExecutionRecords: number
  maxExecutionsPerService: number
  maxAggregateBytes: number
  maxAggregateRecords: number
  maxActiveContexts: number
  maxCompletedContexts: number
  maxRecordBytes: number
  maxSubscriberBytes: number
  maxSubscribers: number
  maxSubscribersPerService: number
}

export const DEFAULT_LOG_LIMITS: LogLimits = {
  maxExecutionBytes: 2 * 1024 * 1024,
  maxExecutionRecords: 5_000,
  maxExecutionsPerService: 3,
  maxAggregateBytes: 32 * 1024 * 1024,
  maxAggregateRecords: 50_000,
  maxActiveContexts: 128,
  maxCompletedContexts: 256,
  maxRecordBytes: 16 * 1024,
  maxSubscriberBytes: 256 * 1024,
  maxSubscribers: 64,
  maxSubscribersPerService: 8,
}

interface ExecutionLog {
  projectId: string
  serviceId: string
  executionId: string
  startedAt: string
  completedAt: string | null
  nextSequence: number
  records: LogRecord[]
  retainedBytes: number
  truncated: boolean
  decoders: Record<"stdout" | "stderr", OutputDecoder> | null
}

type QueuedEvent = { event: LogStreamEvent; bytes: number }

export class LogManagerError extends Error {
  constructor(readonly code: "INVALID_CURSOR" | "SUBSCRIBER_LIMIT") {
    super(code === "INVALID_CURSOR" ? "The log replay cursor is invalid." : "The log subscriber limit has been reached.")
    this.name = "LogManagerError"
  }
}

export class LogSubscription implements AsyncIterable<LogStreamEvent> {
  private queue: QueuedEvent[] = []
  private queuedBytes = 0
  private waiter: (() => void) | undefined
  private closed = false
  private prefix = 0
  private replay?: () => LogStreamEvent | undefined
  private readonly closeHandlers = new Set<() => void>()

  constructor(
    private readonly maxBytes: number,
    private readonly onClose: () => void,
    private readonly executionId?: string
  ) {}

  publish(event: LogStreamEvent): void {
    if (this.executionId) {
      if (event.type === "reset") return
      if (
        event.type === "record" &&
        event.record.executionId !== this.executionId
      )
        return
    }
    this.push(event)
  }

  push(event: LogStreamEvent): boolean {
    if (this.closed) return false
    const bytes = Buffer.byteLength(JSON.stringify(event)) + RECORD_OVERHEAD
    if (bytes > this.maxBytes || this.queuedBytes + bytes > this.maxBytes) {
      this.close()
      return false
    }
    this.queue.push({ event, bytes })
    this.queuedBytes += bytes
    this.waiter?.()
    this.waiter = undefined
    return true
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.queue = []
    this.queuedBytes = 0
    this.replay = undefined
    this.waiter?.()
    this.waiter = undefined
    this.onClose()
    for (const handler of this.closeHandlers) handler()
    this.closeHandlers.clear()
  }

  onClosed(handler: () => void): void {
    if (this.closed) handler()
    else this.closeHandlers.add(handler)
  }

  setReplay(replay: () => LogStreamEvent | undefined): void {
    this.prefix = this.queue.length
    this.replay = replay
  }

  isActive(): boolean { return !this.closed }

  async *[Symbol.asyncIterator](): AsyncIterator<LogStreamEvent> {
    try {
      while (!this.closed || this.queue.length) {
        if (!this.prefix && this.replay) {
          const event = this.replay()
          if (event) { yield event; continue }
          this.replay = undefined
        }
        const item = this.queue.shift()
        if (item) {
          if (this.prefix) this.prefix--
          this.queuedBytes -= item.bytes
          yield item.event
          continue
        }
        await new Promise<void>((resolve) => { this.waiter = resolve })
      }
    } finally {
      this.close()
    }
  }
}

class ControlSanitizer {
  private state: "text" | "escape" | "csi" | "string" | "string-escape" = "text"

  write(value: string): string {
    let output = ""
    for (const character of value) {
      const code = character.charCodeAt(0)
      if (this.state === "text") {
        if (code === 0x1b) this.state = "escape"
        else if (character === "\n" || character === "\r" || character === "\t" || code >= 0x20 && code !== 0x7f) output += character
      } else if (this.state === "escape") {
        if (character === "[") this.state = "csi"
        else if ("]PX^_".includes(character)) this.state = "string"
        else this.state = "text"
      } else if (this.state === "csi") {
        if (code >= 0x40 && code <= 0x7e) this.state = "text"
      } else if (this.state === "string") {
        if (code === 0x07) this.state = "text"
        else if (code === 0x1b) this.state = "string-escape"
      } else {
        this.state = character === "\\" ? "text" : character === "\u001b" ? "string-escape" : "string"
      }
    }
    return output
  }

  flush(): void { this.state = "text" }
}

class OutputDecoder {
  private readonly decoder = new TextDecoder("utf-8", { fatal: false })
  private readonly sanitizer = new ControlSanitizer()
  private pending = ""

  constructor(
    private readonly maxBytes: number,
    private readonly emit: (text: string) => void
  ) {}

  write(chunk: Uint8Array): void {
    this.consume(this.sanitizer.write(this.decoder.decode(chunk, { stream: true })))
  }

  flush(): void {
    this.consume(this.sanitizer.write(this.decoder.decode()), true)
    this.sanitizer.flush()
    if (this.pending) this.emitBounded(this.pending)
    this.pending = ""
  }

  private consume(text: string, final = false): void {
    this.pending += text
    let boundary = this.pending.search(/[\r\n]/)
    while (boundary !== -1) {
      const separator = this.pending[boundary]
      if (!final && separator === "\r" && boundary === this.pending.length - 1) break
      const length = separator === "\r" && this.pending[boundary + 1] === "\n" ? 2 : 1
      this.emitBounded(this.pending.slice(0, boundary) + "\n")
      this.pending = this.pending.slice(boundary + length)
      boundary = this.pending.search(/[\r\n]/)
    }
    while (Buffer.byteLength(this.pending) >= this.maxBytes) {
      const [head, tail] = splitUtf8(this.pending, this.maxBytes)
      if (!head) break
      this.emit(head)
      this.pending = tail
    }
  }

  private emitBounded(text: string): void {
    let remaining = text
    while (remaining) {
      const [head, tail] = splitUtf8(remaining, this.maxBytes)
      if (!head) break
      this.emit(head)
      remaining = tail
    }
  }
}

function splitUtf8(value: string, maxBytes: number): [string, string] {
  if (Buffer.byteLength(value) <= maxBytes) return [value, ""]
  let low = 1
  let high = value.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(value.slice(0, middle)) <= maxBytes) low = middle
    else high = middle - 1
  }
  let end = low
  if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1])) end--
  return [value.slice(0, end), value.slice(end)]
}

function recordBytes(record: LogRecord): number {
  return Buffer.byteLength(record.text) + RECORD_OVERHEAD
}

function cursorParts(cursor: string): { daemonInstanceId: string; executionId: string; sequence: number } | null {
  if (!logCursorSchema.safeParse(cursor).success) return null
  const match = /^([0-9a-f-]{36})\.([0-9a-f-]{36})\.(0|[1-9]\d{0,15})$/i.exec(cursor)
  if (!match) return null
  const sequence = Number(match[3])
  return Number.isSafeInteger(sequence) ? { daemonInstanceId: match[1], executionId: match[2], sequence } : null
}

export class LogManager {
  readonly daemonInstanceId: string
  readonly limits: LogLimits
  private readonly services = new Map<string, ExecutionLog[]>()
  private readonly subscribers = new Map<string, Set<LogSubscription>>()
  private aggregateBytes = 0
  private active = 0
  private readonly completed = new Set<ExecutionLog>()
  private readonly activeRecords = new Map<LogRecord, ExecutionLog>()
  private readonly completedRecords = new Map<LogRecord, ExecutionLog>()
  private shuttingDown = false

  constructor(options: { limits?: Partial<LogLimits>; daemonInstanceId?: string } = {}) {
    this.limits = { ...DEFAULT_LOG_LIMITS, ...options.limits }
    this.daemonInstanceId = options.daemonInstanceId ?? randomUUID()
  }

  startExecution(projectId: string, serviceId: string, executionId: string, capturedAt = new Date()): void {
    if (this.shuttingDown) return
    if (this.active >= this.limits.maxActiveContexts) {
      for (const execution of [...(this.services.get(serviceId) ?? [])]) {
        if (!execution.decoders) this.removeExecution(execution)
      }
      this.publish(serviceId, {
        type: "reset", reason: "HISTORY_UNAVAILABLE", daemonInstanceId: this.daemonInstanceId,
        projectId, serviceId, executionId: null,
      })
      return
    }
    const executions = this.services.get(serviceId) ?? []
    const execution: ExecutionLog = {
      projectId, serviceId, executionId, startedAt: capturedAt.toISOString(), completedAt: null,
      nextSequence: 1, records: [], retainedBytes: 0, truncated: false, decoders: null,
    }
    execution.decoders = this.createDecoders(execution)
    this.active++
    executions.push(execution)
    this.services.set(serviceId, executions)
    this.trimExecutions(executions)
    this.publish(serviceId, {
      type: "reset", reason: "EXECUTION_REPLACED", daemonInstanceId: this.daemonInstanceId,
      projectId, serviceId, executionId,
    })
    this.system(projectId, serviceId, executionId, "Execution started.", capturedAt)
  }

  ingest(serviceId: string, executionId: string, source: "stdout" | "stderr", chunk: Uint8Array): boolean {
    const execution = this.find(serviceId, executionId)
    if (!execution?.decoders || this.latest(execution.projectId, serviceId) !== execution) return false
    execution.decoders[source].write(chunk)
    return true
  }

  private createDecoders(execution: ExecutionLog) {
    return {
      stdout: new OutputDecoder(this.limits.maxRecordBytes, (text) =>
        this.append(execution, "stdout", text)
      ),
      stderr: new OutputDecoder(this.limits.maxRecordBytes, (text) =>
        this.append(execution, "stderr", text)
      ),
    }
  }

  finishProcess(serviceId: string, executionId: string): void {
    const execution = this.find(serviceId, executionId)
    if (!execution?.decoders) return
    execution.decoders.stdout.flush()
    execution.decoders.stderr.flush()
    execution.decoders = this.createDecoders(execution)
  }

  system(projectId: string, serviceId: string, executionId: string, text: string, capturedAt = new Date()): boolean {
    const execution = this.find(serviceId, executionId)
    if (!execution?.decoders || this.latest(projectId, serviceId) !== execution) return false
    this.append(execution, "system", text.endsWith("\n") ? text : `${text}\n`, capturedAt)
    return true
  }

  completeExecution(projectId: string, serviceId: string, executionId: string, text: string, capturedAt = new Date()): boolean {
    const execution = this.find(serviceId, executionId)
    if (!execution?.decoders || execution.projectId !== projectId) return false
    execution.decoders.stdout.flush()
    execution.decoders.stderr.flush()
    this.append(execution, "system", text.endsWith("\n") ? text : `${text}\n`, capturedAt)
    execution.completedAt = capturedAt.toISOString()
    execution.decoders = null
    this.active--
    this.completed.add(execution)
    for (const record of execution.records) {
      this.activeRecords.delete(record)
      this.completedRecords.set(record, execution)
    }
    if (!execution.records.length) this.removeExecution(execution)
    while (this.completed.size > this.limits.maxCompletedContexts) {
      this.removeExecution(this.completed.values().next().value!)
    }
    return true
  }

  hasExecution(
    projectId: string,
    serviceId: string,
    executionId: string
  ): boolean {
    return !!this.scopedExecution(projectId, serviceId, executionId)
  }

  snapshot(
    projectId: string,
    serviceId: string,
    executionId?: string
  ): LogSnapshot {
    const execution = this.scopedExecution(projectId, serviceId, executionId)
    return {
      daemonInstanceId: this.daemonInstanceId, projectId, serviceId,
      execution: execution ? {
        executionId: execution.executionId,
        startedAt: execution.startedAt,
        completedAt: execution.completedAt,
        earliestSequence: execution.records[0]?.sequence ?? null,
        latestSequence: execution.nextSequence - 1,
        retainedBytes: execution.retainedBytes,
        truncated: execution.truncated,
        records: [...execution.records],
      } : null,
    }
  }

  cursor(record: LogRecord): string {
    return `${this.daemonInstanceId}.${record.executionId}.${record.sequence}`
  }

  subscribe(
    projectId: string,
    serviceId: string,
    cursor?: string,
    hasRuntimeExecution = false,
    executionId?: string
  ): LogSubscription {
    if (this.shuttingDown) throw new LogManagerError("SUBSCRIBER_LIMIT")
    const current =
      this.subscribers.get(serviceId) ?? new Set<LogSubscription>()
    const total = [...this.subscribers.values()].reduce(
      (sum, set) => sum + set.size,
      0
    )
    if (
      total >= this.limits.maxSubscribers ||
      current.size >= this.limits.maxSubscribersPerService
    )
      throw new LogManagerError("SUBSCRIBER_LIMIT")
    const subscription = new LogSubscription(
      this.limits.maxSubscriberBytes,
      () => {
        current.delete(subscription)
        if (!current.size) this.subscribers.delete(serviceId)
      },
      executionId
    )
    const execution = this.scopedExecution(projectId, serviceId, executionId)
    let after = 0
    if (cursor) {
      const parsed = cursorParts(cursor)
      if (!parsed) throw new LogManagerError("INVALID_CURSOR")
      if (parsed.daemonInstanceId !== this.daemonInstanceId) {
        subscription.push({ type: "reset", reason: "DAEMON_REPLACED", daemonInstanceId: this.daemonInstanceId, projectId, serviceId, executionId: execution?.executionId ?? null })
      } else if (parsed.executionId !== (execution?.executionId ?? EMPTY_LOG_EXECUTION)) {
        subscription.push({ type: "reset", reason: execution ? "EXECUTION_REPLACED" : "HISTORY_UNAVAILABLE", daemonInstanceId: this.daemonInstanceId, projectId, serviceId, executionId: execution?.executionId ?? null })
      } else {
        if (parsed.sequence > (execution ? execution.nextSequence - 1 : 0)) throw new LogManagerError("INVALID_CURSOR")
        after = parsed.sequence
      }
    }
    subscription.push({
      type: "metadata", daemonInstanceId: this.daemonInstanceId, projectId, serviceId,
      executionId: execution?.executionId ?? null,
      earliestSequence: execution?.records[0]?.sequence ?? null,
      latestSequence: execution ? execution.nextSequence - 1 : 0,
      ...(!execution && hasRuntimeExecution ? { historyUnavailable: true } : {}),
    })
    if (execution && subscription.isActive()) {
      const executionId = execution.executionId
      const highWater = execution.nextSequence - 1
      subscription.setReplay(() => {
        if (after >= highWater) return
        const records = this.find(serviceId, executionId)?.records
        const earliest = records?.[0]?.sequence ?? highWater + 1
        if (after + 1 < earliest) {
          const requestedSequence = after
          const earliestSequence = Math.min(earliest, highWater + 1)
          after = earliestSequence - 1
          return { type: "gap", executionId, requestedSequence, earliestSequence }
        }
        return { type: "record", record: records![++after - earliest] }
      })
    }
    if (subscription.isActive()) {
      current.add(subscription)
      this.subscribers.set(serviceId, current)
    }
    return subscription
  }

  forgetService(serviceId: string): void {
    for (const execution of [...(this.services.get(serviceId) ?? [])]) this.removeExecution(execution)
    for (const subscriber of this.subscribers.get(serviceId) ?? []) subscriber.close()
    this.subscribers.delete(serviceId)
  }

  shutdown(): void {
    this.closeStreams()
    for (const id of this.services.keys()) this.forgetService(id)
  }

  closeStreams(): void {
    this.shuttingDown = true
    for (const subscribers of this.subscribers.values()) for (const subscriber of subscribers) subscriber.close()
    this.subscribers.clear()
  }

  retainedBytes(): number { return this.aggregateBytes }
  subscriberCount(): number { return [...this.subscribers.values()].reduce((sum, set) => sum + set.size, 0) }

  resourceCounts() {
    return {
      active: this.active, completed: this.completed.size, services: this.services.size,
      records: this.activeRecords.size + this.completedRecords.size,
      decoders: 2 * this.active,
    }
  }

  private scopedExecution(
    projectId: string,
    serviceId: string,
    executionId?: string
  ) {
    if (!executionId) return this.latest(projectId, serviceId)
    const execution = this.find(serviceId, executionId)
    return execution?.projectId === projectId ? execution : undefined
  }

  private latest(
    projectId: string,
    serviceId: string
  ): ExecutionLog | undefined {
    const executions = this.services.get(serviceId)
    const execution = executions?.[executions.length - 1]
    return execution?.projectId === projectId ? execution : undefined
  }

  private find(serviceId: string, executionId: string): ExecutionLog | undefined {
    const executions = this.services.get(serviceId)
    if (!executions) return undefined
    for (let index = executions.length - 1; index >= 0; index--) {
      if (executions[index].executionId === executionId) return executions[index]
    }
    return undefined
  }

  private append(execution: ExecutionLog, source: LogSource, text: string, capturedAt = new Date()): void {
    if (!text) return
    const record: LogRecord = {
      projectId: execution.projectId, serviceId: execution.serviceId, executionId: execution.executionId,
      sequence: execution.nextSequence++, capturedAt: capturedAt.toISOString(), source, text,
    }
    const bytes = recordBytes(record)
    execution.records.push(record)
    this.activeRecords.set(record, execution)
    execution.retainedBytes += bytes
    this.aggregateBytes += bytes
    this.trimExecution(execution)
    this.trimAggregate()
    if (this.latest(execution.projectId, execution.serviceId) === execution) {
      this.publish(execution.serviceId, { type: "record", record })
    }
  }

  private trimExecution(execution: ExecutionLog): void {
    while (execution.records.length > this.limits.maxExecutionRecords || execution.retainedBytes > this.limits.maxExecutionBytes) {
      this.evictFirst(execution)
    }
  }

  private trimExecutions(executions: ExecutionLog[]): void {
    while (executions.length > this.limits.maxExecutionsPerService) {
      const oldest = executions.find((execution) => !execution.decoders)
      if (!oldest) break
      this.removeExecution(oldest)
    }
  }

  private trimAggregate(): void {
    while (this.aggregateBytes > this.limits.maxAggregateBytes ||
      this.activeRecords.size + this.completedRecords.size > this.limits.maxAggregateRecords) {
      const oldest = this.completedRecords.values().next().value ?? this.activeRecords.values().next().value
      if (!oldest) break
      this.evictFirst(oldest)
      if (!oldest.decoders && !oldest.records.length) this.removeExecution(oldest)
    }
  }

  private evictFirst(execution: ExecutionLog): void {
    const record = execution.records.shift()!
    const bytes = recordBytes(record)
    this.activeRecords.delete(record)
    this.completedRecords.delete(record)
    execution.retainedBytes -= bytes
    this.aggregateBytes -= bytes
    execution.truncated = true
  }

  private removeExecution(execution: ExecutionLog): void {
    while (execution.records.length) this.evictFirst(execution)
    this.completed.delete(execution)
    if (execution.decoders) this.active--
    execution.decoders = null
    const executions = this.services.get(execution.serviceId)!
    executions.splice(executions.indexOf(execution), 1)
    if (!executions.length) this.services.delete(execution.serviceId)
  }

  private publish(serviceId: string, event: LogStreamEvent): void {
    for (const subscriber of [...(this.subscribers.get(serviceId) ?? [])])
      subscriber.publish(event)
  }
}
