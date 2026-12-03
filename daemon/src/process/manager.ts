import { randomUUID } from "node:crypto"

import type { Service } from "../../../generated/prisma/client.ts"
import type {
  ProjectRuntimeSummary,
  ServiceOperationItem,
  ServiceRuntime,
} from "../../../lib/contracts/runtime.ts"
import {
  getProject,
  type ProjectRecord,
} from "../../../lib/persistence/projects.ts"
import {
  getService,
  listServices,
  ServicePersistenceError,
} from "../../../lib/persistence/services.ts"
import { loadServiceEnvironment } from "../../../lib/persistence/service-environments.ts"
import type { ServiceEnvironment } from "../../../lib/contracts/service-environments.ts"
import { PRE_COMMAND_START_BLOCKED } from "../../../lib/contracts/services.ts"
import {
  resolveServiceArguments,
  parseServiceConfiguration,
} from "../../../lib/services/configuration.ts"
import {
  FilesystemError,
  inspectServiceDirectory,
} from "../services/filesystem.ts"
import {
  NodeProcessAdapter,
  type ManagedProcess,
  type ProcessAdapter,
} from "./adapter.ts"
import { createChildEnvironment } from "./environment.ts"
import { ProcessControlError, sanitizedError } from "./errors.ts"
import { resolveExecutable, type ResolvedExecutable } from "./executable.ts"
import { KeyedLock } from "./lock.ts"
import { assertPortAvailable } from "./port.ts"
import { RuntimeRegistry, type RuntimeEntry } from "./registry.ts"
import { BoundedOutput } from "./output.ts"
import { LogManager } from "../logs/manager.ts"
import { LogAdmission, LogAdmissionError } from "../../../lib/log-admission.ts"

type RuntimeService = Service & { preCommands?: readonly unknown[] }

export interface ProcessManagerDependencies {
  getProject?: (projectId: string) => Promise<ProjectRecord | null>
  getService?: (projectId: string, serviceId: string) => Promise<RuntimeService>
  listServices?: (projectId: string) => Promise<Service[]>
  loadEnvironment?: (
    projectId: string,
    serviceId: string,
    environment: ServiceEnvironment
  ) => Promise<Record<string, string>>
  inspectDirectory?: typeof inspectServiceDirectory
  resolveExecutable?: (
    input: string,
    environment?: NodeJS.ProcessEnv
  ) => Promise<ResolvedExecutable>
  adapter?: ProcessAdapter
  environment?: NodeJS.ProcessEnv
  protectedPorts?: ReadonlySet<number>
  now?: () => Date
  gracefulStopMs?: number
  forcedStopMs?: number
  logManager?: LogManager
  logAdmission?: LogAdmission
}

export interface ManagedProcessOwnership {
  projectId: string
  projectName: string
  serviceId: string
  serviceName: string
  executionId: string
}

export interface ManagedOwnershipResolution {
  owner: ManagedProcessOwnership | null
  unresolved: boolean
}

function active(entry: RuntimeEntry | undefined): boolean {
  return (
    !!entry &&
    ["STARTING", "RUNNING", "STOPPING", "UNKNOWN"].includes(entry.status)
  )
}

function summary(runtimes: ServiceRuntime[]): ProjectRuntimeSummary {
  const result: ProjectRuntimeSummary = {
    total: runtimes.length,
    stopped: 0,
    starting: 0,
    running: 0,
    stopping: 0,
    failed: 0,
    unknown: 0,
  }
  for (const runtime of runtimes)
    result[
      runtime.status.toLowerCase() as keyof Omit<ProjectRuntimeSummary, "total">
    ]++
  return result
}

function waitForExit(
  child: ManagedProcess,
  timeoutMs: number
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve(false)
    }, timeoutMs)
    const exited = () => {
      cleanup()
      resolve(true)
    }
    const lost = () => {
      cleanup()
      resolve(false)
    }
    const cleanup = () => {
      clearTimeout(timer)
      child.off("exit", exited)
      child.off("ownershipLost", lost)
    }
    child.once("exit", exited)
    child.once("ownershipLost", lost)
  })
}

