import { createHash, randomUUID } from "node:crypto"
import type {
  DevelopmentPort,
  LocalListener,
  ListenerOwnership,
  PortInspectionData,
  PortInventoryData,
  PortTerminationResult,
} from "../../../lib/contracts/ports.ts"
import type {
  ManagedProcessOwnership,
  ProcessManager,
} from "../process/manager.ts"
import {
  PortNativeError,
  WindowsPortAdapter,
  type NativeInventory,
  type NativeListener,
  type PortOperatingSystemAdapter,
} from "./native.ts"

export type PortManagementErrorCode =
  | "INVALID_PORT"
  | "PORT_INSPECTION_FAILED"
  | "CONFIRMATION_INVALID"
  | "CONFIRMATION_EXPIRED"
  | "CONFIRMATION_USED"
  | "LISTENER_CHANGED"
  | "PROCESS_CHANGED"
  | "PROCESS_PROTECTED"
  | "PROCESS_UNKNOWN"
  | "TERMINATION_DENIED"
  | "TERMINATION_TIMEOUT"
  | "TERMINATION_UNVERIFIED"
  | "TERMINATION_BUSY"

export class PortManagementError extends Error {
  constructor(
    readonly code: PortManagementErrorCode,
    message: string
  ) {
    super(message)
    this.name = "PortManagementError"
  }
}

interface Confirmation {
  id: string
  expiresAt: number
  used: boolean
  listener: NativeListener
  ownership: ListenerOwnership
}

export interface PortManagerDependencies {
  adapter?: PortOperatingSystemAdapter
  now?: () => Date
  confirmationTtlMs?: number
  protectedPorts?: ReadonlySet<number>
  daemonPid?: number
  maxListeners?: number
}

const protectedNames = new Set([
  "system",
  "registry",
  "smss.exe",
  "csrss.exe",
  "wininit.exe",
  "services.exe",
  "lsass.exe",
  "svchost.exe",
  "winlogon.exe",
  "fontdrvhost.exe",
  "dwm.exe",
  "devstation.jobsupervisor.exe",
])

function listenerKey(listener: NativeListener): string {
  return [
    listener.protocol,
    listener.addressFamily,
    listener.localAddress.toLowerCase(),
    listener.scopeId ?? 0,
    listener.localPort,
    listener.process.pid,
    listener.process.creationTime ?? "unknown",
  ].join(":")
}

function processIdentityKey(
  process: Pick<NativeListener["process"], "pid" | "creationTime">
): string {
  return `${process.pid}:${process.creationTime ?? "unknown"}`
}

