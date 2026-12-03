import { spawn, type ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync } from "node:fs"
import { PassThrough, type Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { ProcessControlError } from "./errors.ts"

export interface SpawnSpecification {
  executable: string
  arguments: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  requireJob?: boolean
}

export interface ManagedProcess extends EventEmitter {
  readonly pid?: number
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  containsPid?(pid: number, creationTime?: string): Promise<boolean | null>
}

export interface ProcessAdapter {
  spawn(specification: SpawnSpecification): ManagedProcess
  terminateTree(child: ManagedProcess, force: boolean): Promise<boolean>
}

class WindowsExecution extends EventEmitter implements ManagedProcess {
  pid?: number
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  exitCode: number | null = null
  readonly signalCode = null
  private readonly supervisor: ChildProcess
  private readonly membership = new Map<string, (result: boolean | null) => void>()
  private membershipSequence = 0

  constructor(executable: string, specification: SpawnSpecification) {
    super()
    const supervisor = spawn(executable, [specification.executable, ...specification.arguments], {
      cwd: specification.cwd,
      env: specification.env,
      shell: false,
      windowsHide: true,
      // The control pipe defines the supervisor lifetime even if libuv's
      // implicit parent job is unavailable.
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
    })
    this.supervisor = supervisor
    let pending = ""
    let verifiedExit: number | undefined
    let startupError: Error | undefined
    let protocolFailed = false
    const timer = setTimeout(() => {
      protocolFailed = true
      supervisor.kill()
    }, 5_000)
    supervisor.stdin.on("error", () => { /* Close determines whether the outcome is verified. */ })
    supervisor.on("error", (error) => { startupError = error })
    supervisor.stdout.setEncoding("ascii")
    supervisor.stdout.on("data", (chunk: string) => {
      if (protocolFailed) return
      const lines = (pending + chunk).split("\n")
      pending = lines.pop() ?? ""
      for (const line of lines) {
        const match = /^([SREFUODM]) ([A-Za-z0-9+/=]+)\r?$/.exec(line)
        if (!match || line.length > 4_100) { protocolFailed = true; break }
        const [, kind, value] = match
        if (kind === "M") {
          const decoded = Buffer.from(value, "base64").toString("utf8")
          const response = /^([A-Za-z0-9-]{1,64})\|([012])$/.exec(decoded)
          if (!response) { protocolFailed = true; break }
          const resolve = this.membership.get(response[1])
          if (resolve) {
            this.membership.delete(response[1])
            resolve(response[2] === "2" ? null : response[2] === "1")
          }
          continue
        }
        if ((kind === "O" || kind === "D") && this.pid !== undefined) {
          const stream = kind === "O" ? this.stdout : this.stderr
          stream.write(Buffer.from(value, "base64"))
          continue
        }
        const number = /^\d+$/.test(value) ? Number(value) : NaN
        if (!Number.isSafeInteger(number) || number > 0xffffffff) { protocolFailed = true; break }
        if (kind === "S" && number > 0 && !this.pid) {
          clearTimeout(timer)
          this.pid = number
          this.emit("spawn")
        } else if (kind === "R" && this.pid) {
          this.emit("rootExit", number)
        } else if (kind === "E" && this.pid) {
          verifiedExit = number
        } else if (kind === "F" && !this.pid) {
          startupError = new Error(`Windows refused job setup or process creation (error ${number}).`)
        } else {
          protocolFailed = true
          break
        }
      }
      if (pending.length > 4_100 || protocolFailed) {
        protocolFailed = true
        supervisor.kill()
      }
    })
    supervisor.once("close", (code) => {
      clearTimeout(timer)
      for (const resolve of this.membership.values()) resolve(null)
      this.membership.clear()
      this.stdout.end()
      this.stderr.end()
      if (!protocolFailed && pending === "" && code === 0 && verifiedExit !== undefined) {
        this.exitCode = verifiedExit
        this.emit("exit", verifiedExit)
      } else if (!protocolFailed && !this.pid && startupError) {
        this.emit("error", startupError)
      } else {
        this.emit("ownershipLost")
        if (!this.pid) this.emit("error", new Error("Windows job startup could not be verified."))
      }
    })
  }

  requestStop(): boolean {
    if (!this.supervisor.stdin?.writable) return false
    this.supervisor.stdin.write("S\n")
    return true
  }

  containsPid(pid: number, creationTime = "0"): Promise<boolean | null> {
    if (!Number.isSafeInteger(pid) || pid <= 0 || !/^\d{1,20}$/.test(creationTime) ||
      !this.supervisor.stdin?.writable || this.membership.size >= 16) return Promise.resolve(null)
    const input = this.supervisor.stdin
    const request = `${Date.now().toString(36)}-${(++this.membershipSequence).toString(36)}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.membership.delete(request)
        resolve(null)
      }, 750)
      this.membership.set(request, (result) => { clearTimeout(timer); resolve(result) })
      input.write(`Q ${request} ${pid} ${creationTime}\n`, (error) => {
        if (!error) return
        const pending = this.membership.get(request)
        this.membership.delete(request)
        pending?.(null)
      })
    })
  }

  abortSupervisor(): boolean {
    // ChildProcess.kill uses the live libuv process handle on Windows.
    // Kill-on-close still applies, but without a job-empty record the daemon
    // conservatively treats the execution result as unverified.
    return this.supervisor.kill()
  }
}

function supervisorPath(): string {
  // The first path is relative to emitted JS. The second serves TS source execution.
  for (const relative of ["../../windows/DevStation.JobSupervisor.exe", "../../../dist/daemon/windows/DevStation.JobSupervisor.exe"]) {
    const candidate = fileURLToPath(new URL(relative, import.meta.url))
    if (existsSync(candidate)) return candidate
  }
  throw new ProcessControlError("PROCESS_START_FAILED", "Windows job supervisor missing. Run npm.cmd run daemon:build:supervisor.")
}

export class NodeProcessAdapter implements ProcessAdapter {
  spawn(specification: SpawnSpecification): ManagedProcess {
    if (process.platform === "win32") {
      return new WindowsExecution(supervisorPath(), specification)
    }
    if (specification.requireJob)
      throw new ProcessControlError(
        "PROCESS_START_FAILED",
        "Preparation requires the Windows Job Supervisor."
      )
    return spawn(specification.executable, specification.arguments, {
      cwd: specification.cwd, env: specification.env, shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    })
  }

  async terminateTree(child: ManagedProcess, force: boolean): Promise<boolean> {
    if (child instanceof WindowsExecution) return force ? child.abortSupervisor() : child.requestStop()
    if (process.platform === "win32") return false
    return (child as ChildProcess).kill(force ? "SIGKILL" : "SIGTERM")
  }
}
