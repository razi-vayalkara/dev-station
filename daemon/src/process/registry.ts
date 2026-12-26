import type { ManagedProcess } from "./adapter.ts"

import type {
  ServiceRuntime,
  ServiceRuntimeStatus,
} from "../../../lib/contracts/runtime.ts"
import { BoundedOutput } from "./output.ts"

export interface RuntimeEntry {
  serviceId: string
  projectId: string
  projectName?: string
  serviceName?: string
  status: ServiceRuntimeStatus
  executionId: string | null
  child: ManagedProcess | null
  pid: number | null
  startedAt: Date | null
  stoppedAt: Date | null
  exitCode: number | null
  terminationReason: ServiceRuntime["terminationReason"]
  lastError: string | null
  resolvedExecutable: string | null
  configuredPort: number | null
  launchEnvironment: ServiceRuntime["launchEnvironment"]
  stopRequested: boolean
  preparation?: ServiceRuntime["preparation"]
  output: BoundedOutput
}

function stopped(
  serviceId: string,
  projectId: string,
  configuredPort: number | null
): RuntimeEntry {
  return {
    serviceId,
    projectId,
    configuredPort,
    launchEnvironment: null,
    status: "STOPPED",
    executionId: null,
    child: null,
    pid: null,
    startedAt: null,
    stoppedAt: null,
    exitCode: null,
    terminationReason: null,
    lastError: null,
    resolvedExecutable: null,
    stopRequested: false,
    output: new BoundedOutput(),
  }
}

export class RuntimeRegistry {
  private readonly entries = new Map<string, RuntimeEntry>()

  get(serviceId: string): RuntimeEntry | undefined {
    return this.entries.get(serviceId)
  }

  read(
    serviceId: string,
    projectId: string,
    configuredPort: number | null
  ): RuntimeEntry {
    const entry = this.entries.get(serviceId)
    if (!entry) return stopped(serviceId, projectId, configuredPort)
    // A profile can change the port for this execution only.
    return entry.status === "STOPPED" || entry.status === "FAILED"
      ? { ...entry, configuredPort }
      : { ...entry }
  }

  pruneCompleted(): void {
    const limit = 256
    const completed = [...this.entries.values()].filter(
      (entry) =>
        entry.child === null &&
        (entry.status === "STOPPED" || entry.status === "FAILED")
    )
    for (const entry of completed.slice(
      0,
      Math.max(0, completed.length - limit)
    )) {
      this.entries.delete(entry.serviceId)
    }
  }

  forget(serviceId: string): void {
    this.entries.delete(serviceId)
  }

  ensure(
    serviceId: string,
    projectId: string,
    configuredPort: number | null
  ): RuntimeEntry {
    const existing = this.entries.get(serviceId)
    if (existing) {
      existing.configuredPort = configuredPort
      return existing
    }
    const entry = stopped(serviceId, projectId, configuredPort)
    this.entries.set(serviceId, entry)
    return entry
  }

  isCurrent(serviceId: string, executionId: string): boolean {
    return this.entries.get(serviceId)?.executionId === executionId
  }

  values(): RuntimeEntry[] {
    return [...this.entries.values()]
  }

  snapshot(entry: RuntimeEntry, now = new Date()): ServiceRuntime {
    return {
      serviceId: entry.serviceId,
      projectId: entry.projectId,
      status: entry.status,
      executionId: entry.executionId,
      pid: entry.pid,
      startedAt: entry.startedAt?.toISOString() ?? null,
      stoppedAt: entry.stoppedAt?.toISOString() ?? null,
      uptimeMs:
        entry.startedAt &&
        ["STARTING", "RUNNING", "STOPPING"].includes(entry.status)
          ? Math.max(0, now.getTime() - entry.startedAt.getTime())
          : null,
      exitCode: entry.exitCode,
      terminationReason: entry.terminationReason,
      lastError: entry.lastError,
      resolvedExecutable: entry.resolvedExecutable,
      configuredPort: entry.configuredPort,
      launchEnvironment: entry.launchEnvironment,
      ...(entry.preparation && { preparation: { ...entry.preparation } }),
    }
  }
}
