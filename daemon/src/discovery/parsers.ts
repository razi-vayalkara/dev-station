import { createRequire } from "node:module"
import { Worker } from "node:worker_threads"
import { discoveryLimits } from "../../../lib/contracts/discovery.ts"
import type { Manifest, ManifestReader } from "./manifest-reader.ts"

type ObjectMap = Record<string, unknown>

const { load, FAILSAFE_SCHEMA } = createRequire(import.meta.url)("js-yaml") as {
  load: (
    input: string,
    options: {
      schema: unknown
      maxDepth: number
      maxTotalMergeKeys: number
      onWarning: () => never
      listener: (
        event: string,
        state: { anchor: string | null; tag: string | null }
      ) => void
    }
  ) => unknown
  FAILSAFE_SCHEMA: unknown
}

export function record(value: unknown): ObjectMap {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as ObjectMap)
    : {}
}

export function string(value: unknown, size = 120) {
  return typeof value === "string" &&
    value.length <= size &&
    /^[^\p{Cc}\p{Cf}]+$/u.test(value)
    ? value
    : null
}

export function version(value: unknown) {
  const text = string(value, discoveryLimits.version)
  return text && /^[A-Za-z0-9.+^~<>=* |,!_-]+$/.test(text) ? text : null
}

function reject(): never {
  throw new Error("Unsupported manifest structure.")
}

function yaml(input: string, check: () => void) {
  return load(input, {
    schema: FAILSAFE_SCHEMA,
    maxDepth: 24,
    maxTotalMergeKeys: 0,
    onWarning: reject,
    listener(event, state) {
      check()
      if (
        event === "close" &&
        (state.anchor || (state.tag && state.tag !== "?"))
      )
        reject()
    },
  })
}

function bounded(value: unknown) {
  const stack = [{ value, depth: 0 }]
  const seen = new WeakSet<object>()
  let count = 1
  while (stack.length) {
    const item = stack.pop()!
    if (item.depth > 24) reject()
    if (item.value && typeof item.value === "object") {
      if (seen.has(item.value)) reject()
      seen.add(item.value)
      for (const child of Object.values(item.value)) {
        if (++count > 20_000) reject()
        stack.push({ value: child, depth: item.depth + 1 })
      }
    }
  }
}

export function parse(
  reader: ManifestReader,
  manifest: Manifest | null,
  format: "json" | "yaml"
): ObjectMap | null {
  if (manifest?.content === undefined) return null
  try {
    const input = manifest.content
    const result: unknown =
      format === "json" ? JSON.parse(input) : yaml(input, reader.check)
    if (record(result) !== result) reject()
    bounded(result)
    manifest.file.status = "parsed"
    return result as ObjectMap
  } catch {
    reader.check()
    manifest.file.status = "malformed"
    reader.warn("MALFORMED_MANIFEST", manifest.file.path)
    return null
  }
}

const tomlWorker = `
  const { parentPort, workerData } = require("node:worker_threads")
  ;(async () => {
    const { parseTOML } = await import(workerData.parser)
    const data = parseTOML(workerData.input)
    // Bound structured-clone work before sending a parsed object to the daemon.
    const stack = [{ value: data, depth: 0 }]
    let count = 1
    while (stack.length) {
      const { value, depth } = stack.pop()
      if (depth > 24) throw new Error()
      if (!value || typeof value !== "object") continue
      for (const child of Object.values(value)) {
        if (++count > 20000) throw new Error()
        stack.push({ value: child, depth: depth + 1 })
      }
    }
    parentPort.postMessage({ data })
  })().catch(() => parentPort.postMessage({}))
`

export async function parseToml(
  reader: ManifestReader,
  manifest: Manifest | null
): Promise<ObjectMap | null> {
  if (manifest?.content === undefined) return null
  reader.check()
  const signal = reader.signal ?? AbortSignal.timeout(3_500)
  let worker: Worker | undefined
  let abort: (() => void) | undefined
  try {
    signal.throwIfAborted()
    worker = new Worker(tomlWorker, {
      eval: true,
      env: {},
      execArgv: [],
      workerData: {
        input: manifest.content,
        parser: import.meta.resolve("confbox/toml"),
      },
    })
    const data: unknown = await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
      worker!.once("message", (message) => resolve(message.data))
      worker!.once("error", reject)
      worker!.once("exit", () => reject(new Error("TOML parser stopped.")))
    })
    reader.check()
    if (record(data) !== data) reject()
    manifest.file.status = "parsed"
    return data as ObjectMap
  } catch {
    reader.check()
    manifest.file.status = "malformed"
    reader.warn("MALFORMED_MANIFEST", manifest.file.path)
    return null
  } finally {
    if (abort) signal.removeEventListener("abort", abort)
    await worker?.terminate()
    reader.check()
  }
}

export function plain(manifest: Manifest | null) {
  if (manifest?.content === undefined) return null
  manifest.file.status = "parsed"
  return manifest.content
}
