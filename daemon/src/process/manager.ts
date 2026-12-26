import { randomUUID } from "node:crypto"
import { win32 } from "node:path"

import type { Step } from "../../../lib/contracts/run-profiles.ts"
import type { Service } from "../../../lib/persistence/services.ts"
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
import { newPreCommandsSchema } from "../../../lib/contracts/services.ts"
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
import {
  interruptible,
  jobCompletion,
  stopPreparationJob,
} from "./preparation.ts"
import { LogManager } from "../logs/manager.ts"
import { LogAdmission, LogAdmissionError } from "../../../lib/log-admission.ts"

type PreparationCommand = { executable: string; arguments: string[] }
type RuntimeService = Service & { preCommands?: readonly PreparationCommand[] }
type LaunchSnapshot = {
  project: ProjectRecord
  configuration: ReturnType<typeof parseServiceConfiguration>
  directory: string
  commands: PreparationCommand[]
  inheritedEnvironment: NodeJS.ProcessEnv
  variables: Record<string, string>
}

type Preparation = {
  cancel: AbortController
  done: Promise<void>
  pending?: Promise<unknown>
  handedOff: boolean
}

const MAX_PREPARING = 4
const MAX_ACTIVE_EXECUTIONS = 128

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
    environment?: NodeJS.ProcessEnv,
    signal?: AbortSignal
  ) => Promise<ResolvedExecutable>
  adapter?: ProcessAdapter
  environment?: NodeJS.ProcessEnv
  protectedPorts?: ReadonlySet<number>
  now?: () => Date
  preparationStepMs?: number
  preparationSequenceMs?: number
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
    ["PREPARING", "STARTING", "RUNNING", "STOPPING", "UNKNOWN"].includes(
      entry.status
    )
  )
}

function summary(runtimes: ServiceRuntime[]): ProjectRuntimeSummary {
  const result: ProjectRuntimeSummary = {
    total: runtimes.length,
    stopped: 0,
    preparing: 0,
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

function checkAdmission(signal?: AbortSignal) {
  if (signal?.aborted)
    throw new ProcessControlError(
      "START_ADMISSION_TIMEOUT",
      "Service startup admission expired."
    )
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
    const error = () => {
      if (child.pid === undefined) exited()
    }
    const cleanup = () => {
      clearTimeout(timer)
      child.off("exit", exited)
      child.off("ownershipLost", lost)
      child.off("error", error)
    }
    child.once("exit", exited)
    child.once("ownershipLost", lost)
    child.on("error", error)
  })
}

export class ProcessManager {
  readonly registry = new RuntimeRegistry()
  readonly logs: LogManager
  readonly logAdmission: LogAdmission
  private readonly locks = new KeyedLock(128, 32)
  private readonly portLocks = new KeyedLock(128)
  private readonly projectLocks = new KeyedLock(16, 4)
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
  private readonly preparationStepMs: number
  private readonly preparationSequenceMs: number
  private readonly preparations = new Map<string, Preparation>()
  private restartingPreparations = 0
  private shuttingDown = false
  private workloadRevision = 0
  private readonly starting = new Map<string, number>()

  workload() {
    return {
      revision: this.workloadRevision,
      pending: [...this.starting.keys()],
      entries: this.registry.values().filter(active).map((entry) => ({
        id: entry.serviceId,
        execution: entry.executionId,
        label: entry.serviceName ?? "Managed service",
        status: entry.status,
        step: entry.preparation?.completedSteps,
      })),
    }
  }

  private switchingBranch = false
  private readonly profileReservations = new Set<string>()
  private readonly profileRuns = new Map<string, AbortController>()

  async withProfileRun<T>(projectId: string, run: (signal: AbortSignal) => Promise<T>) {
    if (this.profileRuns.has(projectId) || this.shuttingDown)
      throw new ProcessControlError("SERVICE_BUSY", "Profile startup unavailable.")
    const cancel = new AbortController()
    this.profileRuns.set(projectId, cancel)
    try {
      return await run(cancel.signal)
    } finally {
      this.profileRuns.delete(projectId)
    }
  }

