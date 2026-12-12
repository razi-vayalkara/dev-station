import { randomUUID } from "node:crypto"
import { createDaemonApp } from "./app.ts"
import {
  DaemonConfigurationError,
  validateDaemonEnvironment,
} from "./config/environment.ts"
import {
  DatabaseShutdownTimeout,
  DaemonStartupError,
  installShutdownHandlers,
  startDaemon,
} from "./lifecycle/server.ts"
import { probeDatabase } from "./services/readiness.ts"
import { readWorkload } from "./lifecycle/workload.ts"
import { readBuildIdentity } from "../../lib/build-identity.ts"
import { connectApplicationDatabase, disconnectApplicationDatabase } from "../../lib/persistence/application-database.ts"
import {
  connectRuntimeControl,
  launcherMode,
} from "../../lib/launcher/runtime-control.ts"
import { ProcessManager } from "./process/manager.ts"
import { TerminalManager } from "./terminals/manager.ts"
import { createDaemonTerminalTransport } from "./terminals/transport.ts"
import { FolderPicker } from "./services/folder-picker.ts"

async function main(): Promise<void> {
  const managed = launcherMode()
  if (!managed) await import("dotenv/config")
  const control = managed ? await connectRuntimeControl("daemon") : undefined
  try {
    const config = validateDaemonEnvironment()
    await connectApplicationDatabase()
    if (managed && process.env.DEVSTATION_DATABASE_MODE === "installed") await probeDatabase()
    const protectedPorts = new Set([config.port])
    if (managed && config.webPort !== undefined)
      protectedPorts.add(config.webPort)
    const processManager = new ProcessManager({ protectedPorts })
    const terminalManager = new TerminalManager()
    const folderPicker = new FolderPicker()
    const instanceId = randomUUID()
    const app = createDaemonApp(config, {
      processManager,
      terminalManager,
      folderPicker,
      instanceId,
    })
    const terminalTransport: {
      current?: ReturnType<typeof createDaemonTerminalTransport>
    } = {}
    let admissionClosed = false
    const beginShutdown = () => {
      if (admissionClosed) return
      admissionClosed = true
      folderPicker.stop()
      processManager.beginShutdown()
      terminalManager.beginShutdown()
      terminalTransport.current?.shutdown()
    }
    const controller = await startDaemon(config, app, {
      beginShutdown,
      shutdownProcesses: async () => {
        const outcomes = await Promise.allSettled([
          terminalManager.shutdown(),
          processManager.shutdown(),
          folderPicker.shutdown(),
        ])
        if (
          outcomes.some(
            (outcome) =>
              outcome.status === "rejected" || outcome.value?.verified === false
          )
        )
          throw new Error("Native workload cleanup could not be verified.")
      },
      disconnectDatabase: disconnectApplicationDatabase,
      onRuntimeError: () =>
        console.error("Daemon HTTP server encountered an error."),
    })
    terminalTransport.current = createDaemonTerminalTransport(
      controller.server as unknown as import("node:http").Server,
      config,
      terminalManager
    )

    installShutdownHandlers(controller, (error) => {
      console.error("Daemon shutdown failed.")
      if (error instanceof DatabaseShutdownTimeout) process.exit(1)
    })
    if (control) {
      const drain = async () => {
        try {
          await controller.shutdown()
          return { status: "clean" }
        } catch {
          process.exitCode = 1
          return { status: "uncertain" }
        }
      }
      void control
        .run((operation, data) => {
          switch (operation) {
            case "snapshot":
              return readWorkload(processManager, terminalManager)
            case "confirm": {
              const revision = (data as { revision?: unknown } | null)?.revision
              if (
                admissionClosed ||
                revision !==
                  readWorkload(processManager, terminalManager).revision
              )
                return { status: "changed" }
              // Snapshot comparison and all admission closures run in one synchronous turn.
              beginShutdown()
              return { status: "accepted" }
            }
            case "drain":
              return drain()
            default:
              throw new Error("Unexpected daemon control operation.")
          }
        })
        .catch(drain)
      await control.request("ready", {
        pid: process.pid,
        nodeVersion: process.versions.node,
        instanceId,
        build: readBuildIdentity(),
      })
    }
    console.info(`DevStation daemon listening on http://${config.expectedHost}`)
  } catch (error) {
    control?.close()
    await disconnectApplicationDatabase().catch(() => undefined)
    throw error
  }
}

void main().catch((error) => {
  if (
    error instanceof DaemonConfigurationError ||
    error instanceof DaemonStartupError
  ) {
    console.error(error.message)
  } else {
    console.error("DevStation daemon failed to start.")
  }
  process.exitCode = 1
})
