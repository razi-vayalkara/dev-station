import { performance } from "node:perf_hooks"
import {
  DISCOVERY_RESPONSE_BYTES,
  discoveryResultSchema,
  type DiscoveryResult,
} from "../../../lib/contracts/discovery.ts"
import { getProject } from "../../../lib/persistence/projects.ts"
import {
  getService,
  ServicePersistenceError,
} from "../../../lib/persistence/services.ts"
import path from "node:path"
import { normalizeWindowsProjectPath } from "../../../lib/persistence/paths.ts"
import { resolveServiceArguments } from "../../../lib/services/configuration.ts"
import {
  FilesystemError,
  inspectRegisteredProjectRoot,
} from "../services/filesystem.ts"
import {
  ManifestReader,
  safeRelative,
  safeWindowsRoot,
} from "./manifest-reader.ts"
import { Evidence } from "./evidence.ts"
import { detectors } from "./detector-registry.ts"

const MAX_CONCURRENT = 3
const MAX_WAITERS = 16
const MAX_SCAN_MS = 3_500

export class DiscoveryError extends Error {
  constructor(
    readonly code: "SCAN_TIMEOUT" | "SCAN_CANCELLED" | "SCAN_CAPACITY",
    message: string
  ) {
    super(message)
  }
}

export type DiscoveryTarget = {
  root: string
  directory: string
  executable: string
  args?: string[]
  projectRevision: string
  serviceRevision: string
}

async function resolveTarget(
  projectId: string,
  serviceId: string
): Promise<DiscoveryTarget> {
  const service = await getService(projectId, serviceId)
  const project = await getProject(projectId)
  if (!project)
    throw new ServicePersistenceError("PROJECT_NOT_FOUND", "Project not found.")
  let storedRoot: string
  try {
    storedRoot = normalizeWindowsProjectPath(project.rootPath).rootPath
  } catch {
    throw new FilesystemError(
      "UNSUPPORTED_PATH",
      "The directory path format is not supported."
    )
  }
  if (!safeWindowsRoot(storedRoot)) {
    throw new FilesystemError(
      "UNSUPPORTED_PATH",
      "The registered root path format is not supported."
    )
  }
  const root = await inspectRegisteredProjectRoot(storedRoot)
  let storedDirectory: string
  try {
    storedDirectory = normalizeWindowsProjectPath(
      service.workingDirectory
    ).rootPath
  } catch {
    throw new FilesystemError(
      "UNSUPPORTED_PATH",
      "The directory path format is not supported."
    )
  }
  const relative = path.win32
    .relative(root, storedDirectory)
    .replaceAll("\\", "/")
  if (
    relative.split("/").includes("..") ||
    path.win32.isAbsolute(relative) ||
    !safeRelative(relative)
  ) {
    throw new FilesystemError(
      "INVALID_SERVICE_DIRECTORY",
      "The service directory is outside the supported discovery scope."
    )
  }
  return {
    root,
    directory: path.join(root, relative),
    executable: service.executable,
    args: resolveServiceArguments(service),
    projectRevision: project.updatedAt.toISOString(),
    serviceRevision: service.updatedAt.toISOString(),
  }
}