export class ProcessManager {
  readonly registry = new RuntimeRegistry()
  readonly logs: LogManager
  readonly logAdmission: LogAdmission
  private readonly locks = new KeyedLock()
  private readonly portLocks = new KeyedLock()
  private readonly projectLocks = new KeyedLock()
  private readonly adapter: ProcessAdapter
  private readonly projectProvider: NonNullable<
    ProcessManagerDependencies["getProject"]
  >
  private readonly serviceProvider: NonNullable<
    ProcessManagerDependencies["getService"]
  >
  private readonly servicesProvider: NonNullable<
    ProcessManagerDependencies["listServices"]
  >
  private readonly environmentProvider: NonNullable<
    ProcessManagerDependencies["loadEnvironment"]
  >
  private readonly inspectDirectory: typeof inspectServiceDirectory
  private readonly executableResolver: NonNullable<
    ProcessManagerDependencies["resolveExecutable"]
  >
  private readonly environment: NodeJS.ProcessEnv
  private readonly protectedPorts: ReadonlySet<number>
  private readonly now: () => Date
  private readonly gracefulStopMs: number
  private readonly forcedStopMs: number
  private shuttingDown = false

  activeCount(): number {
    return this.registry.values().filter((entry) => active(entry)).length
  }

  constructor(dependencies: ProcessManagerDependencies = {}) {
    this.adapter = dependencies.adapter ?? new NodeProcessAdapter()
    this.projectProvider = dependencies.getProject ?? getProject
    this.serviceProvider = dependencies.getService ?? getService
    this.servicesProvider = dependencies.listServices ?? listServices
    this.environmentProvider =
      dependencies.loadEnvironment ??
      (dependencies.getService ? async () => ({}) : loadServiceEnvironment)
    this.inspectDirectory =
      dependencies.inspectDirectory ?? inspectServiceDirectory
    this.executableResolver =
      dependencies.resolveExecutable ?? resolveExecutable
    this.environment = dependencies.environment ?? process.env
    this.protectedPorts = dependencies.protectedPorts ?? new Set()
    this.now = dependencies.now ?? (() => new Date())
    this.gracefulStopMs = dependencies.gracefulStopMs ?? 1_500
    this.forcedStopMs = dependencies.forcedStopMs ?? 3_000
    this.logs = dependencies.logManager ?? new LogManager()
    this.logAdmission = dependencies.logAdmission ?? new LogAdmission(32, 4)
  }

  private mapError(error: unknown): never {
    if (error instanceof ProcessControlError) throw error
    if (error instanceof ServicePersistenceError) {
      if (
        error.code === "PROJECT_NOT_FOUND" ||
        error.code === "SERVICE_NOT_FOUND"
      )
        throw new ProcessControlError(error.code, error.message)
      throw new ProcessControlError(
        "INVALID_RUNTIME_CONFIGURATION",
        "The stored service configuration is invalid."
      )
    }
    if (error instanceof FilesystemError)
      throw new ProcessControlError(
        "INVALID_RUNTIME_CONFIGURATION",
        error.message
      )
    throw error
  }

  private snapshot(entry: RuntimeEntry): ServiceRuntime {
    return this.registry.snapshot(entry, this.now())
  }

  private async load(
    projectId: string,
    serviceId: string,
    signal?: AbortSignal
  ): Promise<{ project: ProjectRecord; service: RuntimeService }> {
    try {
      signal?.throwIfAborted()
      const project = await this.projectProvider(projectId)
      signal?.throwIfAborted()
      if (!project)
        throw new ProcessControlError("PROJECT_NOT_FOUND", "Project not found.")
      const service = await this.serviceProvider(projectId, serviceId)
      return { project, service }
    } catch (error) {
      this.mapError(error)
    }
  }

