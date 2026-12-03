const SECRET_NAMES = new Set([
  "DATABASE_URL",
  "TEST_DATABASE_URL",
  "DAEMON_AUTH_TOKEN",
  "DEVSTATION_DAEMON_AUTH_TOKEN",
  "DEVSTATION_DATABASE_URL",
  "PGPASSWORD",
])

function environmentKey(value: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? value.toUpperCase() : value
}

export function createChildEnvironment(
  source: NodeJS.ProcessEnv,
  port?: { name: string; value: number },
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const result: Record<string, string | undefined> = {}
  for (const [name, value] of Object.entries(source)) {
    const key = environmentKey(name, platform)
    if (SECRET_NAMES.has(key) || key.startsWith("DEVSTATION_SECRET_") || key.startsWith("DEVSTATION_INTERNAL_")) continue
    result[name] = value
  }
  if (port) {
    const wanted = environmentKey(port.name, platform)
    for (const name of Object.keys(result)) {
      if (environmentKey(name, platform) === wanted) delete result[name]
    }
    result[port.name] = String(port.value)
  }
  return result as NodeJS.ProcessEnv
}
