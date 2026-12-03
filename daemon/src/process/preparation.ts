import type { ManagedProcess, ProcessAdapter } from "./adapter.ts"

type JobResult =
  | { kind: "exit"; code: number | null }
  | { kind: "launch-failed" }
  | { kind: "ownership-lost" }

export function interruptible<T>(
  operation: Promise<T>,
  signal: AbortSignal
): Promise<T> {
  let abort: () => void
  return new Promise<T>((resolve, reject) => {
    abort = () => reject(signal.reason)
    operation.then(resolve, reject)
    if (signal.aborted) abort()
    else signal.addEventListener("abort", abort, { once: true })
  }).finally(() => signal.removeEventListener("abort", abort))
}

export function jobCompletion(child: ManagedProcess): Promise<JobResult> {
  return new Promise((resolve) => {
    let spawned = false
    child.once("spawn", () => {
      spawned = true
    })
    // The native adapter emits exit only after the entire job and output relay close.
    child.once("exit", (code: number | null) => resolve({ kind: "exit", code }))
    child.once("ownershipLost", () => resolve({ kind: "ownership-lost" }))
    child.on("error", () =>
      resolve({ kind: spawned ? "ownership-lost" : "launch-failed" })
    )
  })
}

export async function stopPreparationJob(
  adapter: ProcessAdapter,
  child: ManagedProcess,
  completion: Promise<JobResult>,
  gracefulMs: number,
  forcedMs: number
): Promise<boolean> {
  const wait = async (force: boolean, timeout: number) => {
    const signal = AbortSignal.timeout(timeout)
    try {
      await interruptible(adapter.terminateTree(child, force), signal)
      return await interruptible(completion, signal)
    } catch {
      return null
    }
  }
  const result = (await wait(false, gracefulMs)) ?? (await wait(true, forcedMs))
  return result !== null && result.kind !== "ownership-lost"
}