  async getRuntime(
    projectId: string,
    serviceId: string,
    signal?: AbortSignal
  ): Promise<ServiceRuntime> {
    const { service } = await this.load(projectId, serviceId, signal)
    signal?.throwIfAborted()
    return this.snapshot(
      this.registry.read(service.id, projectId, service.configuredPort)
    )
  }

  withLogAccess<T>(
    projectId: string,
    serviceId: string,
    request: AbortSignal,
    timeoutMs: number,
    read: (executionId: string | null) => T
  ): Promise<T> {
    return this.logAdmission.run(
      serviceId,
      request,
      timeoutMs,
      async (signal) => {
        if (this.locks.isBusy(serviceId))
          throw new LogAdmissionError("SERVICE_BUSY")
        await this.getRuntime(projectId, serviceId, signal)
        signal.throwIfAborted()
        // This synchronous read cannot interleave with a lifecycle mutation.
        // A busy service uses the client's retry path instead of queuing a waiter.
        if (this.locks.isBusy(serviceId))
          throw new LogAdmissionError("SERVICE_BUSY")
        return read(this.registry.get(serviceId)?.executionId ?? null)
      }
    )
  }

  async getProjectRuntime(
    projectId: string
  ): Promise<{ services: ServiceRuntime[]; summary: ProjectRuntimeSummary }> {
    let services: Service[]
    try {
      services = await this.servicesProvider(projectId)
    } catch (error) {
      this.mapError(error)
    }
    const runtimes = services.map((service) =>
      this.snapshot(
        this.registry.read(service.id, projectId, service.configuredPort)
      )
    )
    return { services: runtimes, summary: summary(runtimes) }
  }

  async resolveManagedOwnership(
    pid: number,
    creationTime?: string
  ): Promise<ManagedOwnershipResolution> {
    let unresolved = false
    const entries = this.registry.values().filter(active)
    const deadline = performance.now() + 900
    for (const entry of entries) {
      if (performance.now() >= deadline)
        return { owner: null, unresolved: true }
      if (!entry.child || !entry.executionId || !entry.child.containsPid) {
        unresolved = true
        continue
      }
      const child = entry.child
      const generation = entry.executionId
      const member = await child.containsPid!(pid, creationTime)
      if (entry.child !== child || entry.executionId !== generation) {
        unresolved = true
        continue
      }
      if (member === null) {
        unresolved = true
        continue
      }
      if (!member) continue
      if (!entry.projectName || !entry.serviceName)
        return { owner: null, unresolved: true }
      return {
        owner: {
          projectId: entry.projectId,
          projectName: entry.projectName,
          serviceId: entry.serviceId,
          serviceName: entry.serviceName,
          executionId: entry.executionId,
        },
        unresolved: false,
      }
    }
    return { owner: null, unresolved }
  }

  async stopConfirmedExecution(
    owner: ManagedProcessOwnership,
    pid: number,
    revalidate: () => Promise<void>,
    creationTime: string,
    checkIntent: () => void
  ): Promise<ServiceRuntime> {
    return this.locks.run(owner.serviceId, async () => {
      const entry = this.registry.get(owner.serviceId)
      if (
        !entry ||
        entry.projectId !== owner.projectId ||
        entry.executionId !== owner.executionId ||
        !active(entry)
      ) {
        throw new ProcessControlError(
          "PROCESS_OWNERSHIP_CHANGED",
          "The managed execution changed after inspection."
        )
      }
      await revalidate()
      const member = entry.child?.containsPid
        ? await entry.child.containsPid(pid, creationTime)
        : null
      if (member !== true) {
        throw new ProcessControlError(
          "PROCESS_OWNERSHIP_CHANGED",
          "The listener is no longer verified as part of this execution."
        )
      }
      checkIntent()
      return this.stopOwned(entry)
    })
  }

  async withConfigurationMutation<T>(
    projectId: string,
    serviceId: string,
    operation: () => Promise<T>
  ): Promise<T> {
    return this.locks.run(serviceId, async () => {
      const entry = this.registry.get(serviceId)
      if (entry && entry.projectId !== projectId)
        throw new ProcessControlError("SERVICE_NOT_FOUND", "Service not found.")
      if (active(entry))
        throw new ProcessControlError(
          "ACTIVE_SERVICE_CONFIGURATION_LOCKED",
          "Stop the service before changing its configuration."
        )
      const result = await operation()
      this.registry.forget(serviceId)
      return result
    })
  }

