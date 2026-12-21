import { performance } from "node:perf_hooks"
import { randomUUID } from "node:crypto"
import {
  DISCOVERY_RESPONSE_BYTES,
  configurationExecutables,
  directoryDiscoveryResultSchema,
  discoveryResultSchema,
  type DirectoryDiscoveryResult,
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
import { recommendRunCommand } from "../../../lib/services/recommendations.ts"
import {
  FilesystemError,
  inspectRegisteredProjectRoot,
  inspectServiceDirectory,
} from "../services/filesystem.ts"
import {
  ManifestReader,
  digest,
  safeRelative,
  safeWindowsRoot,
} from "./manifest-reader.ts"
import { Evidence } from "./evidence.ts"
import { detectors } from "./detector-registry.ts"
import { resolveExecutable } from "../process/executable.ts"
import { ProcessControlError } from "../process/errors.ts"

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
  const target = await resolveDirectory(projectId, service.workingDirectory)
  return {
    ...target,
    executable: service.executable,
    args: resolveServiceArguments(service),
    serviceRevision: service.updatedAt.toISOString(),
  }
}

async function resolveDirectory(projectId: string, workingDirectory: string) {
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
    storedDirectory = normalizeWindowsProjectPath(workingDirectory).rootPath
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
    projectRevision: project.updatedAt.toISOString(),
  }
}

function reportConfiguredCommand(evidence: Evidence, target: DiscoveryTarget) {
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
      cwd: evidence.reader.relative(target.directory),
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
}

