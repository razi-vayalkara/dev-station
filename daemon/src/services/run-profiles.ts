import { setTimeout as delay } from "node:timers/promises"
import { getApplicationDatabase } from "../../../lib/persistence/application-database.ts"
import { listServices } from "../../../lib/persistence/services.ts"
import {
  ProfileError,
  type Profile,
  type ProfileRequest,
  type ProfileResult,
} from "../../../lib/contracts/run-profiles.ts"
import { sourceErrors } from "../../../lib/contracts/source-control.ts"
import { scanWorkspace } from "../discovery/workspace-scanner.ts"
import { digest } from "../discovery/manifest-reader.ts"
import type { ProcessManager } from "../process/manager.ts"
import { ProcessControlError } from "../process/errors.ts"
import { WindowsPortAdapter } from "../ports/native.ts"
import {
  inspectRegisteredProjectRoot,
  inspectServiceDirectory,
} from "./filesystem.ts"
import {
  GitFailure,
  checkRunning,
  gitExecutable,
  owner,
  readRepository,
  switchBranch,
} from "./source-control.ts"

type Run = Extract<ProfileRequest, { action: "run" }>
export type Runner = Pick<
  ProcessManager,
  | "withBranchSwitch"
  | "withProfileStartup"
  | "withProfileRun"
  | "startProfileStep"
  | "getRuntime"
  | "resolveManagedOwnership"
  | "workload"
>
class LaunchIssue extends Error {}

async function checkBranches(
  input: Run,
  profile: Profile,
  rootPath: string,
  directories: string[],
  manager: Runner,
  result: ProfileResult,
  signal: AbortSignal
) {
  const branches = profile.configuration.branches
  if (input.review.length !== branches.length) throw new GitFailure("GIT_STALE")
  if (!branches.length) return async () => {}
  const git = await gitExecutable(signal)
  if (!git) throw new GitFailure("GIT_UNAVAILABLE")
  const inventory = await scanWorkspace({ rootPath, depth: 16 }, signal)
  if (inventory.status !== "complete") throw new GitFailure("GIT_PARTIAL")
  const roots = inventory.repositories.map(({ rootPath: root }) => ({
    root,
    id: digest(root.toLowerCase()),
  }))
  const selected = directories.map((d) => owner(roots, d)?.id)
  const plans: {
    root: string
    repository: string
    target: string
    commit: string
    change: boolean
    revision: string
  }[] = []
  for (const { repository, target } of branches) {
    const root = roots.find((r) => r.id === repository)?.root
    const review = input.review.find((r) => r.repository === repository)
    if (!root || !review || !selected.includes(repository))
      throw new GitFailure("GIT_STALE")
    const repo = await readRepository(git, root, signal)
    const commit = repo.local.find((b) => b.name === target)?.commit
    if (!commit || repo.revision !== review.revision || !repo.head)
      throw new GitFailure("GIT_STALE")
    if (repo.busy) throw new GitFailure("GIT_BUSY")
    const change = repo.branch !== target
    if (change && !review.confirmSwitch)
      throw new LaunchIssue(
        "Confirm all branch changes before running this profile."
      )
    if (change && (repo.dirty || repo.untracked))
      throw new GitFailure("GIT_DIRTY")
    plans.push({
      root,
      repository,
      target,
      commit,
      change,
      revision: repo.revision,
    })
  }
  const changes = plans.filter((p) => p.change)
  if (changes.length)
    await manager.withBranchSwitch(async (ids) => {
      const db = getApplicationDatabase()
      const active = await db.service.findMany({
        where: { id: { in: ids } },
        select: { workingDirectory: true },
      })
      if (active.length !== ids.length) throw new GitFailure("GIT_ACTIVE")
      for (const plan of changes)
        await checkRunning(
          plan.root,
          active.map((s) => s.workingDirectory)
        )
      for (const plan of changes) {
        await switchBranch(
          git,
          plan.root,
          {
            ...plan,
            action: "switch",
            projectId: input.projectId,
            confirmed: true,
          },
          signal
        )
        result.switched.push(plan.repository)
      }
    })
  return async () => {
    for (const plan of plans) {
      const actual = await readRepository(git, plan.root, signal)
      if (
        actual.branch !== plan.target ||
        actual.head !== plan.commit ||
        actual.busy
      )
        throw new GitFailure("GIT_STALE")
    }
  }
}