  async withProfileStartup<T>(projectId: string, serviceIds: string[], run: () => Promise<T>) {
    const keys = ["project:" + projectId, ...serviceIds]
    if (keys.some(key => this.starting.has(key) || this.profileReservations.has(key)))
      throw new ProcessControlError("SERVICE_BUSY", "A service startup is already pending.")
    return this.trackStartup("profile:" + projectId, async () => {
      for (const key of keys) this.profileReservations.add(key)
      try {
        return await run()
      } finally {
        for (const key of keys) this.profileReservations.delete(key)
        this.registry.pruneCompleted()
      }
    })
  }

  async startProfileStep(projectId: string, step: Step, updatedAt: Date, signal: AbortSignal) {
    return this.locks.run(step.serviceId, async () => {
      if (!this.profileReservations.has(step.serviceId))
        throw new ProcessControlError("SERVICE_BUSY", "The profile is no longer starting.")
      const { project, service } = await this.loadForStartup(projectId, step.serviceId, signal)
      if (service.updatedAt.getTime() !== updatedAt.getTime())
        throw new ProcessControlError("SERVICE_BUSY", "The service changed. Review the profile again.")
      return this.launch(project, {
        ...service,
        ...step.command,
        configuredPort: step.port ?? service.configuredPort,
      }, false, step.environment, signal)
    })
  }

  async withBranchSwitch<T>(operation: (activeIds: string[]) => Promise<T>): Promise<T> {
    if (this.switchingBranch || this.starting.size || this.shuttingDown)
      throw new ProcessControlError("SERVICE_BUSY", "A startup or branch switch is pending.")
    this.switchingBranch = true
    try {
      return await operation(this.workload().entries.map(entry => entry.id))
    } finally {
      this.switchingBranch = false
    }
  }

