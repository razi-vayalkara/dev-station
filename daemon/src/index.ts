import "dotenv/config"

import { createDaemonApp } from "./app.ts"
import {
  DaemonConfigurationError,
  validateDaemonEnvironment,
} from "./config/environment.ts"
import {
  DaemonStartupError,
  installShutdownHandlers,
  startDaemon,
} from "./lifecycle/server.ts"
import { disconnectDatabaseClient } from "../../lib/persistence/client.ts"
import { ProcessManager } from "./process/manager.ts"

async function main(): Promise<void> {
  try {
    const config = validateDaemonEnvironment()
    const processManager = new ProcessManager({ protectedPorts: new Set([config.port]) })
    const app = createDaemonApp(config, { processManager })
    const controller = await startDaemon(config, app, {
      beginShutdown: () => processManager.beginShutdown(),
      shutdownProcesses: () => processManager.shutdown(),
      disconnectDatabase: disconnectDatabaseClient,
      onRuntimeError: () => console.error("Daemon HTTP server encountered an error."),
    })

    installShutdownHandlers(controller, () => {
      console.error("Daemon shutdown failed.")
    })
    console.info(`DevStation daemon listening on http://${config.expectedHost}`)
  } catch (error) {
    if (error instanceof DaemonConfigurationError || error instanceof DaemonStartupError) {
      console.error(error.message)
    } else {
      console.error("DevStation daemon failed to start.")
    }
    process.exitCode = 1
  }
}

void main()
