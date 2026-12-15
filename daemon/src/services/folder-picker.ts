import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import {
  FOLDER_PICKER_LIFETIME_MS, folderPickerResponseSchema,
  type FolderPickerRequest, type FolderPickerResult,
} from "../../../lib/contracts/folder-picker.ts"
import { getProject } from "../../../lib/persistence/projects.ts"
import { inspectDirectory, inspectServiceDirectory } from "./filesystem.ts"

const helper = fileURLToPath(new URL("../../../dist/daemon/windows/DevStation.FolderPicker.exe", import.meta.url))
const compiledHelper = fileURLToPath(new URL("../../windows/DevStation.FolderPicker.exe", import.meta.url))
export const folderPickerExecutable = import.meta.url.endsWith(".ts") ? helper : compiledHelper

export function decodeFolderPickerOutput(code: number | null, output: string): FolderPickerResult {
  if (code === 1 && !output) return { status: "cancelled" }
  if (code === 3 && !output) return { status: "unavailable" }
  if (code !== 0 || !output) return { status: "failed" }
  try {
    const bytes = Buffer.from(output, "base64")
    if (bytes.toString("base64") !== output) return { status: "failed" }
    const path = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    const parsed = folderPickerResponseSchema.safeParse({ ok: true, data: { status: "selected", path } })
    return parsed.success ? parsed.data.data : { status: "failed" }
  } catch {
    return { status: "failed" }
  }
}

function runHelper(hint: string | undefined, signal: AbortSignal): Promise<FolderPickerResult> {
  if (process.platform !== "win32" || process.arch !== "x64") return Promise.resolve({ status: "unavailable" })
  return new Promise((resolve) => {
    const child = spawn(folderPickerExecutable, hint ? [hint] : [], {
      shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      env: {
        NODE_ENV: "production",
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
          /^(SystemRoot|windir|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP)$/i.test(name))),
      },
    })
    let output = ""
    let failure: FolderPickerResult | undefined
    const stop = () => { child.stdin.destroy(); child.kill() }
    child.stdin.on("error", () => undefined)
    child.on("error", (error: NodeJS.ErrnoException) => {
      failure = { status: error.code === "ENOENT" ? "unavailable" : "failed" }
    })
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure) return
      if (output.length + chunk.length > 24 * 1024) {
        failure = { status: "failed" }
        stop()
      } else output += chunk.toString("latin1")
    })
    child.once("close", (code) => {
      signal.removeEventListener("abort", stop)
      resolve(failure ?? decodeFolderPickerOutput(code, output))
    })
    signal.addEventListener("abort", stop, { once: true })
    if (signal.aborted) stop()
  })
}

export class FolderPicker {
  private busy = false
  private pending?: Promise<FolderPickerResult>
  private readonly stopping = new AbortController()

  constructor(
    private readonly launch = runHelper,
    private readonly directory = inspectDirectory,
    private readonly projectRoot = async (id: string) => (await getProject(id))?.rootPath,
  ) {}

  stop() { this.stopping.abort() }

  async shutdown() {
    this.stop()
    await this.pending
  }

  async select(input: FolderPickerRequest, requestSignal: AbortSignal): Promise<FolderPickerResult> {
    if (this.stopping.signal.aborted) return { status: "unavailable" }
    if (requestSignal.aborted) return { status: "cancelled" }
    if (this.busy) return { status: "busy" }
    this.busy = true
    const deadline = AbortSignal.timeout(FOLDER_PICKER_LIFETIME_MS)
    const signal = AbortSignal.any([requestSignal, this.stopping.signal, deadline])
    let cancel!: () => void
    const cancelled = new Promise<FolderPickerResult>((resolve) => {
      cancel = () => resolve({ status: deadline.aborted ? "expired" : "cancelled" })
      signal.addEventListener("abort", cancel, { once: true })
    })
    const work = this.perform(input, signal).catch((): FolderPickerResult => ({ status: "failed" }))
      .finally(() => {
        this.busy = false
        this.pending = undefined
      })
    this.pending = work
    try { return await Promise.race([work, cancelled]) }
    finally { signal.removeEventListener("abort", cancel) }
  }

  private async perform(input: FolderPickerRequest, signal: AbortSignal): Promise<FolderPickerResult> {
    const root = input.projectId ? await this.projectRoot(input.projectId) : undefined
    if (input.projectId && !root) return { status: "invalid_hint" }
    const inspect = (path: string) => root ? inspectServiceDirectory(root, path) : this.directory(path)
    let hint: string | undefined
    try {
      const initial = input.initialDirectory ?? root
      if (initial) hint = (await inspect(initial)).displayPath
    } catch { return { status: "invalid_hint" } }
    signal.throwIfAborted()
    const result = await this.launch(hint, signal)
    signal.throwIfAborted()
    if (result.status !== "selected") return result
    try {
      const selected = await inspect(result.path)
      signal.throwIfAborted()
      return { status: "selected", path: selected.displayPath }
    } catch { return { status: "invalid_selection" } }
  }
}
