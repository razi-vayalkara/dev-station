export type LogAdmissionCode = "LOG_ESTABLISHMENT_LIMIT" | "LOG_ESTABLISHMENT_TIMEOUT" |
  "LOG_REQUEST_CANCELLED" | "LOG_SHUTTING_DOWN" | "SERVICE_NOT_FOUND" | "SERVICE_BUSY"

export class LogAdmissionError extends Error {
  constructor(readonly code: LogAdmissionCode) { super(code) }
}

export class LogAdmission {
  private readonly pending = new Map<string, Set<AbortController>>()
  private count = 0
  private closed = false

  constructor(private readonly globalLimit: number, private readonly serviceLimit: number) {}

  counts() { return { pending: this.count, services: this.pending.size } }

  invalidate(serviceId: string) {
    for (const controller of this.pending.get(serviceId) ?? []) {
      controller.abort(new LogAdmissionError("SERVICE_NOT_FOUND"))
    }
  }

  shutdown() {
    this.closed = true
    for (const requests of this.pending.values()) {
      for (const controller of requests) controller.abort(new LogAdmissionError("LOG_SHUTTING_DOWN"))
    }
  }

  async run<T>(
    serviceId: string, request: AbortSignal, timeoutMs: number, work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (request.aborted) throw new LogAdmissionError("LOG_REQUEST_CANCELLED")
    if (this.closed) throw new LogAdmissionError("LOG_SHUTTING_DOWN")
    const requests = this.pending.get(serviceId) ?? new Set<AbortController>()
    if (this.count >= this.globalLimit || requests.size >= this.serviceLimit) {
      throw new LogAdmissionError("LOG_ESTABLISHMENT_LIMIT")
    }
    const controller = new AbortController()
    requests.add(controller)
    this.pending.set(serviceId, requests)
    this.count++

    const abortRequest = () => controller.abort(new LogAdmissionError("LOG_REQUEST_CANCELLED"))
    request.addEventListener("abort", abortRequest, { once: true })
    const timer = setTimeout(() => controller.abort(new LogAdmissionError("LOG_ESTABLISHMENT_TIMEOUT")), timeoutMs)
    let onAbort!: () => void
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(controller.signal.reason)
      controller.signal.addEventListener("abort", onAbort, { once: true })
    })
    const operation = Promise.resolve().then(() => {
      controller.signal.throwIfAborted()
      return work(controller.signal)
    }).finally(() => {
      this.count--
      requests.delete(controller)
      if (!requests.size) this.pending.delete(serviceId)
    })
    try {
      // The operation owns its reservation even after the HTTP caller has left.
      return await Promise.race([operation, aborted])
    } finally {
      clearTimeout(timer)
      request.removeEventListener("abort", abortRequest)
      controller.signal.removeEventListener("abort", onAbort)
    }
  }
}
