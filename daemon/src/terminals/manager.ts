import { randomUUID } from "node:crypto"
import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { EventEmitter } from "node:events"
import type {
  TerminalCreateInput,
  TerminalSession,
} from "../../../lib/contracts/terminals.ts"
import { getProject } from "../../../lib/persistence/projects.ts"
import { NativeTerminal } from "./native.ts"
import {
  buildPowershellArguments,
  powershell,
  powershellArguments,
} from "./powershell.ts"
import { createChildEnvironment } from "../process/environment.ts"
import {
  inspectDirectory,
  inspectRegisteredProjectRoot,
} from "../services/filesystem.ts"

const MAX_SESSIONS = 16,
  MAX_PROJECT_SESSIONS = 4,
  MAX_PENDING = 4,
  MAX_RETAINED = 2 * 1024 * 1024
const COMPLETED_TTL_MS = 5 * 60_000,
  DETACHED_TTL_MS = 30 * 60_000

interface OutputChunk {
  sequence: number
  data: Buffer
}
interface Runtime {
  metadata: TerminalSession
  native: NativeTerminal
  output: OutputChunk[]
  outputBytes: number
  sequence: number
  evicted: boolean
  attachmentId?: string
  detachedTimer?: ReturnType<typeof setTimeout>
  cleanupTimer?: ReturnType<typeof setTimeout>
  deleted?: boolean
  forceTimer?: ReturnType<typeof setTimeout>
  closed: Promise<void>
}

export class TerminalManagerError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400
  ) {
    super(message)
    this.name = "TerminalManagerError"
  }
}

export class TerminalManager extends EventEmitter {
  private readonly sessions = new Map<string, Runtime>()
  private pending = 0
  private readonly startingProjects = new Map<string, number>()
  private readonly removingProjects = new Set<string>()
  private shuttingDown = false
  private workloadRevision = 0

  workload() {
    return {
      revision: this.workloadRevision,
      pending: Math.max(
        0,
        this.pending -
          [...this.sessions.values()].filter(
            ({ metadata }) => metadata.status === "STARTING"
          ).length
      ),
      entries: this.list()
        .filter(({ status }) => !["EXITED", "FAILED"].includes(status))
        .map(({ instanceId, name, status }) => ({ instanceId, name, status })),
    }
  }

  list(): TerminalSession[] {
    return [...this.sessions.values()]
      .filter((runtime) => !runtime.deleted)
      .map((runtime) => structuredClone(runtime.metadata))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }
  activeCount(): number {
    return [...this.sessions.values()].filter((runtime) =>
      this.reservesCapacity(runtime)
    ).length
  }
  get(id: string): TerminalSession {
    const runtime = this.required(id)
    return structuredClone(runtime.metadata)
  }
  async withProjectRemoval<T>(
    projectId: string,
    operation: () => Promise<T>
  ): Promise<T> {
    if (
      this.removingProjects.has(projectId) ||
      this.startingProjects.has(projectId) ||
      [...this.sessions.values()].some(
        (r) => r.metadata.projectId === projectId && this.reservesCapacity(r)
      )
    ) {
      throw new TerminalManagerError(
        "PROJECT_HAS_TERMINALS",
        "Terminate associated terminals before removing this project.",
        409
      )
    }
    this.removingProjects.add(projectId)
    try {
      return await operation()
    } finally {
      this.removingProjects.delete(projectId)
    }
  }

