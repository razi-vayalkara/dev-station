import path from "node:path"
import type { DiscoveredRunInput } from "../../../lib/contracts/discovery.ts"
import type { TerminalSession } from "../../../lib/contracts/terminals.ts"
import { resolveExecutable } from "../process/executable.ts"
import { ProcessControlError } from "../process/errors.ts"
import {
  TerminalManagerError,
  type TerminalManager,
} from "../terminals/manager.ts"
import type { DiscoveryService } from "./discovery.service.ts"

const MAX_CONFIRMATIONS = 128
const CONFIRMATION_TTL_MS = 5 * 60_000
const stale = () =>
  new TerminalManagerError(
    "STALE_DISCOVERED_COMMAND",
    "The command changed. Review the refreshed discovery result.",
    409
  )

export class DiscoveredRun {
  private readonly confirmations = new Map<
    string,
    {
      binding: string
      result: Promise<TerminalSession>
      expires: number
    }
  >()

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly terminals: Pick<TerminalManager, "create">,
    private readonly resolveLauncher = resolveExecutable
  ) {}

  run(
    projectId: string,
    serviceId: string,
    input: DiscoveredRunInput,
    signal: AbortSignal
  ) {
    const now = Date.now()
    for (const [id, entry] of this.confirmations) {
      if (entry.expires <= now) this.confirmations.delete(id)
    }
    const binding = JSON.stringify([
      projectId,
      serviceId,
      input.commandId,
      input.review,
    ])
    const confirmationId = input.confirmationId.toLowerCase()
    const previous = this.confirmations.get(confirmationId)
    if (previous) {
      if (previous.binding !== binding) throw stale()
      return previous.result
    }
    if (this.confirmations.size >= MAX_CONFIRMATIONS)
      throw new TerminalManagerError(
        "DISCOVERED_RUN_BUSY",
        "Too many recent launches. Try again shortly.",
        429
      )

    const confirmation = {
      binding,
      expires: Infinity,
      result: Promise.resolve()
        .then(() => this.launch(projectId, serviceId, input, signal))
        .finally(() => {
          confirmation.expires = Date.now() + CONFIRMATION_TTL_MS
        }),
    }
    this.confirmations.set(confirmationId, confirmation)
    return confirmation.result
  }

  private async launch(
    projectId: string,
    serviceId: string,
    input: DiscoveredRunInput,
    signal: AbortSignal
  ) {
    const { target, result, directoryIdentity } =
      await this.discovery.discoverForLaunch(projectId, serviceId, signal)
    const matches = result.commands.filter(({ id }) => id === input.commandId)
    const command = matches[0]
    if (
      matches.length !== 1 ||
      !command?.task ||
      !command.fingerprint ||
      command.powerShellReview !== input.review
    )
      throw stale()
    const { task, fingerprint } = command
    return this.terminals.create(
      { projectId, name: `npm run ${task}`.slice(0, 80) },
      signal,
      async (environment, launchSignal) => {
        const searchEnvironment = { ...environment }
        for (const [name, value] of Object.entries(searchEnvironment)) {
          if (name.toUpperCase() !== "PATH") continue
          searchEnvironment[name] = (value ?? "")
            .split(path.delimiter)
            .map((entry) => entry.trim().replace(/^"|"$/g, ""))
            .filter(
              (entry) =>
                path.win32.isAbsolute(entry) &&
                path.win32.parse(entry).root.length > 1
            )
            .join(path.delimiter)
        }
        let launcher
        try {
          launcher = await this.resolveLauncher(
            "npm",
            searchEnvironment,
            launchSignal
          )
        } catch (error) {
          if (!(error instanceof ProcessControlError)) throw error
          throw new TerminalManagerError(
            "NPM_LAUNCHER_UNAVAILABLE",
            "Local Station could not find a supported npm installation on PATH.",
            503
          )
        }
        if (
          !(await this.discovery.recheckLaunch(
            projectId,
            serviceId,
            target,
            fingerprint,
            directoryIdentity,
            launchSignal
          ))
        )
          throw stale()
        // Keep npm on the reviewed package even when it belongs to a workspace.
        return {
          directory: target.directory,
          executable: launcher.spawnPath,
          args: [
            ...launcher.argumentPrefix,
            "--prefix=.",
            "--workspaces=false",
            "run",
            "--",
            task,
          ],
        }
      }
    )
  }
}