  async start(
    projectId: string,
    serviceId: string,
    environment: ServiceEnvironment = "DEVELOPMENT"
  ): Promise<ServiceRuntime> {
    return this.locks.run(serviceId, async () => {
      try {
        return await this.startUnlocked(
          projectId,
          serviceId,
          false,
          environment
        )
      } finally {
        this.registry.pruneCompleted()
      }
    })
  }

  private async startUnlocked(
    projectId: string,
    serviceId: string,
    skipRunning = false,
    environment: ServiceEnvironment = "DEVELOPMENT"
  ): Promise<ServiceRuntime> {
    const { project, service } = await this.loadForStartup(projectId, serviceId)
    return this.launchWithPortLock(project, service, skipRunning, environment)
  }

  private async loadForStartup(projectId: string, serviceId: string) {
    if (this.shuttingDown)
      throw new ProcessControlError(
        "DAEMON_SHUTTING_DOWN",
        "The daemon is shutting down."
      )
    const configuration = await this.load(projectId, serviceId)
    if (configuration.service.preCommands?.length)
      throw new ProcessControlError(
        "PRE_COMMAND_EXECUTION_UNAVAILABLE",
        PRE_COMMAND_START_BLOCKED
      )
    return configuration
  }

  private launchWithPortLock(
    project: ProjectRecord,
    service: Service,
    skipRunning: boolean,
    environment: ServiceEnvironment
  ) {
    const port = service.configuredPort
    return port === null
      ? this.launch(project, service, skipRunning, environment)
      : this.portLocks.run(String(port), () =>
          this.launch(project, service, skipRunning, environment)
        )
  }

