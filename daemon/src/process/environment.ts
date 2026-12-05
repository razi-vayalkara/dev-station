const SECRET_NAMES = new Set([
  "DATABASE_URL",
  "TEST_DATABASE_URL",
  "DAEMON_AUTH_TOKEN",
  "DEVSTATION_DAEMON_AUTH_TOKEN",
  "DEVSTATION_DATABASE_URL",
  "PGPASSWORD",
  "PGPASSFILE",
  "PGSSLKEY",
  "PGSSLCERT",
  "PGSSLROOTCERT",
  "DIRECT_URL",
])
const runtimeSecret = (key: string) =>
  SECRET_NAMES.has(key) ||
  key.startsWith("DEVSTATION_") ||
  key.startsWith("DAEMON_") ||
  key.startsWith("PRISMA_")

function environmentKey(value: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? value.toUpperCase() : value
}

export function createChildEnvironment(
  source: NodeJS.ProcessEnv,
  port?: { name: string; value: number },
  platform: NodeJS.Platform = process.platform,
  overrides: Record<string, string> = {}
): NodeJS.ProcessEnv {
  const result: Record<string, string | undefined> = {}
  for (const [name, value] of Object.entries(source)) {
    const key = environmentKey(name, platform)
    if (runtimeSecret(key.toUpperCase())) continue
    result[name] = value
  }
  if (port && !runtimeSecret(port.name.toUpperCase())) {
    const wanted = environmentKey(port.name, platform)
    for (const name of Object.keys(result)) {
      if (environmentKey(name, platform) === wanted) delete result[name]
    }
    result[port.name] = String(port.value)
  }
  for (const [name, value] of Object.entries(overrides)) {
    const wanted = environmentKey(name, platform)
    if (
      isProtectedEnvironmentKey(name) ||
      (name.toUpperCase() !== "DEVSTATION_TEST_PROFILE" &&
        runtimeSecret(name.toUpperCase()))
    )
      continue
    for (const inherited of Object.keys(result)) {
      if (environmentKey(inherited, platform) === wanted)
        delete result[inherited]
    }
    result[name] = value
  }
  return result as NodeJS.ProcessEnv
}
import { isProtectedEnvironmentKey } from "../../../lib/contracts/service-environments.ts"
