import { ProcessControlError } from "./errors.ts"

export class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>()
  private pending = 0

  constructor(
    private readonly capacity: number,
    private readonly stopReserve = 0
  ) {}

  isBusy(key: string): boolean {
    return this.tails.has(key)
  }

  async run<T>(
    key: string,
    operation: () => Promise<T>,
    priority: "normal" | "stop" | "shutdown" = "normal"
  ): Promise<T> {
    const limit = this.capacity + (priority === "stop" ? this.stopReserve : 0)
    if (priority !== "shutdown" && this.pending >= limit)
      throw new ProcessControlError(
        "SERVICE_BUSY",
        "Too many lifecycle operations are pending. Try again shortly."
      )
    this.pending++
    const previous = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.tails.set(key, tail)
    await previous
    try {
      return await operation()
    } finally {
      this.pending--
      release()
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }
}