function hashIdentity(...parts: (string | number)[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}

function sameEndpoint(left: NativeListener, right: NativeListener): boolean {
  return (
    left.protocol === right.protocol &&
    left.addressFamily === right.addressFamily &&
    left.localAddress.toLowerCase() === right.localAddress.toLowerCase() &&
    (left.scopeId ?? 0) === (right.scopeId ?? 0) &&
    left.localPort === right.localPort
  )
}

function sameIdentity(left: NativeListener, right: NativeListener): boolean {
  return (
    left.process.pid === right.process.pid &&
    !!left.process.creationTime &&
    left.process.creationTime === right.process.creationTime
  )
}

function compare(left: NativeListener, right: NativeListener): number {
  return (
    left.localPort - right.localPort ||
    left.protocol.localeCompare(right.protocol) ||
    left.addressFamily.localeCompare(right.addressFamily) ||
    left.localAddress.localeCompare(right.localAddress, undefined, {
      numeric: true,
    }) ||
    left.process.pid - right.process.pid
  )
}

export class PortManager {
  private readonly adapter: PortOperatingSystemAdapter
  private readonly now: () => Date
  private readonly confirmationTtlMs: number
  private readonly protectedPorts: ReadonlySet<number>
  private readonly daemonPid: number
  private readonly maxListeners: number
  private readonly confirmations = new Map<string, Confirmation>()
  private readonly terminating = new Set<string>()
  private inFlightInventory?: Promise<NativeInventory>
  private inFlightDevelopment?: ReturnType<PortManager["projectListeners"]>

  constructor(
    private readonly processes: ProcessManager,
    dependencies: PortManagerDependencies = {}
  ) {
    this.adapter = dependencies.adapter ?? new WindowsPortAdapter()
    this.now = dependencies.now ?? (() => new Date())
    this.confirmationTtlMs = dependencies.confirmationTtlMs ?? 30_000
    this.protectedPorts = dependencies.protectedPorts ?? new Set()
    this.daemonPid = dependencies.daemonPid ?? process.pid
    this.maxListeners = dependencies.maxListeners ?? 4_096
  }

  private pruneConfirmations(time: number) {
    for (const [id, confirmation] of this.confirmations)
      if (confirmation.expiresAt < time || this.confirmations.size > 512)
        this.confirmations.delete(id)
  }

  private protected(
    listener: NativeListener,
    protectedPids: ReadonlySet<number>
  ): boolean {
    const name = listener.process.name?.toLowerCase() ?? ""
    const path = listener.process.executablePath?.toLowerCase() ?? ""
    const windows =
      (process.env.SystemRoot ?? "C:\\Windows").toLowerCase() + "\\"
    return (
      listener.process.pid <= 4 ||
      protectedPids.has(listener.process.pid) ||
      listener.process.sessionId === 0 ||
      protectedNames.has(name) ||
      name.startsWith("postgres") ||
      name === "devstation.portmanager.exe" ||
      path.includes("\\postgresql\\") ||
      path.startsWith(windows)
    )
  }

  private async classify(
    native: NativeListener[],
    issueConfirmations: boolean,
    protectionInventory: NativeListener[] = native
  ): Promise<LocalListener[]> {
    const inspectedAt = this.now()
    const protectedPids = new Set<number>([this.daemonPid])
    for (const listener of protectionInventory)
      if (this.protectedPorts.has(listener.localPort))
        protectedPids.add(listener.process.pid)
    const ownershipByPid = new Map<
      string,
      Awaited<ReturnType<ProcessManager["resolveManagedOwnership"]>>
    >()
    const identities = [
      ...new Map(
        native
          .filter(
            (listener) =>
              listener.metadataStatus === "VERIFIED" &&
              listener.process.creationTime &&
              !this.protected(listener, protectedPids)
          )
          .map(({ process }) => [processIdentityKey(process), process])
      ).values(),
    ]
    const deadline = performance.now() + 900
    for (
      let offset = 0;
      offset < identities.length && performance.now() < deadline;
      offset += 8
    ) {
      await Promise.all(
        identities
          .slice(offset, offset + 8)
          .map(async ({ pid, creationTime }) => {
            ownershipByPid.set(
              processIdentityKey({ pid, creationTime }),
              await this.processes.resolveManagedOwnership(pid, creationTime!)
            )
          })
      )
    }
    return native.map((listener) => {
      const managed = ownershipByPid.get(processIdentityKey(listener.process))
      let ownership: ListenerOwnership
      let eligible = false
      let reasonCode: string
      let reason: string
      if (
        this.protected(listener, protectedPids) ||
        listener.metadataStatus === "RESTRICTED"
      ) {
        ownership = { kind: "PROTECTED" }
        reasonCode = "PROCESS_PROTECTED"
        reason =
          listener.metadataStatus === "RESTRICTED"
            ? "The Windows critical-process or local user and privilege checks did not allow termination."
            : "This process is protected DevStation or Windows infrastructure."
      } else if (
        managed?.owner &&
        listener.metadataStatus === "VERIFIED" &&
        listener.process.creationTime
      ) {
        ownership = { kind: "MANAGED", ...managed.owner }
        eligible = true
        reasonCode = "MANAGED_EXECUTION_ELIGIBLE"
        reason =
          "Stopping this listener stops the complete managed service execution."
      } else if (
        !managed ||
        managed.unresolved ||
        listener.metadataStatus !== "VERIFIED" ||
        !listener.process.creationTime
      ) {
        ownership = { kind: "UNKNOWN" }
        reasonCode = "PROCESS_UNKNOWN"
        reason = "Process identity or managed ownership could not be verified."
      } else {
        ownership = { kind: "EXTERNAL" }
        eligible = true
        reasonCode = "EXTERNAL_PROCESS_ELIGIBLE"
        reason =
          "Termination forcibly stops this external process and may close its other listeners."
      }
      let confirmationId: string | null = null
      let expiresAt: string | null = null
      if (eligible && issueConfirmations) {
        confirmationId = randomUUID()
        const expiration = inspectedAt.getTime() + this.confirmationTtlMs
        expiresAt = new Date(expiration).toISOString()
        this.confirmations.set(confirmationId, {
          id: confirmationId,
          expiresAt: expiration,
          used: false,
          listener,
          ownership,
        })
      }
      return {
        id: listenerKey(listener),
        protocol: listener.protocol,
        addressFamily: listener.addressFamily,
        localAddress: listener.localAddress,
        scopeId: listener.scopeId,
        localPort: listener.localPort,
        process: { ...listener.process, executablePath: null },
        ownership,
        termination: {
          eligible,
          reasonCode,
          reason,
          confirmationId,
          expiresAt,
        },
        inspectedAt: inspectedAt.toISOString(),
      }
    })
  }

  private summary(listeners: LocalListener[]) {
    return {
      listeners: listeners.length,
      uniquePorts: new Set(listeners.map((listener) => listener.localPort))
        .size,
      uniqueProcesses: new Set(
        listeners
          .filter((listener) => listener.process.pid > 0)
          .map(
            (listener) =>
              `${listener.process.pid}:${listener.process.creationTime ?? "?"}`
          )
      ).size,
      tcp: listeners.filter((listener) => listener.protocol === "TCP").length,
      udp: listeners.filter((listener) => listener.protocol === "UDP").length,
    }
  }

  private async nativeInventory(fresh = false): Promise<{
    listeners: NativeListener[]
    truncated: boolean
  }> {
    try {
      if (fresh && this.inFlightInventory) {
        // A read started before termination cannot verify the result of the stop.
        await this.inFlightInventory.catch(() => undefined)
      }
      this.inFlightInventory ??= this.adapter.inventory().finally(() => {
        this.inFlightInventory = undefined
      })
      const result = await this.inFlightInventory
      const sorted = [...result.listeners].sort(compare)
      return {
        listeners: sorted.slice(0, this.maxListeners),
        truncated: result.truncated || sorted.length > this.maxListeners,
      }
    } catch (error) {
      if (error instanceof PortNativeError)
        throw new PortManagementError(
          "PORT_INSPECTION_FAILED",
          "Local listener inspection failed."
        )
      throw error
    }
  }

  async inventory(): Promise<PortInventoryData> {
    const native = await this.nativeInventory()
    const listeners = await this.classify(native.listeners, false)
    const inspectedAt = listeners[0]?.inspectedAt ?? this.now().toISOString()
    return {
      listeners,
      inspectedAt,
      truncated: native.truncated,
      warnings: native.truncated
        ? ["The listener inventory reached its safety limit and is incomplete."]
        : [],
      summary: this.summary(listeners),
    }
  }

  async developmentInventory(port?: number) {
    this.inFlightDevelopment ??= this.nativeInventory()
      .then((native) => this.projectListeners(native))
      .finally(() => {
        this.inFlightDevelopment = undefined
      })
    const { running, byPort, truncated, ownershipIncomplete } =
      await this.inFlightDevelopment
    return port === undefined
      ? { listeners: running, truncated: truncated || ownershipIncomplete }
      : { listeners: byPort.get(port) ?? [], truncated }
  }

  private async projectListeners(native: NativeInventory) {
    const classified = await this.classify(native.listeners, false)
    const groups = new Map<string, DevelopmentPort>()
    const seenEndpoints = new Set<string>()
    let ownershipIncomplete = false
    for (const [index, listener] of classified.entries()) {
      const source = native.listeners[index]
      const {
        ownership,
        process,
        localPort,
        protocol,
        addressFamily,
        localAddress,
        scopeId,
      } = listener
      if (ownership.kind === "UNKNOWN" && source.metadataStatus === "VERIFIED")
        ownershipIncomplete = true
      const webHost =
        protocol === "TCP" &&
        ownership.kind !== "PROTECTED" &&
        ownership.kind !== "UNKNOWN"
          ? source.loopbackHttpHost
          : undefined
      const executionId = ownership.executionId ?? ""
      const id = hashIdentity(
        localPort,
        processIdentityKey(process),
        process.creationTime
          ? executionId
          : `${listener.id}:${listener.inspectedAt}`
      )
      const endpoint = {
        id: hashIdentity(listener.id, executionId),
        protocol,
        addressFamily,
        localAddress,
        scopeId,
      }
      const webUrl = webHost ? `http://${webHost}:${localPort}/` : null
      let group = groups.get(id)
      if (!group) {
        const { projectId, projectName, serviceId, serviceName } = ownership
        group = {
          id,
          port: localPort,
          pid: process.pid,
          processName: process.name,
          endpoints: [],
          webUrl,
          ownership:
            ownership.kind === "MANAGED" &&
            projectId &&
            projectName &&
            serviceId &&
            serviceName &&
            executionId
              ? {
                  kind: "MANAGED",
                  projectId,
                  projectName,
                  serviceId,
                  serviceName,
                  executionId,
                  capturedLogs: this.processes.logs.hasExecution(
                    projectId,
                    serviceId,
                    executionId
                  ),
                }
              : {
                  kind:
                    ownership.kind === "MANAGED" ? "UNKNOWN" : ownership.kind,
                },
        }
        groups.set(id, group)
      }
      if (!seenEndpoints.has(endpoint.id)) {
        seenEndpoints.add(endpoint.id)
        group.endpoints.push(endpoint)
      }
      group.webUrl ??= webUrl
    }
    const running: DevelopmentPort[] = []
    const byPort = new Map<number, DevelopmentPort[]>()
    for (const listener of groups.values()) {
      const entries = byPort.get(listener.port) ?? []
      entries.push(listener)
      byPort.set(listener.port, entries)
      if (
        listener.ownership.kind === "MANAGED" ||
        (listener.ownership.kind === "EXTERNAL" && listener.webUrl !== null)
      )
        running.push(listener)
    }
    return { running, byPort, truncated: native.truncated, ownershipIncomplete }
  }

  async inspect(port: number): Promise<PortInspectionData> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535)
      throw new PortManagementError(
        "INVALID_PORT",
        "Port must be an integer from 1 through 65535."
      )
    const time = this.now().getTime()
    this.pruneConfirmations(time)
    const native = await this.nativeInventory()
    const listeners = await this.classify(
      native.listeners.filter((listener) => listener.localPort === port),
      !native.truncated,
      native.listeners
    )
    this.pruneConfirmations(this.now().getTime())
    const inspectedAt = listeners[0]?.inspectedAt ?? this.now().toISOString()
    return {
      port,
      listeners,
      inspectedAt,
      truncated: native.truncated,
      warnings: native.truncated
        ? [
            "The listener inventory was truncated; matching results may be incomplete.",
          ]
        : [],
      summary: this.summary(listeners),
    }
  }

  async terminate(
    confirmationId: string,
    signal?: AbortSignal
  ): Promise<PortTerminationResult> {
    const intent = this.confirmations.get(confirmationId)
    if (!intent)
      throw new PortManagementError(
        "CONFIRMATION_INVALID",
        "The termination confirmation is invalid. Inspect the port again."
      )
    const confirmation = intent
    const key =
      confirmation.ownership.executionId ??
      `${intent.listener.process.pid}:${intent.listener.process.creationTime}`
    if (this.terminating.has(key))
      throw new PortManagementError(
        "TERMINATION_BUSY",
        "A stop is already in progress for this owner."
      )
    if (this.terminating.size >= 4)
      throw new PortManagementError(
        "TERMINATION_BUSY",
        "Too many stops are in progress. Inspect the port again."
      )
    this.terminating.add(key)
    try {
      if (confirmation.used)
        throw new PortManagementError(
          "CONFIRMATION_USED",
          "The termination confirmation was already used. Inspect the port again."
        )
      confirmation.used = true
      const checkIntent = () => {
        if (signal?.aborted)
          throw new PortManagementError(
            "TERMINATION_TIMEOUT",
            "The confirmation exceeded its request deadline. Inspect the port again."
          )
        if (confirmation.expiresAt <= this.now().getTime())
          throw new PortManagementError(
            "CONFIRMATION_EXPIRED",
            "The termination confirmation expired. Inspect the port again."
          )
      }
      checkIntent()

      const currentInventory = await this.nativeInventory(true)
      if (currentInventory.truncated)
        throw new PortManagementError(
          "PORT_INSPECTION_FAILED",
          "A complete listener inventory is required before termination."
        )
      const endpoints = currentInventory.listeners.filter((candidate) =>
        sameEndpoint(candidate, confirmation.listener)
      )
      const endpoint = endpoints.find((candidate) =>
        sameIdentity(candidate, confirmation.listener)
      )
      if (!endpoint && endpoints.length)
        throw new PortManagementError(
          "PROCESS_CHANGED",
          "The listener owner changed after inspection."
        )
      if (!endpoint)
        throw new PortManagementError(
          "LISTENER_CHANGED",
          "The inspected listener no longer exists."
        )
      const classified = (
        await this.classify([endpoint], false, currentInventory.listeners)
      )[0]
      if (classified.ownership.kind === "PROTECTED")
        throw new PortManagementError(
          "PROCESS_PROTECTED",
          "The process is protected and cannot be terminated."
        )
      if (classified.ownership.kind === "UNKNOWN")
        throw new PortManagementError(
          "PROCESS_UNKNOWN",
          "The process identity cannot be safely verified."
        )
      if (classified.ownership.kind !== confirmation.ownership.kind)
        throw new PortManagementError(
          "PROCESS_CHANGED",
          "The listener ownership changed after inspection."
        )

      let runtime: { projectId: string; serviceId: string } | undefined
      if (confirmation.ownership.kind === "MANAGED") {
        const owner = confirmation.ownership as ListenerOwnership &
          ManagedProcessOwnership
        if (classified.ownership.executionId !== owner.executionId)
          throw new PortManagementError(
            "PROCESS_CHANGED",
            "The managed execution changed after inspection."
          )
        await this.processes.stopConfirmedExecution(
          owner,
          endpoint.process.pid,
          async () => {
            const latest = await this.nativeInventory(true)
            if (
              latest.truncated ||
              !latest.listeners.some(
                (item) =>
                  sameEndpoint(item, endpoint) &&
                  sameIdentity(item, endpoint) &&
                  item.metadataStatus === "VERIFIED"
              )
            ) {
              throw new PortManagementError(
                "LISTENER_CHANGED",
                "The managed listener changed while waiting for the lifecycle lock."
              )
            }
            const protectedPids = new Set([
              this.daemonPid,
              ...latest.listeners
                .filter((item) => this.protectedPorts.has(item.localPort))
                .map((item) => item.process.pid),
            ])
            if (this.protected(endpoint, protectedPids))
              throw new PortManagementError(
                "PROCESS_PROTECTED",
                "The process is protected."
              )
            checkIntent()
          },
          endpoint.process.creationTime!,
          checkIntent
        )
        runtime = { projectId: owner.projectId, serviceId: owner.serviceId }
      } else {
        checkIntent()
        try {
          await this.adapter.terminate(endpoint, this.protectedPorts)
        } catch (error) {
          if (error instanceof PortNativeError) {
            const mapping: Partial<
              Record<PortNativeError["code"], PortManagementErrorCode>
            > = {
              PROCESS_UNAVAILABLE: "PROCESS_CHANGED",
              PROCESS_CHANGED: "PROCESS_CHANGED",
              LISTENER_CHANGED: "LISTENER_CHANGED",
              TERMINATION_DENIED: "TERMINATION_DENIED",
              TERMINATION_TIMEOUT: "TERMINATION_TIMEOUT",
              TERMINATION_UNVERIFIED: "TERMINATION_UNVERIFIED",
            }
            throw new PortManagementError(
              mapping[error.code] ?? "TERMINATION_UNVERIFIED",
              "The external process could not be safely terminated."
            )
          }
          throw error
        }
      }

      const after = await this.nativeInventory(true).catch(() => null)
      const matches =
        after?.listeners.filter((candidate) =>
          sameEndpoint(candidate, confirmation.listener)
        ) ?? []
      const replacementDetected = matches.some(
        (item) =>
          !!item.process.creationTime &&
          !sameIdentity(item, confirmation.listener)
      )
      const listenerReleased =
        !!after && !after.truncated && matches.length === 0
      return {
        confirmationId,
        ownership: confirmation.ownership.kind,
        processTerminated: true,
        listenerReleased,
        replacementDetected,
        verifiedAt: this.now().toISOString(),
        message: replacementDetected
          ? "The selected process stopped, but another process bound the endpoint."
          : listenerReleased
            ? "The selected process stopped and the inspected endpoint was released."
            : "The process stopped, but endpoint release could not be verified yet.",
        ...(runtime ? { runtime } : {}),
      }
    } finally {
      this.terminating.delete(key)
    }
  }
}
