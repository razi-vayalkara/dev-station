import { spawn, type ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"

export interface TerminalNativeOptions {
  executable: string
  arguments: string[]
  cwd: string
  columns: number
  rows: number
  env: Record<string, string | undefined>
}

export class NativeTerminal extends EventEmitter {
  readonly process: ChildProcess
  pid?: number
  private stopped = false
  private readonly writes: number[] = []
  private queuedBytes = 0
  private resizePending = false
  private nextSize?: [number, number]
  private progress?: ReturnType<typeof setTimeout>

  constructor(options: TerminalNativeOptions) {
    super()
    const helper = terminalSupervisorPath()
    const args = Buffer.from(options.arguments.join("\0"), "utf8").toString(
      "base64"
    )
    this.process = spawn(
      helper,
      [
        options.executable,
        options.cwd,
        String(options.columns),
        String(options.rows),
        args,
      ],
      {
        cwd: options.cwd,
        env: options.env as NodeJS.ProcessEnv,
        shell: false,
        windowsHide: true,
        detached: true,
        stdio: ["pipe", "pipe", "ignore"],
      }
    )
    const input = this.process.stdin!
    const output = this.process.stdout!
    let pending = ""
    let finalCode: number | undefined
    let failed = false
    const deadline = setTimeout(() => {
      failed = true
      this.process.kill()
    }, 5_000)
    input.on("error", () => undefined)
    output.setEncoding("ascii")
    output.on("data", (chunk: string) => {
      const lines = (pending + chunk).split("\n")
      pending = lines.pop() ?? ""
      for (const raw of lines) {
        const line = raw.replace(/\r$/, "")
        const match = /^([ACZSOREFU]) ([A-Za-z0-9+/=]+)$/.exec(line)
        if (!match || line.length > 12_000) {
          failed = true
          this.process.kill()
          return
        }
        const [, kind, value] = match
        if (kind === "O") {
          if (this.pid) this.emit("data", Buffer.from(value, "base64"))
          continue
        }
        const number = /^\d+$/.test(value) ? Number(value) : NaN
        if (!Number.isSafeInteger(number) || number > 0xffffffff) {
          failed = true
          this.emit("protocolError", `number:${kind}:${value}`)
          this.process.kill()
          return
        }
        if (kind === "C" && this.pid) this.emit("controlError", number)
        else if (kind === "A" && this.pid && this.writes[0] === number) {
          this.writes.shift()
          this.queuedBytes -= number
          this.trackProgress()
          this.emit("inputAccepted", number)
        } else if (kind === "Z" && this.pid && this.resizePending) {
          this.resizePending = false
          if (number)
            this.emit("resized", Math.floor(number / 256), number % 256)
          const next = this.nextSize
          this.nextSize = undefined
          if (next) this.resize(...next)
          this.trackProgress()
        } else if (kind === "S" && number > 0 && !this.pid) {
          clearTimeout(deadline)
          this.pid = number
          this.emit("ready", number)
        } else if (kind === "R" && this.pid) this.emit("rootExit", number)
        else if (kind === "E" && this.pid) finalCode = number
        else if (kind === "F" && !this.pid)
          this.emit(
            "startupError",
            new Error(`ConPTY startup failed (Windows error ${number}).`)
          )
        else if (kind === "U")
          this.emit(
            "ownershipLost",
            new Error(`ConPTY ownership failed (Windows error ${number}).`)
          )
        else {
          failed = true
          this.emit("protocolError", `state:${kind}:${value}`)
          this.process.kill()
          return
        }
      }
      if (pending.length > 12_000) {
        failed = true
        this.process.kill()
      }
    })
    this.process.once("error", (error) => this.emit("startupError", error))
    this.process.once("close", (code) => {
      clearTimeout(deadline)
      clearTimeout(this.progress)
      if (!failed && pending === "" && code === 0 && finalCode !== undefined)
        this.emit("exit", finalCode, true)
      else this.emit("exit", finalCode ?? 1, false)
    })
  }

  write(data: Buffer): boolean {
    if (
      !this.pid ||
      this.stopped ||
      !this.process.stdin?.writable ||
      !data.byteLength ||
      data.byteLength > 65_536 ||
      this.queuedBytes + data.byteLength > 128 * 1024 ||
      this.writes.length >= 64
    )
      return false
    this.queuedBytes += data.byteLength
    this.writes.push(data.byteLength)
    this.process.stdin.write(`I ${data.toString("base64")}\n`)
    if (!this.progress) this.trackProgress()
    return true
  }
  resize(columns: number, rows: number): boolean {
    if (!this.pid || this.stopped || !this.process.stdin?.writable) return false
    if (this.resizePending) {
      this.nextSize = [columns, rows]
      return true
    }
    this.resizePending = true
    this.process.stdin.write(`Z ${columns} ${rows}\n`)
    if (!this.progress) this.trackProgress()
    return true
  }
  private trackProgress() {
    clearTimeout(this.progress)
    this.progress =
      this.writes.length || this.resizePending
        ? setTimeout(() => this.terminate(), 30_000)
        : undefined
    this.progress?.unref()
  }
  terminate(): boolean {
    if (this.stopped) return true
    this.stopped = true
    if (!this.process.stdin?.writable) return false
    this.process.stdin.end("S\n")
    return true
  }
  force(): boolean {
    this.stopped = true
    return this.process.kill()
  }
}

function terminalSupervisorPath(): string {
  for (const relative of [
    "../../windows/DevStation.TerminalSupervisor.exe",
    "../../../dist/daemon/windows/DevStation.TerminalSupervisor.exe",
  ]) {
    const candidate = fileURLToPath(new URL(relative, import.meta.url))
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    "Windows terminal supervisor missing. Run npm.cmd run daemon:build:supervisor."
  )
}