  async create(
    input: TerminalCreateInput,
    requestSignal?: AbortSignal,
    prepareLaunch?: (
      environment: NodeJS.ProcessEnv,
      signal: AbortSignal
    ) => Promise<{
      directory: string
      executable: string
      args: string[]
    }>
  ): Promise<TerminalSession> {
    if (this.shuttingDown)
      throw new TerminalManagerError(
        "DAEMON_SHUTTING_DOWN",
        "The daemon is shutting down.",
        503
      )
    const active = [...this.sessions.values()].filter(
      (r) => this.reservesCapacity(r) && r.metadata.status !== "STARTING"
    )
    const projectId = input.projectId
    if (projectId && this.removingProjects.has(projectId))
      throw new TerminalManagerError(
        "PROJECT_REMOVING",
        "The project is being removed.",
        409
      )
    if (active.length + this.pending >= MAX_SESSIONS)
      throw new TerminalManagerError(
        "TERMINAL_LIMIT",
        "The active terminal limit has been reached.",
        429
      )
    if (
      projectId &&
      active.filter((r) => r.metadata.projectId === projectId).length +
        (this.startingProjects.get(projectId) ?? 0) >=
        MAX_PROJECT_SESSIONS
    )
      throw new TerminalManagerError(
        "PROJECT_TERMINAL_LIMIT",
        "The project terminal limit has been reached.",
        429
      )
    if (this.pending >= MAX_PENDING)
      throw new TerminalManagerError(
        "TERMINAL_CREATION_BUSY",
        "Too many terminals are starting.",
        429
      )
    this.pending++
    this.workloadRevision++
    const deadline = AbortSignal.timeout(4_000)
    const signal = requestSignal
      ? AbortSignal.any([requestSignal, deadline])
      : deadline
    if (projectId)
      this.startingProjects.set(
        projectId,
        (this.startingProjects.get(projectId) ?? 0) + 1
      )
    try {
      signal?.throwIfAborted()
      const env = createChildEnvironment(process.env)
      const baseDirectory = prepareLaunch
        ? undefined
        : await this.resolveDirectory(input.projectId)
      if (
        process.platform !== "win32" ||
        !(await stat(powershell).catch(() => undefined))?.isFile()
      )
        throw new TerminalManagerError(
          "SHELL_UNAVAILABLE",
          "Windows PowerShell is unavailable.",
          503
        )
      const launch = await prepareLaunch?.(env, signal)
      const directory = launch?.directory ?? baseDirectory!
      signal?.throwIfAborted()
      if (this.shuttingDown)
        throw new TerminalManagerError(
          "DAEMON_SHUTTING_DOWN",
          "The daemon is shutting down.",
          503
        )
      const now = new Date().toISOString(),
        id = randomUUID(),
        instanceId = randomUUID()
      const dimensions = input.dimensions ?? { columns: 120, rows: 30 }
      const metadata: TerminalSession = {
        id,
        instanceId,
        name:
          input.name ?? (input.projectId ? "Project PowerShell" : "PowerShell"),
        projectId: input.projectId ?? null,
        startingDirectory: directory,
        shell: "WINDOWS_POWERSHELL",
        status: "STARTING",
        createdAt: now,
        lastActivityAt: now,
        attached: false,
        dimensions,
        exit: null,
      }
      const native = new NativeTerminal({
        executable: powershell,
        arguments: launch
          ? buildPowershellArguments(launch)
          : powershellArguments,
        cwd: directory,
        columns: dimensions.columns,
        rows: dimensions.rows,
        env,
      })
      const closed = new Promise<void>((resolve) =>
        native.once("exit", () => resolve())
      )
      const runtime: Runtime = {
        metadata,
        native,
        output: [],
        outputBytes: 0,
        sequence: 0,
        evicted: false,
        closed,
      }
      this.sessions.set(id, runtime)
      this.bind(runtime)
      try {
        await new Promise<void>((resolve, reject) => {
          const abort = () => finish(false)
          const ready = () => finish(true)
          function finish(success: boolean) {
            signal.removeEventListener("abort", abort)
            native
              .off("ready", ready)
              .off("startupError", abort)
              .off("exit", abort)
            if (success) resolve()
            else
              reject(
                new TerminalManagerError(
                  "TERMINAL_START_FAILED",
                  "PowerShell startup did not complete.",
                  503
                )
              )
          }
          native
            .once("ready", ready)
            .once("startupError", abort)
            .once("exit", abort)
          signal.addEventListener("abort", abort, { once: true })
          if (signal.aborted) abort()
        })
        signal?.throwIfAborted()
        if (this.shuttingDown)
          throw new TerminalManagerError(
            "DAEMON_SHUTTING_DOWN",
            "The daemon is shutting down.",
            503
          )
        metadata.status = "DETACHED"
        this.scheduleDetached(runtime)
      } catch (error) {
        await this.terminate(id)
        throw error
      }
      return structuredClone(metadata)
    } finally {
      this.pending--
      if (projectId) {
        const count = (this.startingProjects.get(projectId) ?? 1) - 1
        if (count) this.startingProjects.set(projectId, count)
        else this.startingProjects.delete(projectId)
      }
    }
  }