async function collectEvidence(evidence: Evidence, check: () => void) {
  for (const detector of detectors) {
    check()
    await detector(evidence)
  }
  const directoryIdentity = await evidence.reader.verifyServiceDirectory()
  check()
  return directoryIdentity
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
  const initialDirectoryIdentity = await reader.verifyServiceDirectory()
  const evidence = new Evidence(reader, projectId, serviceId)
  reportConfiguredCommand(evidence, target)
  const directoryIdentity = await collectEvidence(evidence, check)
  if (directoryIdentity !== initialDirectoryIdentity) {
    throw new FilesystemError(
      "INVALID_SERVICE_DIRECTORY",
      "The service directory changed during discovery."
    )
  }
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
  const cwd = reader.relative(target.directory)
  const source = cwd === "." ? "package.json" : `${cwd}/package.json`
  const manager = result.packageManagers.find((entry) => entry.cwd === cwd)
  const manifest = result.files.find((file) => file.path === source)
  if (manager?.manager === "npm" && manifest?.status === "parsed") {
    const review = digest(
      JSON.stringify([
        projectId,
        serviceId,
        target.projectRevision,
        target.serviceRevision,
        target.directory,
        directoryIdentity,
        manifest.fingerprint,
        manager,
        manager.evidence.map(
          ({ source }) =>
            result.files.find((file) => file.path === source)?.fingerprint
        ),
      ])
    )
    for (const command of result.commands) {
      if (
        command.category === "declared" &&
        command.scope === "service" &&
        command.cwd === cwd &&
        command.source === source &&
        command.fingerprint &&
        command.fingerprint === manifest.fingerprint &&
        command.task &&
        /^[A-Za-z0-9_][A-Za-z0-9_.:@/-]*$/.test(command.task) &&
        command.invocation?.executable === "npm" &&
        command.invocation.args.length === 2 &&
        command.invocation.args[0] === "run" &&
        command.invocation.args[1] === command.task
      ) {
        command.powerShellReview = digest(
          JSON.stringify([review, command.id, command.invocation])
        )
      }
    }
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

async function scanDirectory(
  projectId: string,
  workingDirectory: string,
  target: Awaited<ReturnType<typeof resolveDirectory>>,
  check: () => void,
  signal: AbortSignal
): Promise<DirectoryDiscoveryResult> {
  const reader = new ManifestReader(
    target.root,
    target.directory,
    check,
    signal
  )
  await reader.verifyServiceDirectory()
  const evidence = new Evidence(reader, projectId, null)
  await inspectServiceDirectory(target.root, target.directory)
  await collectEvidence(evidence, check)
  const executables: DirectoryDiscoveryResult["executables"] =
    await Promise.all(
      configurationExecutables.map(async (executable) => {
        try {
          const resolved = await resolveExecutable(
            executable,
            process.env,
            signal
          )
          return { executable, status: "resolvable", kind: resolved.kind }
        } catch (error) {
          signal.throwIfAborted()
          const status =
            error instanceof ProcessControlError
              ? error.code === "EXECUTABLE_NOT_FOUND"
                ? "missing"
                : "unsupported"
              : "unverified"
          return { executable, status, kind: null }
        }
      })
    )
  await reader.verifyServiceDirectory()
  check()
  const result = {
    projectId,
    projectRevision: target.projectRevision,
    workingDirectory,
    cwd: reader.relative(target.directory),
    technologies: evidence.technologies,
    packageManagers: evidence.packageManagers,
    commands: evidence.commands,
    warnings: reader.warnings,
    executables,
  }
  while (
    Buffer.byteLength(JSON.stringify({ ok: true, data: result })) >
    DISCOVERY_RESPONSE_BYTES - 1024
  ) {
    if (result.commands.length) result.commands.pop()
    else if (result.technologies.length) result.technologies.pop()
    else throw new Error("Discovery response limit exceeded.")
    reader.warn("RESPONSE_LIMIT")
  }
  return directoryDiscoveryResultSchema.parse({
    ...result,
    recommendations: {
      FRONTEND: recommendRunCommand(result, "FRONTEND")?.id ?? null,
      BACKEND: recommendRunCommand(result, "BACKEND")?.id ?? null,
      DATABASE: null,
      WORKER: recommendRunCommand(result, "WORKER")?.id ?? null,
      CUSTOM: recommendRunCommand(result, "CUSTOM")?.id ?? null,
    },
  })
}

type Flight<T> = {
  controller: AbortController
  promise: Promise<T>
  waiters: number
}

const cancelled = () =>
  new DiscoveryError("SCAN_CANCELLED", "Discovery was cancelled.")
const timedOut = () =>
  new DiscoveryError("SCAN_TIMEOUT", "Discovery exceeded its deadline.")
const busy = () =>
  new DiscoveryError("SCAN_CAPACITY", "Discovery is busy. Try again shortly.")

export class DiscoveryService {
  private readonly serviceFlights = new Map<string, Flight<DiscoveryResult>>()
  private readonly launchFlights = new Map<
    string,
    Flight<{
      target: DiscoveryTarget
      result: DiscoveryResult
      directoryIdentity: string
    }>
  >()
  private readonly directoryFlights = new Map<
    string,
    Flight<DirectoryDiscoveryResult>
  >()

  constructor(
    private readonly requestTimeoutMs: number,
    private readonly resolve = resolveTarget,
    private readonly scan = scanTarget,
    private readonly resolveUnsavedDirectory = resolveDirectory
  ) {}

  async discover(projectId: string, serviceId: string, signal: AbortSignal) {
    return this.runScan(
      this.serviceFlights,
      projectId + "/" + serviceId,
      signal,
      async (check, scanSignal) => {
        const target = await this.resolve(projectId, serviceId)
        check()
        return this.scan(projectId, serviceId, target, check, scanSignal)
      }
    )
  }

  async discoverForLaunch(
    projectId: string,
    serviceId: string,
    signal: AbortSignal
  ) {
    return this.runScan(
      this.launchFlights,
      randomUUID(),
      signal,
      async (check, scanSignal) => {
        const target = await this.resolve(projectId, serviceId)
        check()
        const reader = new ManifestReader(
          target.root,
          target.directory,
          check,
          scanSignal
        )
        const directoryIdentity = await reader.verifyServiceDirectory()
        return {
          target,
          directoryIdentity,
          result: await this.scan(
            projectId,
            serviceId,
            target,
            check,
            scanSignal
          ),
        }
      }
    )
  }

  async recheckLaunch(
    projectId: string,
    serviceId: string,
    target: DiscoveryTarget,
    fingerprint: string,
    directoryIdentity: string,
    signal: AbortSignal
  ) {
    const current = await this.resolve(projectId, serviceId)
    if (
      current.root !== target.root ||
      current.directory !== target.directory ||
      current.projectRevision !== target.projectRevision ||
      current.serviceRevision !== target.serviceRevision
    )
      return false
    const reader = new ManifestReader(
      current.root,
      current.directory,
      () => signal.throwIfAborted(),
      signal
    )
    const manifest = await reader.read(
      current.directory,
      "package.json",
      "Node package",
      true
    )
    return (
      manifest?.file.fingerprint === fingerprint &&
      (await reader.verifyServiceDirectory()) === directoryIdentity
    )
  }

  async discoverDirectory(
    projectId: string,
    workingDirectory: string,
    signal: AbortSignal
  ) {
    return this.runScan(
      this.directoryFlights,
      projectId + "/" + workingDirectory,
      signal,
      async (check, scanSignal) => {
        const target = await this.resolveUnsavedDirectory(
          projectId,
          workingDirectory
        )
        check()
        return scanDirectory(
          projectId,
          workingDirectory,
          target,
          check,
          scanSignal
        )
      }
    )
  }

  private async runScan<T>(
    flights: Map<string, Flight<T>>,
    key: string,
    signal: AbortSignal,
    scan: (check: () => void, signal: AbortSignal) => Promise<T>
  ) {
    if (signal.aborted) throw cancelled()
    let flight = flights.get(key)
    if (!flight) {
      if (
        this.serviceFlights.size +
          this.directoryFlights.size +
          this.launchFlights.size >=
        MAX_CONCURRENT
      )
        throw busy()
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
        const result = await scan(check, controller.signal)
        check()
        return result
      })().finally(() => {
        clearTimeout(timer)
        flights.delete(key)
      })
      flight = { controller, promise, waiters: 0 }
      flights.set(key, flight)
    }
    if (flight.waiters >= MAX_WAITERS || flight.controller.signal.aborted)
      throw busy()
    const current = flight
    current.waiters++
    const abort = AbortSignal.any([signal, current.controller.signal])
    let onAbort: () => void
    try {
      return await new Promise<T>((resolve, reject) => {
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
      if (--current.waiters === 0 && flights.get(key) === current)
        current.controller.abort(cancelled())
    }
  }
}
