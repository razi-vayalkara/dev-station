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

async function main(): Promise<void> {
  try {
    const config = validateDaemonEnvironment()
    const app = createDaemonApp(config)
    const controller = await startDaemon(config, app, {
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