  private async trackStartup<T>(id: string, run: () => Promise<T>): Promise<T> {
    if (this.shuttingDown)
      throw new ProcessControlError("DAEMON_SHUTTING_DOWN", "The daemon is shutting down.")
    if (this.switchingBranch || this.profileReservations.has(id))
      throw new ProcessControlError("SERVICE_BUSY", "Wait for the branch switch or profile startup to finish.")
    this.workloadRevision++
    this.starting.set(id, (this.starting.get(id) ?? 0) + 1)
    try {
      return await run()
    } finally {
      const remaining = (this.starting.get(id) ?? 1) - 1
      if (remaining) this.starting.set(id, remaining)
      else this.starting.delete(id)
    }
  }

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
    this.preparationStepMs = dependencies.preparationStepMs ?? 10 * 60_000
    this.preparationSequenceMs =
      dependencies.preparationSequenceMs ?? 30 * 60_000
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
      if (!entry.child && entry.status === "PREPARING") continue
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
    return this.locks.run(
      owner.serviceId,
      async () => {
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
        const child = entry.child
        const member = await child?.containsPid?.(pid, creationTime)
        if (member !== true || entry.child !== child) {
          throw new ProcessControlError(
            "PROCESS_OWNERSHIP_CHANGED",
            "The listener is no longer verified as part of this execution."
          )
        }
        checkIntent()
        return this.stopOwned(entry)
      },
      "stop"
    )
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
    environment: ServiceEnvironment = "DEVELOPMENT",
    admission?: AbortSignal
  ): Promise<ServiceRuntime> {
    return this.trackStartup(serviceId, () => this.locks.run(serviceId, async () => {
      try {
        return await this.startUnlocked(
          projectId,
          serviceId,
          false,
          environment,
          admission
        )
      } finally {
        this.registry.pruneCompleted()
      }
    }))
  }

  private async startUnlocked(
    projectId: string,
    serviceId: string,
    skipRunning = false,
    environment: ServiceEnvironment = "DEVELOPMENT",
    admission?: AbortSignal
  ): Promise<ServiceRuntime> {
    const { project, service } = await this.loadForStartup(
      projectId,
      serviceId,
      admission
    )
    return this.launch(project, service, skipRunning, environment, admission)
  }

  private async loadForStartup(
    projectId: string,
    serviceId: string,
    admission?: AbortSignal
  ) {
    checkAdmission(admission)
    if (this.shuttingDown)
      throw new ProcessControlError(
        "DAEMON_SHUTTING_DOWN",
        "The daemon is shutting down."
      )
    return this.load(projectId, serviceId)
  }

  private withPortLock<T>(port: number | null, operation: () => Promise<T>) {
    return port === null
      ? operation()
      : this.portLocks.run(String(port), operation)
  }

  private async capture(
    project: ProjectRecord,
    service: RuntimeService,
    environment: ServiceEnvironment
  ): Promise<LaunchSnapshot> {
    try {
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
      const commands = newPreCommandsSchema.parse(
        (service.preCommands ?? []).map(({ executable, arguments: args }) => ({
          executable,
          arguments: args,
        }))
      )
      const directory = await this.inspectDirectory(
        project.rootPath,
        configuration.workingDirectory
      )
      const variables = await this.environmentProvider(
        project.id,
        service.id,
        environment
      )
      return {
        project,
        configuration,
        directory: directory.displayPath,
        commands,
        inheritedEnvironment: createChildEnvironment(this.environment),
        variables: { ...variables },
      }
    } catch (error) {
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
  }

  private async revalidateDirectory(snapshot: LaunchSnapshot) {
    try {
      const directory = await this.inspectDirectory(
        snapshot.project.rootPath,
        snapshot.configuration.workingDirectory
      )
      if (win32.relative(snapshot.directory, directory.displayPath) !== "")
        throw new ProcessControlError(
          "INVALID_RUNTIME_CONFIGURATION",
          "The service working directory resolves to a different location."
        )
    } catch (error) {
      this.mapError(error)
    }
  }

  private async launch(
    project: ProjectRecord,
    service: RuntimeService,
    skipRunning: boolean,
    environment: ServiceEnvironment,
    admission?: AbortSignal
  ): Promise<ServiceRuntime> {
    checkAdmission(admission)
    const current = this.registry.get(service.id)
    if (skipRunning && current?.status === "RUNNING")
      return this.snapshot(current)
    if (active(current)) {
      const running = current?.status === "RUNNING"
      throw new ProcessControlError(
        running ? "SERVICE_ALREADY_RUNNING" : "SERVICE_BUSY",
        running
          ? "The service is already running."
          : "The service has another lifecycle operation in progress."
      )
    }
    const snapshot = await this.capture(project, service, environment)
    return this.launchSnapshot(snapshot, service.id, environment, admission)
  }

  private async launchSnapshot(
    snapshot: LaunchSnapshot,
    serviceId: string,
    environment: ServiceEnvironment,
    admission?: AbortSignal
  ): Promise<ServiceRuntime> {
    checkAdmission(admission)
    const port = snapshot.configuration.configuredPort
    if (snapshot.commands.length) {
      this.checkPreparationCapacity()
      const entry = this.beginExecution(snapshot, serviceId, environment)
      this.startPreparation(entry, snapshot)
      return this.snapshot(entry)
    }
    return this.withPortLock(port, async () => {
      checkAdmission(admission)
      const executable = await this.executableResolver(
        snapshot.configuration.executable,
        snapshot.inheritedEnvironment
      )
      await this.revalidateDirectory(snapshot)
      await assertPortAvailable(
        port,
        serviceId,
        this.registry,
        this.protectedPorts
      )
      checkAdmission(admission)
      const entry = this.beginExecution(snapshot, serviceId, environment)
      return this.launchMain(entry, snapshot, executable)
    })
  }

  private checkPreparationCapacity() {
    const unresolved = this.registry
      .values()
      .filter(
        (entry) =>
          active(entry) &&
          entry.preparation &&
          entry.executionId &&
          !this.preparations.has(entry.executionId)
      ).length
    if (
      this.preparations.size + this.restartingPreparations + unresolved >=
      MAX_PREPARING
    )
      throw new ProcessControlError(
        "PREPARATION_CAPACITY",
        "No preparation slots are available. Check active or unresolved services."
      )
  }

  private beginExecution(
    snapshot: LaunchSnapshot,
    serviceId: string,
    environment: ServiceEnvironment
  ) {
    if (this.shuttingDown)
      throw new ProcessControlError(
        "DAEMON_SHUTTING_DOWN",
        "The daemon is shutting down."
      )
    if (this.activeCount() >= MAX_ACTIVE_EXECUTIONS)
      throw new ProcessControlError(
        "PREPARATION_CAPACITY",
        "Too many managed service executions are active. Try again shortly."
      )

    const { project, configuration, commands } = snapshot
    const projectId = project.id
    const entry = this.registry.ensure(
      serviceId,
      projectId,
      configuration.configuredPort
    )
    const executionId = randomUUID()
    Object.assign(entry, {
      projectId,
      configuredPort: configuration.configuredPort,
      launchEnvironment: environment,
      status: commands.length ? "PREPARING" : "STARTING",
      executionId,
      projectName: project.name,
      serviceName: configuration.name,
      child: null,
      pid: null,
      startedAt: null,
      stoppedAt: null,
      exitCode: null,
      terminationReason: null,
      lastError: null,
      resolvedExecutable: null,
      preparation: commands.length
        ? {
            totalSteps: commands.length,
            completedSteps: 0,
            startedAt: this.now().toISOString(),
          }
        : undefined,
      stopRequested: false,
    } satisfies Partial<RuntimeEntry>)
    entry.output = new BoundedOutput()
    this.logs.startExecution(projectId, serviceId, executionId, this.now())

    return entry
  }

  private captureOutput(
    entry: RuntimeEntry,
    child: ManagedProcess,
    executionId: string
  ) {
    const write = (source: "stdout" | "stderr", chunk: Buffer) => {
      if (entry.child !== child || entry.executionId !== executionId) return
      if (this.logs.ingest(entry.serviceId, executionId, source, chunk))
        entry.output.append(chunk)
    }
    child.stdout?.on("data", (chunk: Buffer) => write("stdout", chunk))
    child.stderr?.on("data", (chunk: Buffer) => write("stderr", chunk))
  }

  private async launchMain(
    entry: RuntimeEntry,
    snapshot: LaunchSnapshot,
    executable: ResolvedExecutable
  ): Promise<ServiceRuntime> {
    const { projectId, serviceId } = entry
    const executionId = entry.executionId!
    const { configuration, inheritedEnvironment, directory, variables } =
      snapshot
    const prepared = !!entry.preparation
    const portEnvironment =
      configuration.portStrategy === "ENVIRONMENT_VARIABLE" &&
      configuration.configuredPort !== null &&
      configuration.portEnvironmentVariable
        ? {
            name: configuration.portEnvironmentVariable,
            value: configuration.configuredPort,
          }
        : undefined
    entry.status = "STARTING"
    entry.resolvedExecutable = executable.resolvedPath
    if (entry.preparation) {
      entry.preparation = undefined
      this.logs.system(
        projectId,
        serviceId,
        executionId,
        "Launching the main service command."
      )
    }

    let child: ManagedProcess
    try {
      child = this.adapter.spawn({
        executable: executable.spawnPath,
        arguments: [
          ...executable.argumentPrefix,
          ...resolveServiceArguments(configuration),
        ],
        cwd: directory,
        env: createChildEnvironment(
          inheritedEnvironment,
          portEnvironment,
          process.platform,
          variables
        ),
        ...(prepared && { requireJob: true }),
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

    this.captureOutput(entry, child, executionId)
    const ownsChild = () =>
      entry.child === child && this.registry.isCurrent(serviceId, executionId)
    child.on("rootExit", (code: number) => {
      if (!ownsChild()) return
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
      if (!ownsChild()) return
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
      if (!ownsChild()) return
      if (entry.status === "UNKNOWN") return
      entry.lastError = "The managed process reported an execution error."
      this.logs.system(
        projectId,
        serviceId,
        executionId,
        "The managed process reported an execution error."
      )
      if (
        entry.status === "STARTING" ||
        (entry.status === "STOPPING" && !child.pid)
      ) {
        entry.status = entry.stopRequested ? "STOPPED" : "FAILED"
        entry.stoppedAt = this.now()
        entry.terminationReason = entry.stopRequested
          ? this.shuttingDown
            ? "DAEMON_SHUTDOWN"
            : "REQUESTED"
          : "START_FAILED"
        if (entry.stopRequested) entry.lastError = null
        entry.child = null
        entry.pid = null
        this.logs.completeExecution(
          projectId,
          serviceId,
          executionId,
          entry.stopRequested
            ? "Execution stopped during startup."
            : "Execution failed to start.",
          entry.stoppedAt
        )
      }
    })
    child.once("exit", (code) => {
      if (!ownsChild()) return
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
      if (entry.stopRequested && this.snapshot(entry).status === "STOPPED")
        return this.snapshot(entry)
      if (
        this.registry.isCurrent(serviceId, executionId) &&
        this.snapshot(entry).status !== "UNKNOWN"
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
      this.snapshot(entry).status === "FAILED"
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

  private startPreparation(entry: RuntimeEntry, snapshot: LaunchSnapshot) {
    const executionId = entry.executionId!
    const preparation: Preparation = {
      cancel: new AbortController(),
      done: Promise.resolve(),
      handedOff: false,
    }
    this.preparations.set(executionId, preparation)
    preparation.done = Promise.resolve()
      .then(() => this.prepare(entry, snapshot, executionId, preparation))
      .finally(() => {
        // A timed-out filesystem operation or port-lock waiter can still be unwinding.
        // It holds its admission slot until it settles and can never launch a process.
        const release = () => {
          this.preparations.delete(executionId)
        }
        if (preparation.pending) void preparation.pending.then(release, release)
        else release()
      })
  }

  private async prepare(
    entry: RuntimeEntry,
    snapshot: LaunchSnapshot,
    executionId: string,
    preparation: Preparation
  ) {
    const { serviceId, projectId } = entry
    const progress = entry.preparation!
    const port = snapshot.configuration.configuredPort
    const cancel = preparation.cancel.signal
    const sequenceEnd = performance.now() + this.preparationSequenceMs
    const sequence = AbortSignal.any([
      cancel,
      AbortSignal.timeout(this.preparationSequenceMs),
    ])
    const log = (message: string) =>
      this.logs.system(projectId, serviceId, executionId, message, this.now())
    const check = (signal: AbortSignal, deadline: number) => {
      signal.throwIfAborted()
      if (performance.now() >= deadline)
        throw new DOMException("Preparation timed out.", "TimeoutError")
    }
    const waitForCheck = async <T>(
      operation: Promise<T>,
      signal: AbortSignal
    ) => {
      preparation.pending = operation
      const finished = () => {
        if (preparation.pending === operation) preparation.pending = undefined
      }
      void operation.then(finished, finished)
      return interruptible(operation, signal)
    }
    const env = createChildEnvironment(
      snapshot.inheritedEnvironment,
      undefined,
      process.platform,
      snapshot.variables
    )
    let stepLabel = "Preparation"
    let completingMain = false
    try {
      const profile =
        entry.launchEnvironment === "TESTING" ? "Testing" : "Development"
      log(`Preparing service startup with the ${profile} environment profile.`)
      for (const command of snapshot.commands) {
        const stepEnd = Math.min(
          sequenceEnd,
          performance.now() + this.preparationStepMs
        )
        const step = AbortSignal.any([
          sequence,
          AbortSignal.timeout(this.preparationStepMs),
        ])
        check(step, stepEnd)
        stepLabel = `Pre-command ${progress.completedSteps + 1} of ${progress.totalSteps}`
        log(`${stepLabel} started.`)
        const executable = await waitForCheck(
          this.executableResolver(
            command.executable,
            snapshot.inheritedEnvironment,
            step
          ),
          step
        )
        check(step, stepEnd)
        await waitForCheck(this.revalidateDirectory(snapshot), step)
        check(step, stepEnd)
        // Cancellation and child publication cannot interleave with this synchronous spawn.
        const child = this.adapter.spawn({
          executable: executable.spawnPath,
          arguments: [...executable.argumentPrefix, ...command.arguments],
          cwd: snapshot.directory,
          env: { ...env },
          requireJob: true,
        })
        entry.child = child
        const completion = jobCompletion(child)
        this.captureOutput(entry, child, executionId)
        let result: Awaited<typeof completion>
        try {
          result = await interruptible(completion, step)
        } catch (error) {
          const cleaned = await stopPreparationJob(
            this.adapter,
            child,
            completion,
            this.gracefulStopMs,
            this.forcedStopMs
          )
          if (cleaned) entry.child = null
          throw error
        } finally {
          this.logs.finishProcess(serviceId, executionId)
        }
        if (result.kind === "ownership-lost") {
          // A closed supervisor without a job-empty record is an unresolved execution.
          entry.status = "UNKNOWN"
          entry.child = null
          throw new ProcessControlError(
            "PROCESS_TERMINATION_UNVERIFIED",
            "The supervisor did not confirm that the preparation job was empty."
          )
        }
        entry.child = null
        check(step, stepEnd)
        if (result.kind === "launch-failed")
          throw new ProcessControlError(
            "PROCESS_START_FAILED",
            "The preparation process could not be started."
          )
        if (result.code !== 0) {
          entry.exitCode = result.code
          throw new ProcessControlError(
            "PROCESS_START_FAILED",
            result.code === null
              ? "No successful exit code was verified."
              : `Exited with code ${result.code}.`
          )
        }
        progress.completedSteps++
        log(`${stepLabel} completed with exit code 0.`)
      }

      completingMain = true
      stepLabel = "Main startup"
      check(sequence, sequenceEnd)
      await waitForCheck(
        this.withPortLock(port, async () => {
          check(sequence, sequenceEnd)
          const executable = await this.executableResolver(
            snapshot.configuration.executable,
            snapshot.inheritedEnvironment,
            sequence
          )
          check(sequence, sequenceEnd)
          await this.revalidateDirectory(snapshot)
          check(sequence, sequenceEnd)
          await assertPortAvailable(
            port,
            serviceId,
            this.registry,
            this.protectedPorts
          )
          check(sequence, sequenceEnd)
          preparation.handedOff = true
          return this.launchMain(entry, snapshot, executable)
        }),
        sequence
      )
    } catch (error) {
      if (
        preparation.handedOff ||
        !this.registry.isCurrent(serviceId, executionId)
      )
        return
      const unresolved = !!entry.child || entry.status === "UNKNOWN"
      const timedOut =
        (sequence.aborted && !cancel.aborted) ||
        (error instanceof Error && error.name === "TimeoutError")
      const reason = timedOut
        ? `${stepLabel} timed out.`
        : cancel.aborted
          ? "Preparation was cancelled."
          : `${stepLabel} failed. ${sanitizedError(error)}`
      entry.status = unresolved
        ? "UNKNOWN"
        : cancel.aborted
          ? "STOPPED"
          : "FAILED"
      entry.stoppedAt = this.now()
      entry.terminationReason = unresolved
        ? "TERMINATION_UNVERIFIED"
        : cancel.aborted
          ? this.shuttingDown
            ? "DAEMON_SHUTDOWN"
            : "REQUESTED"
          : completingMain
            ? "START_FAILED"
            : "PREPARATION_FAILED"
      entry.lastError = unresolved
        ? `${reason} Process tree cleanup could not be verified.`
        : cancel.aborted
          ? null
          : reason
      this.logs.completeExecution(
        projectId,
        serviceId,
        executionId,
        entry.lastError ?? reason,
        entry.stoppedAt
      )
      this.registry.pruneCompleted()
    }
  }

  async stop(projectId: string, serviceId: string): Promise<ServiceRuntime> {
    return this.locks.run(
      serviceId,
      () => this.stopUnlocked(projectId, serviceId),
      "stop"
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
    const preparation =
      entry.executionId && this.preparations.get(entry.executionId)
    if (preparation && !preparation.handedOff && entry.status !== "UNKNOWN") {
      entry.status = "STOPPING"
      preparation.cancel.abort()
      await preparation.done
      if (this.snapshot(entry).status === "UNKNOWN")
        throw new ProcessControlError(
          "PROCESS_TERMINATION_UNVERIFIED",
          entry.lastError!
        )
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
    const gracefulExit = waitForExit(child, this.gracefulStopMs)
    await this.adapter.terminateTree(child, false)
    let exited = await gracefulExit
    if (!exited && entry.child) {
      const forcedExit = waitForExit(child, this.forcedStopMs)
      await this.adapter.terminateTree(child, true)
      exited = await forcedExit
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
    entry.lastError = null
    entry.terminationReason = this.shuttingDown
      ? "DAEMON_SHUTDOWN"
      : "REQUESTED"
    this.registry.pruneCompleted()
    return this.snapshot(entry)
  }

  async restart(
    projectId: string,
    serviceId: string,
    admission?: AbortSignal
  ): Promise<ServiceRuntime> {
    return this.trackStartup(serviceId, () => this.locks.run(serviceId, async () => {
      const { project, service } = await this.loadForStartup(
        projectId,
        serviceId,
        admission
      )
      const existing = this.registry.get(serviceId)
      const environment = existing?.launchEnvironment ?? "DEVELOPMENT"
      if (
        existing &&
        ["PREPARING", "STARTING", "STOPPING"].includes(existing.status)
      )
        throw new ProcessControlError(
          "SERVICE_BUSY",
          "Stop the current startup before restarting."
        )
      const snapshot = await this.capture(project, service, environment)
      if (active(existing)) {
        await this.executableResolver(
          snapshot.configuration.executable,
          snapshot.inheritedEnvironment
        )
        const first = snapshot.commands[0]
        if (first)
          await this.executableResolver(
            first.executable,
            snapshot.inheritedEnvironment
          )
        checkAdmission(admission)
        if (this.shuttingDown)
          throw new ProcessControlError("DAEMON_SHUTTING_DOWN", "The daemon is shutting down.")
        const reservePreparation = snapshot.commands.length > 0
        if (reservePreparation) {
          this.checkPreparationCapacity()
          this.restartingPreparations++
        }
        try {
          await this.stopOwned(existing!)
        } finally {
          // The same continuation transfers the reservation to launchSnapshot.
          if (reservePreparation) this.restartingPreparations--
        }
      }
      try {
        return await this.launchSnapshot(
          snapshot,
          serviceId,
          environment,
          admission
        )
      } finally {
        this.registry.pruneCompleted()
      }
    }))
  }

  async operateProject(
    projectId: string,
    operation: "start" | "stop",
    environment: ServiceEnvironment = "DEVELOPMENT",
    admission?: AbortSignal
  ): Promise<{
    projectId: string
    results: ServiceOperationItem[]
    summary: ProjectRuntimeSummary
  }> {
    if (operation === "stop") this.profileRuns.get(projectId)?.abort()
    const run = () => this.projectLocks.run(
      projectId,
      () =>
        this.operateProjectUnlocked(
          projectId,
          operation,
          environment,
          admission
        ),
      operation === "stop" ? "stop" : "normal"
    )
    return operation === "start" ? this.trackStartup("project:" + projectId, run) : run()
  }

  private async operateProjectUnlocked(
    projectId: string,
    operation: "start" | "stop",
    environment: ServiceEnvironment,
    admission?: AbortSignal
  ) {
    if (operation === "start") checkAdmission(admission)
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
                this.startUnlocked(
                  projectId,
                  service.id,
                  true,
                  environment,
                  admission
                )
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
    for (const cancel of this.profileRuns.values()) cancel.abort()
    for (const preparation of this.preparations.values())
      if (!preparation.handedOff) preparation.cancel.abort()
    this.logAdmission.shutdown()
    this.logs.closeStreams()
  }

  forgetServiceLogs(serviceId: string): void {
    this.logAdmission.invalidate(serviceId.toLowerCase())
    this.logs.forgetService(serviceId.toLowerCase())
  }

  async shutdown(): Promise<{ verified: boolean }> {
    this.beginShutdown()
    const owned = this.registry.values().filter(active)
    const outcomes = await Promise.allSettled(
      owned.map((entry) =>
        this.locks.run(entry.serviceId, () => this.stopOwned(entry), "shutdown")
      )
    )
    this.logs.shutdown()
    if (outcomes.some((outcome) => outcome.status === "rejected"))
      throw new ProcessControlError(
        "PROCESS_STOP_FAILED",
        "One or more managed processes could not be stopped."
      )
    return {
      verified: !this.registry.values().some((entry) => entry.status === "UNKNOWN") &&
        ![...this.preparations.values()].some((entry) => entry.pending) && this.starting.size === 0,
    }
  }
}