  rename(id: string, name: string): TerminalSession {
    const runtime = this.required(id)
    runtime.metadata.name = name
    runtime.metadata.lastActivityAt = new Date().toISOString()
    return structuredClone(runtime.metadata)
  }
  readOutput(id: string, sequence: number) {
    const runtime = this.required(id)
    const first = runtime.output[0]?.sequence ?? runtime.sequence + 1
    return sequence < first ? null : runtime.output[sequence - first]
  }

  attach(id: string) {
    if (this.shuttingDown)
      throw new TerminalManagerError(
        "DAEMON_SHUTTING_DOWN",
        "The daemon is shutting down.",
        503
      )
    const runtime = this.required(id)
    if (!["RUNNING", "DETACHED"].includes(runtime.metadata.status))
      throw new TerminalManagerError(
        "TERMINAL_NOT_RUNNING",
        "The terminal is not running.",
        409
      )
    if (runtime.attachmentId)
      throw new TerminalManagerError(
        "TERMINAL_ALREADY_ATTACHED",
        "The terminal already has a controlling viewer.",
        409
      )
    runtime.attachmentId = randomUUID()
    runtime.metadata.attached = true
    runtime.metadata.status = "RUNNING"
    clearTimeout(runtime.detachedTimer)
    return {
      attachmentId: runtime.attachmentId,
      snapshot: {
        metadata: structuredClone(runtime.metadata),
        gap: runtime.evicted,
        latestSequence: runtime.sequence,
      },
    }
  }
  detach(id: string, attachmentId: string) {
    const runtime = this.sessions.get(id)
    if (!runtime || runtime.attachmentId !== attachmentId) return
    runtime.attachmentId = undefined
    runtime.metadata.attached = false
    if (runtime.metadata.status === "RUNNING")
      runtime.metadata.status = "DETACHED"
    this.scheduleDetached(runtime)
  }
  input(id: string, attachmentId: string, data: Buffer) {
    const runtime = this.authorized(id, attachmentId)
    if (data.byteLength > 65_536 || !runtime.native.write(data))
      throw new TerminalManagerError(
        "INPUT_REJECTED",
        "Terminal input could not be accepted.",
        429
      )
    runtime.metadata.lastActivityAt = new Date().toISOString()
  }
  resize(id: string, attachmentId: string, columns: number, rows: number) {
    const runtime = this.authorized(id, attachmentId)
    if (!runtime.native.resize(columns, rows))
      throw new TerminalManagerError(
        "RESIZE_REJECTED",
        "Terminal resize could not be accepted.",
        409
      )
  }
  async terminate(id: string): Promise<TerminalSession> {
    const runtime = this.required(id)
    if (!runtime.metadata.exit && runtime.metadata.status !== "TERMINATING") {
      runtime.metadata.status = "TERMINATING"
      clearTimeout(runtime.detachedTimer)
      runtime.native.terminate()
      runtime.forceTimer = setTimeout(() => runtime.native.force(), 2_000)
      runtime.forceTimer.unref()
    }
    await runtime.closed
    return structuredClone(runtime.metadata)
  }

  async delete(id: string): Promise<void> {
    const runtime = this.required(id)
    const terminal = await this.terminate(id)
    if (!terminal.exit?.cleanupVerified)
      throw new TerminalManagerError(
        "TERMINAL_CLEANUP_UNVERIFIED",
        "The helper closed without confirming cleanup.",
        409
      )
    runtime.deleted = true
  }

  beginShutdown() {
    this.shuttingDown = true
  }
  async shutdown() {
    this.beginShutdown()
    const outcomes = await Promise.allSettled(
      [...this.sessions.values()]
        .filter((r) => !["EXITED", "FAILED"].includes(r.metadata.status))
        .map((r) => this.terminate(r.metadata.id))
    )
    return {
      verified:
        this.pending === 0 &&
        outcomes.every(
          (result) =>
            result.status === "fulfilled" && result.value.exit?.cleanupVerified
        ),
    }
  }