export async function scanTarget(
  projectId: string,
  serviceId: string,
  target: DiscoveryTarget,
  check = () => {},
  signal?: AbortSignal
): Promise<DiscoveryResult> {
  const reader = new ManifestReader(
    target.root,
    target.directory,
    check,
    signal
  )
  await reader.verifyServiceDirectory()
  const evidence = new Evidence(reader, projectId, serviceId)
  const args = target.args ?? []
  const simpleTask =
    args.length === 2 &&
    args[0] === "run" &&
    /^[A-Za-z0-9_][A-Za-z0-9_.:@/-]{0,199}$/.test(args[1])
  const manager = /^(?:npm|pnpm|yarn|bun)(?:\.cmd)?$/.test(target.executable)
  const invocation =
    (/^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(target.executable) &&
      args.length === 0) ||
    (manager && simpleTask)
      ? { executable: target.executable, args }
      : null
  evidence.command(
    {
      category: "configured",
      name: "Service launch",
      task: null,
      scope: "service",
      source: null,
      cwd: reader.relative(target.directory),
      packageManager: null,
      confidence: "declared",
      fingerprint: null,
      invocation,
      reason: invocation
        ? null
        : "Launch arguments are shown in Service Configuration.",
    },
    invocation ? [invocation.executable, ...invocation.args].join(" ") : null
  )
  for (const detector of detectors) {
    check()
    await detector(evidence)
  }
  await reader.verifyServiceDirectory()
  check()
  const result: DiscoveryResult = {
    projectId,
    serviceId,
    projectRevision: target.projectRevision,
    serviceRevision: target.serviceRevision,
    scannedAt: new Date().toISOString(),
    status: "complete",
    technologies: evidence.technologies,
    files: reader.files,
    warnings: reader.warnings,
    packageManagers: evidence.packageManagers,
    packages: evidence.packages,
    composeServices: evidence.composeServices,
    commands: evidence.commands,
  }
  while (
    Buffer.byteLength(JSON.stringify({ ok: true, data: result })) >
    DISCOVERY_RESPONSE_BYTES - 1024
  ) {
    if (result.commands.length > 1) result.commands.pop()
    else if (result.packages.length) result.packages.pop()
    else if (result.composeServices.length) result.composeServices.pop()
    else if (result.technologies.length) result.technologies.pop()
    else if (result.files.length) result.files.pop()
    else throw new Error("Discovery response limit exceeded.")
    reader.warn("RESPONSE_LIMIT")
  }
  result.status = result.warnings.length
    ? "partial"
    : result.technologies.length
      ? "complete"
      : "unknown"
  return discoveryResultSchema.parse(result)
}

type Flight = {
  controller: AbortController
  promise: Promise<DiscoveryResult>
  waiters: number
}

const cancelled = () =>
  new DiscoveryError("SCAN_CANCELLED", "Discovery was cancelled.")
const timedOut = () =>
  new DiscoveryError("SCAN_TIMEOUT", "Discovery exceeded its deadline.")
const busy = () =>
  new DiscoveryError("SCAN_CAPACITY", "Discovery is busy. Try again shortly.")

export class DiscoveryService {
  private readonly flights = new Map<string, Flight>()

  constructor(
    private readonly requestTimeoutMs: number,
    private readonly resolve = resolveTarget,
    private readonly scan = scanTarget
  ) {}

  async discover(projectId: string, serviceId: string, signal: AbortSignal) {
    if (signal.aborted) throw cancelled()
    const key = projectId + "/" + serviceId
    let flight = this.flights.get(key)
    if (!flight) {
      if (this.flights.size >= MAX_CONCURRENT) throw busy()
      const controller = new AbortController()
      const timeout = Math.min(
        MAX_SCAN_MS,
        Math.max(1, this.requestTimeoutMs - 100)
      )
      const deadline = performance.now() + timeout
      const timer = setTimeout(() => controller.abort(timedOut()), timeout)
      timer.unref()
      const check = () => {
        if (performance.now() >= deadline && !controller.signal.aborted)
          controller.abort(timedOut())
        controller.signal.throwIfAborted()
      }
      const promise = (async () => {
        const target = await this.resolve(projectId, serviceId)
        check()
        const result = await this.scan(
          projectId,
          serviceId,
          target,
          check,
          controller.signal
        )
        check()
        return result
      })().finally(() => {
        clearTimeout(timer)
        this.flights.delete(key)
      })
      flight = { controller, promise, waiters: 0 }
      this.flights.set(key, flight)
    }
    if (flight.waiters >= MAX_WAITERS || flight.controller.signal.aborted)
      throw busy()
    const current = flight
    current.waiters++
    const abort = AbortSignal.any([signal, current.controller.signal])
    let onAbort: () => void
    try {
      return await new Promise<DiscoveryResult>((resolve, reject) => {
        onAbort = () =>
          reject(
            signal.aborted ? cancelled() : current.controller.signal.reason
          )
        current.promise.then(resolve, reject)
        if (abort.aborted) onAbort()
        else abort.addEventListener("abort", onAbort, { once: true })
      })
    } finally {
      abort.removeEventListener("abort", onAbort!)
      if (--current.waiters === 0 && this.flights.get(key) === current)
        current.controller.abort(cancelled())
    }
  }
}