export async function listenerReady(
  manager: Runner,
  port: number,
  executionId: string
) {
  const { listeners } = await new WindowsPortAdapter().inventory()
  for (const listener of listeners) {
    if (
      listener.protocol !== "TCP" ||
      listener.localPort !== port ||
      !listener.process.creationTime
    )
      continue
    const { owner } = await manager.resolveManagedOwnership(
      listener.process.pid,
      listener.process.creationTime
    )
    if (owner?.executionId === executionId) return true
  }
  return false
}

export async function runProfile(
  input: Run,
  manager: Runner,
  result: ProfileResult,
  signal: AbortSignal,
  ready = listenerReady
) {
  const { projectId } = input
  let serviceId: string | null = null
  try {
    const profile = result.profiles.find(
      (p) => p.id === input.id && p.revision === input.revision
    )
    if (!profile) throw new ProfileError("PROFILE_STALE")
    const db = getApplicationDatabase()
    const project = await db.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { rootPath: true },
    })
    const root = await inspectRegisteredProjectRoot(project.rootPath)
    const services = await listServices(projectId)
    const active = manager.workload().entries
    const ports = new Set<number>()
    const launches = profile.configuration.steps.map((step) => {
      serviceId = step.serviceId
      const service = services.find((s) => s.id === step.serviceId)
      if (!service) throw new ProfileError("PROFILE_STALE")
      if (active.some((r) => r.id === service.id))
        throw new LaunchIssue(
          "Stop selected services before running a profile."
        )
      const port = step.port ?? service.configuredPort
      if (step.healthCheck && !port)
        throw new LaunchIssue("The listener check requires a configured port.")
      if (port && ports.has(port))
        throw new LaunchIssue("Two selected services use the same port.")
      if (port) ports.add(port)
      return { step, service, port }
    })
    serviceId = null
    const directories = []
    for (const { service } of launches)
      directories.push(
        (await inspectServiceDirectory(root, service.workingDirectory))
          .displayPath
      )
    const verify = await checkBranches(
      input,
      profile,
      root,
      directories,
      manager,
      result,
      signal
    )
    await manager.withProfileStartup(
      projectId,
      launches.map((l) => l.step.serviceId),
      async () => {
        await verify()
        const executions = new Map<string, string>()
        for (const { service, step, port } of launches) {
          serviceId = service.id
          signal.throwIfAborted()
          for (const dep of step.dependsOn) {
            const state = await manager.getRuntime(projectId, dep, signal)
            if (
              state.status !== "RUNNING" ||
              state.executionId !== executions.get(dep)
            )
              throw new LaunchIssue("A required service stopped or restarted.")
          }
          const launched = await manager.startProfileStep(
            projectId,
            step,
            service.updatedAt,
            signal
          )
          const execution = launched.executionId
          if (!execution)
            throw new LaunchIssue("Startup failed. Check the service logs.")
          result.started.push(service.id)
          const deadline = Date.now() + 30000
          for (;;) {
            signal.throwIfAborted()
            const state = await manager.getRuntime(
              projectId,
              service.id,
              signal
            )
            if (
              state.executionId !== execution ||
              !["PREPARING", "STARTING", "RUNNING"].includes(state.status)
            )
              throw new LaunchIssue("Service startup stopped. Check the logs.")
            if (
              state.status === "RUNNING" &&
              (!step.healthCheck || (await ready(manager, port!, execution)))
            )
              break
            if (Date.now() >= deadline)
              throw new LaunchIssue("Timed out waiting for service readiness.")
            await delay(400, undefined, { signal })
          }
          executions.set(service.id, execution)
        }
      }
    )
  } catch (error) {
    const message =
      error instanceof GitFailure
        ? sourceErrors[error.code]
        : error instanceof LaunchIssue || error instanceof ProfileError
          ? error.message
          : error instanceof ProcessControlError
            ? "Service operation failed (" + error.code + ")."
            : signal.aborted
              ? "Profile startup timed out or was cancelled."
              : "Could not verify startup. Check services and branches."
    result.failure = { serviceId, message }
  }
}