  private bind(runtime: Runtime) {
    runtime.native.on("inputAccepted", (bytes: number) =>
      this.emit("inputAccepted", runtime.metadata.id, bytes)
    )
    runtime.native.on("controlError", (code: number) =>
      this.emit("controlError", runtime.metadata.id, code)
    )
    runtime.native.on("protocolError", (reason: string) =>
      this.emit("protocolError", runtime.metadata.id, reason)
    )
    runtime.native.on("ownershipLost", (error: Error) =>
      this.emit("ownershipLost", runtime.metadata.id, error.message)
    )
    runtime.native.on("resized", (columns: number, rows: number) => {
      runtime.metadata.dimensions = { columns, rows }
    })
    runtime.native.on("data", (data: Buffer) => {
      runtime.sequence++
      runtime.output.push({ sequence: runtime.sequence, data })
      runtime.outputBytes += data.byteLength
      while (
        runtime.outputBytes > MAX_RETAINED ||
        runtime.output.length > 4096
      ) {
        runtime.outputBytes -= runtime.output.shift()!.data.byteLength
        runtime.evicted = true
      }
      runtime.metadata.lastActivityAt = new Date().toISOString()
      this.emit(
        "output",
        runtime.metadata.id,
        runtime.sequence,
        data,
        runtime.attachmentId
      )
    })
    runtime.native.once("exit", (code: number, verified: boolean) => {
      clearTimeout(runtime.detachedTimer)
      clearTimeout(runtime.forceTimer)
      runtime.metadata.status = verified
        ? "EXITED"
        : runtime.native.pid
          ? "UNKNOWN"
          : "FAILED"
      runtime.metadata.attached = false
      runtime.attachmentId = undefined
      runtime.metadata.exit = {
        code,
        at: new Date().toISOString(),
        cleanupVerified: verified,
      }
      this.emit("exit", runtime.metadata.id, runtime.metadata.exit)
      if (runtime.metadata.status === "UNKNOWN") {
        runtime.output = []
        runtime.outputBytes = 0
        return
      }
      const completed = [...this.sessions.values()].filter(
        (item) => item.metadata.exit && item.metadata.status !== "UNKNOWN"
      )
      if (completed.length > 32) {
        clearTimeout(completed[0].cleanupTimer)
        this.sessions.delete(completed[0].metadata.id)
      }
      runtime.cleanupTimer = setTimeout(
        () => this.sessions.delete(runtime.metadata.id),
        COMPLETED_TTL_MS
      )
      runtime.cleanupTimer.unref()
    })
  }
  private async resolveDirectory(projectId?: string): Promise<string> {
    const path = projectId ? (await getProject(projectId))?.rootPath : homedir()
    if (!path)
      throw new TerminalManagerError(
        "PROJECT_NOT_FOUND",
        "Project not found.",
        404
      )
    try {
      return projectId
        ? await inspectRegisteredProjectRoot(path)
        : (await inspectDirectory(path)).displayPath
    } catch {
      throw new TerminalManagerError(
        "DIRECTORY_UNAVAILABLE",
        "The terminal starting directory is unavailable.",
        409
      )
    }
  }
  private required(id: string) {
    const runtime = this.sessions.get(id)
    if (!runtime)
      throw new TerminalManagerError(
        "TERMINAL_NOT_FOUND",
        "Terminal not found.",
        404
      )
    return runtime
  }
  private reservesCapacity(runtime: Runtime) {
    return !runtime.metadata.exit || runtime.metadata.status === "UNKNOWN"
  }
  private authorized(id: string, attachmentId: string) {
    const runtime = this.required(id)
    if (
      runtime.attachmentId !== attachmentId ||
      runtime.metadata.status !== "RUNNING"
    )
      throw new TerminalManagerError(
        "STALE_ATTACHMENT",
        "This terminal attachment no longer controls the session.",
        409
      )
    return runtime
  }
  private scheduleDetached(runtime: Runtime) {
    clearTimeout(runtime.detachedTimer)
    runtime.detachedTimer = setTimeout(() => {
      if (!runtime.attachmentId && runtime.metadata.status === "DETACHED")
        void this.terminate(runtime.metadata.id)
    }, DETACHED_TTL_MS)
    runtime.detachedTimer.unref?.()
  }
}

export const TERMINAL_LIMITS = {
  activeGlobal: MAX_SESSIONS,
  activePerProject: MAX_PROJECT_SESSIONS,
  pendingCreations: MAX_PENDING,
  retainedBytes: MAX_RETAINED,
  inputBytes: 65_536,
  dimensions: { columns: 500, rows: 200 },
  detachedTtlMs: DETACHED_TTL_MS,
}
