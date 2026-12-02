import "dotenv/config"
import { createDatabaseClient } from "../lib/persistence/client.ts"
import { validateDatabaseUrl } from "../lib/persistence/environment.ts"

const target = process.argv[2] === "test" ? "test" : "development"
const url = validateDatabaseUrl(
  target === "test" ? process.env.TEST_DATABASE_URL : process.env.DATABASE_URL,
  target === "test" ? "devstation_test" : "devstation"
)
const database = createDatabaseClient(url)
try {
  const services = await database.service.findMany({
    select: {
      id: true,
      arguments: true,
      configuredPort: true,
      portStrategy: true,
      portEnvironmentVariable: true,
      portArguments: true,
    },
  })
  const counts = {
    ENVIRONMENT_VARIABLE: 0,
    COMMAND_ARGUMENT: 0,
    MONITOR_ONLY: 0,
  }
  const blockers: string[] = []
  for (const service of services) {
    counts[service.portStrategy]++
    if (service.portStrategy === "COMMAND_ARGUMENT") {
      const placeholders = service.portArguments.reduce(
        (total, value) => total + value.split("{{port}}").length - 1,
        0
      )
      if (
        service.configuredPort === null ||
        placeholders !== 1 ||
        service.arguments.length + service.portArguments.length > 128
      )
        blockers.push(`${service.id}: invalid argument migration`)
    }
    if (
      service.portStrategy === "ENVIRONMENT_VARIABLE" &&
      (service.configuredPort === null || !service.portEnvironmentVariable)
    )
      blockers.push(`${service.id}: invalid environment migration`)
  }
  console.log(
    JSON.stringify({
      target,
      serviceCount: services.length,
      counts,
      configuredPortCount: services.filter(
        (service) => service.configuredPort !== null
      ).length,
      blockers,
    })
  )
} finally {
  await database.$disconnect()
}