  private async launch(
    project: ProjectRecord,
    service: Service,
    skipRunning: boolean,
    environment: ServiceEnvironment
  ): Promise<ServiceRuntime> {
    const projectId = project.id
    const serviceId = service.id
    const entry = this.registry.ensure(
      service.id,
      projectId,
      service.configuredPort
    )
    if (skipRunning && entry.status === "RUNNING") return this.snapshot(entry)
    if (active(entry)) {
      const code =
        entry.status === "RUNNING" ? "SERVICE_ALREADY_RUNNING" : "SERVICE_BUSY"
      throw new ProcessControlError(
        code,
        entry.status === "RUNNING"
          ? "The service is already running."
          : "The service has another lifecycle operation in progress."
      )
    }

    let executable: ResolvedExecutable
    let arguments_: string[]
    let directory: Awaited<ReturnType<typeof inspectServiceDirectory>>
    let portEnvironment: { name: string; value: number } | undefined
    let profileVariables: Record<string, string> = {}
    try {
      directory = await this.inspectDirectory(
        project.rootPath,
        service.workingDirectory
      )
      const configuration = parseServiceConfiguration({
        name: service.name,
        category: service.category,
        workingDirectory: service.workingDirectory,
        executable: service.executable,
        arguments: service.arguments,
        configuredPort: service.configuredPort,
        portStrategy: service.portStrategy,
        portEnvironmentVariable: service.portEnvironmentVariable,
        portArguments: service.portArguments,
      })
      arguments_ = resolveServiceArguments(configuration)
      executable = await this.executableResolver(
        configuration.executable,
        this.environment
      )
      if (
        configuration.portStrategy === "ENVIRONMENT_VARIABLE" &&
        configuration.configuredPort !== null &&
        configuration.portEnvironmentVariable
      ) {
        portEnvironment = {
          name: configuration.portEnvironmentVariable,
          value: configuration.configuredPort,
        }
      }
      await assertPortAvailable(
        configuration.configuredPort,
        service.id,
        this.registry,
        this.protectedPorts
      )
      profileVariables = await this.environmentProvider(
        projectId,
        serviceId,
        environment
      )
    } catch (error) {
      if (error instanceof ProcessControlError) throw error
      try {
        this.mapError(error)
      } catch (mapped) {
        if (mapped instanceof ProcessControlError) throw mapped
        throw new ProcessControlError(
          "INVALID_RUNTIME_CONFIGURATION",
          "The stored service configuration cannot be launched."
        )
      }
    }

    if (this.shuttingDown)
      throw new ProcessControlError(
        "DAEMON_SHUTTING_DOWN",
        "The daemon is shutting down."
      )

    const executionId = randomUUID()
    Object.assign(entry, {
      projectId,
      configuredPort: service.configuredPort,
      launchEnvironment: environment,
      status: "STARTING",
      executionId,
      projectName: project.name,
      serviceName: service.name,
      child: null,
      pid: null,
      startedAt: null,
      stoppedAt: null,
      exitCode: null,
      terminationReason: null,
      lastError: null,
      resolvedExecutable: executable.resolvedPath,
      stopRequested: false,
    } satisfies Partial<RuntimeEntry>)
    entry.output = new BoundedOutput()
    this.logs.startExecution(projectId, serviceId, executionId, this.now())

    let child: ManagedProcess
    try {
      child = this.adapter.spawn({
        executable: executable.spawnPath,
        arguments: [...executable.argumentPrefix, ...arguments_],
        cwd: directory.displayPath,
        env: createChildEnvironment(
          this.environment,
          portEnvironment,
          process.platform,
          profileVariables
        ),
      })
      entry.child = child
      entry.pid = child.pid ?? null
    } catch (error) {
      entry.status = "FAILED"
      entry.stoppedAt = this.now()
      entry.terminationReason = "START_FAILED"
      entry.lastError =
        error instanceof ProcessControlError
          ? error.message
          : "The process could not be created."
      this.logs.completeExecution(
        projectId,
        serviceId,
        executionId,
        "Execution failed to start.",
        entry.stoppedAt
      )
      throw new ProcessControlError("PROCESS_START_FAILED", entry.lastError)
    }

    const executionOutput = entry.output
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.logs.ingest(serviceId, executionId, "stdout", chunk))
        executionOutput.append(chunk)
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (this.logs.ingest(serviceId, executionId, "stderr", chunk))
        executionOutput.append(chunk)
    })
    child.on("rootExit", (code: number) => {
      if (!this.registry.isCurrent(serviceId, executionId)) return
      entry.pid = null
      entry.exitCode = code
      this.logs.system(
        projectId,
        serviceId,
        executionId,
        `Root process exited with code ${code}; waiting for owned descendants.`
      )
      if (!entry.stopRequested)
        entry.lastError = `The root process exited with code ${code}. The execution remains owned until its job is empty.`
    })
    child.once("ownershipLost", () => {
      if (!this.registry.isCurrent(serviceId, executionId)) return
      entry.status = "UNKNOWN"
      entry.pid = null
      entry.child = null
      entry.terminationReason = "TERMINATION_UNVERIFIED"
      entry.lastError =
        "The process supervisor exited without confirming that the job was empty."
      entry.output = new BoundedOutput()
      this.logs.completeExecution(
        projectId,
        serviceId,
        executionId,
        "Execution ownership was lost before job emptiness could be verified.",
        this.now()
      )
    })
    child.on("error", () => {
      if (!this.registry.isCurrent(serviceId, executionId)) return
      if (entry.status === "UNKNOWN") return
      entry.lastError = "The managed process reported an execution error."
      this.logs.system(
        projectId,
        serviceId,
        executionId,
        "The managed process reported an execution error."
      )
      if (entry.status === "STARTING") {
        entry.status = "FAILED"
        entry.stoppedAt = this.now()
        entry.terminationReason = "START_FAILED"
        entry.child = null
        entry.pid = null
        this.logs.completeExecution(
          projectId,
          serviceId,
          executionId,
          "Execution failed to start.",
          entry.stoppedAt
        )
      }
    })
    child.once("exit", (code) => {
      if (!this.registry.isCurrent(serviceId, executionId)) return
      entry.exitCode = code
      entry.stoppedAt = this.now()
      entry.child = null
      entry.pid = null
      if (entry.stopRequested) {
        entry.status = "STOPPED"
        entry.lastError = null
        entry.terminationReason = this.shuttingDown
          ? "DAEMON_SHUTDOWN"
          : "REQUESTED"
        this.logs.completeExecution(
          projectId,
          serviceId,
          executionId,
          this.shuttingDown
            ? "Execution stopped during daemon shutdown."
            : "Execution stopped by request.",
          entry.stoppedAt
        )
        return
      }
      if (code === 0) {
        entry.status = "STOPPED"
        entry.terminationReason = "EXITED"
        entry.lastError = null
      } else {
        entry.status = "FAILED"
        entry.terminationReason = "CRASHED"
        entry.lastError = `The process exited unexpectedly${code === null ? "." : ` with code ${code}.`}`
      }
      this.logs.completeExecution(
        projectId,
        serviceId,
        executionId,
        code === 0
          ? "Execution exited."
          : `Execution failed with exit code ${code}.`,
        entry.stoppedAt
      )
      this.registry.pruneCompleted()
    })

    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve())
        child.once("error", reject)
      })
    } catch {
      if (
        this.registry.isCurrent(serviceId, executionId) &&
        entry.status !== "UNKNOWN"
      ) {
        entry.status = "FAILED"
        entry.stoppedAt = this.now()
        entry.terminationReason = "START_FAILED"
        entry.lastError = "The configured process could not be started."
        entry.child = null
        entry.pid = null
      }
      throw new ProcessControlError(
        "PROCESS_START_FAILED",
        "The configured process could not be started."
      )
    }
    if (
      !this.registry.isCurrent(serviceId, executionId) ||
      entry.status === "FAILED"
    ) {
      throw new ProcessControlError(
        "PROCESS_START_FAILED",
        entry.lastError ?? "The configured process exited during startup."
      )
    }
    if (entry.status !== "STARTING") return this.snapshot(entry)
    if (entry.exitCode === null) entry.pid = child.pid ?? entry.pid
    if (!entry.pid && entry.exitCode === null) {
      entry.status = "UNKNOWN"
      entry.terminationReason = "START_FAILED"
      entry.lastError = "The spawned process identifier is unavailable."
      throw new ProcessControlError("PROCESS_START_FAILED", entry.lastError)
    }
    entry.status = "RUNNING"
    entry.startedAt = this.now()
    return this.snapshot(entry)
  }

  async stop(projectId: string, serviceId: string): Promise<ServiceRuntime> {
    return this.locks.run(serviceId, () =>
      this.stopUnlocked(projectId, serviceId)
    )
  }

  private async stopUnlocked(
    projectId: string,
    serviceId: string
  ): Promise<ServiceRuntime> {
    const { service } = await this.load(projectId, serviceId)
    return this.stopOwned(
      this.registry.get(service.id) ??
        this.registry.read(service.id, projectId, service.configuredPort)
    )
  }

  private async stopOwned(entry: RuntimeEntry): Promise<ServiceRuntime> {
    if (!active(entry)) {
      entry.status = "STOPPED"
      entry.child = null
      entry.pid = null
      return this.snapshot(entry)
    }
    if (!entry.child || !entry.executionId) {
      entry.status = "UNKNOWN"
      entry.terminationReason = "TERMINATION_UNVERIFIED"
      entry.lastError = "Process ownership could not be verified."
      throw new ProcessControlError(
        "PROCESS_TERMINATION_UNVERIFIED",
        entry.lastError
      )
    }
    const child = entry.child
    entry.status = "STOPPING"
    entry.stopRequested = true
    await this.adapter.terminateTree(child, false)
    let exited = await waitForExit(child, this.gracefulStopMs)
    if (!exited && entry.child) {
      await this.adapter.terminateTree(child, true)
      exited = await waitForExit(child, this.forcedStopMs)
    }
    if (!exited) {
      entry.status = "UNKNOWN"
      entry.terminationReason = "TERMINATION_UNVERIFIED"
      entry.lastError = "Process group termination could not be verified."
      throw new ProcessControlError(
        "PROCESS_TERMINATION_UNVERIFIED",
        entry.lastError
      )
    }
    entry.status = "STOPPED"
    entry.stoppedAt ??= this.now()
    entry.child = null
    entry.pid = null
    entry.terminationReason = this.shuttingDown
      ? "DAEMON_SHUTDOWN"
      : "REQUESTED"
    this.registry.pruneCompleted()
    return this.snapshot(entry)
  }

  async restart(projectId: string, serviceId: string): Promise<ServiceRuntime> {
    return this.locks.run(serviceId, async () => {
      const { project, service } = await this.loadForStartup(
        projectId,
        serviceId
      )
      const existing = this.registry.get(serviceId)
      const environment = existing?.launchEnvironment ?? "DEVELOPMENT"
      if (active(existing)) await this.stopUnlocked(projectId, serviceId)
      try {
        if (this.shuttingDown)
          throw new ProcessControlError(
            "DAEMON_SHUTTING_DOWN",
            "The daemon is shutting down."
          )
        return await this.launchWithPortLock(
          project,
          service,
          false,
          environment
        )
      } finally {
        this.registry.pruneCompleted()
      }
    })
  }

  async operateProject(
    projectId: string,
    operation: "start" | "stop",
    environment: ServiceEnvironment = "DEVELOPMENT"
  ): Promise<{
    projectId: string
    results: ServiceOperationItem[]
    summary: ProjectRuntimeSummary
  }> {
    return this.projectLocks.run(projectId, () =>
      this.operateProjectUnlocked(projectId, operation, environment)
    )
  }

  private async operateProjectUnlocked(
    projectId: string,
    operation: "start" | "stop",
    environment: ServiceEnvironment
  ) {
    let services: Service[]
    try {
      services = await this.servicesProvider(projectId)
    } catch (error) {
      this.mapError(error)
    }
    const run = async (service: Service): Promise<ServiceOperationItem> => {
      try {
        const runtime =
          operation === "start"
            ? await this.locks.run(service.id, () =>
                this.startUnlocked(projectId, service.id, true, environment)
              )
            : await this.stop(projectId, service.id)
        return { serviceId: service.id, ok: true, runtime }
      } catch (error) {
        const code =
          error instanceof ProcessControlError
            ? error.code
            : operation === "start"
              ? "PROCESS_START_FAILED"
              : "PROCESS_STOP_FAILED"
        return {
          serviceId: service.id,
          ok: false,
          error: { code, message: sanitizedError(error) },
        }
      }
    }
    const results: ServiceOperationItem[] = []
    for (let offset = 0; offset < services.length; offset += 4) {
      results.push(
        ...(await Promise.all(services.slice(offset, offset + 4).map(run)))
      )
      this.registry.pruneCompleted()
    }
    return {
      projectId,
      results,
      summary: (await this.getProjectRuntime(projectId)).summary,
    }
  }

  beginShutdown(): void {
    this.shuttingDown = true
    this.logAdmission.shutdown()
    this.logs.closeStreams()
  }

  forgetServiceLogs(serviceId: string): void {
    this.logAdmission.invalidate(serviceId.toLowerCase())
    this.logs.forgetService(serviceId.toLowerCase())
  }

  async shutdown(): Promise<void> {
    this.beginShutdown()
    const owned = this.registry.values().filter(active)
    const outcomes = await Promise.allSettled(
      owned.map((entry) =>
        this.locks.run(entry.serviceId, () => this.stopOwned(entry))
      )
    )
    this.logs.shutdown()
    if (outcomes.some((outcome) => outcome.status === "rejected"))
      throw new ProcessControlError(
        "PROCESS_STOP_FAILED",
        "One or more managed processes could not be stopped."
      )
  }
}
