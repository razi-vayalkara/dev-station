import "dotenv/config"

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
import { disconnectDatabaseClient } from "../../lib/persistence/client.ts"
import { ProcessManager } from "./process/manager.ts"
import { TerminalManager } from "./terminals/manager.ts"
import { createDaemonTerminalTransport } from "./terminals/transport.ts"
import { FolderPicker } from "./services/folder-picker.ts"

async function main(): Promise<void> {
  try {
    const config = validateDaemonEnvironment()
    const processManager = new ProcessManager({ protectedPorts: new Set([config.port]) })
    const terminalManager = new TerminalManager()
    const folderPicker = new FolderPicker()
    const app = createDaemonApp(config, { processManager, terminalManager, folderPicker })
    const terminalTransport: { current?: ReturnType<typeof createDaemonTerminalTransport> } = {}
    const controller = await startDaemon(config, app, {
      beginShutdown: () => { folderPicker.stop(); processManager.beginShutdown(); terminalManager.beginShutdown(); terminalTransport.current?.shutdown() },
      shutdownProcesses: async () => { await terminalManager.shutdown(); await processManager.shutdown() },
      disconnectDatabase: disconnectDatabaseClient,
      onRuntimeError: () => console.error("Daemon HTTP server encountered an error."),
    })
    terminalTransport.current = createDaemonTerminalTransport(controller.server as unknown as import("node:http").Server, config, terminalManager)

    installShutdownHandlers(controller, (error) => {
      console.error("Daemon shutdown failed.")
      // HTTP and managed process cleanup have already run. The driver may never drain.
      if (error instanceof DatabaseShutdownTimeout) process.exit(1)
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
