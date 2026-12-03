import "dotenv/config"
import { randomUUID } from "node:crypto"
import { createDatabaseClient } from "../lib/persistence/client.ts"
import { validateDatabaseUrl } from "../lib/persistence/environment.ts"
import { serviceConfigurationSchema } from "../lib/contracts/services.ts"
import { isProtectedEnvironmentKey } from "../lib/contracts/service-environments.ts"
import { resolveServiceArguments } from "../lib/services/configuration.ts"
import { encryptEnvironmentValue } from "../lib/persistence/environment-crypto.ts"

const target = process.argv[2] === "test" ? "test" : "development"
const url = validateDatabaseUrl(
  target === "test" ? process.env.TEST_DATABASE_URL : process.env.DATABASE_URL,
  target === "test" ? "devstation_test" : "devstation"
)
const database = createDatabaseClient(url)
try {
  const services = await database.service.findMany({
    where: {
      portStrategy: { in: ["ENVIRONMENT_VARIABLE", "COMMAND_ARGUMENT"] },
    },
  })
  const invalid: string[] = []
  for (const service of services) {
    const parsed = serviceConfigurationSchema.safeParse({
      name: service.name,
      category: service.category,
      workingDirectory: service.workingDirectory,
      executable: service.executable,
      arguments: service.arguments,
      configuredPort: service.configuredPort,
      portStrategy: service.portStrategy,
      portEnvironmentVariable: service.portEnvironmentVariable,
      portArguments: service.portArguments,
    })
    if (!parsed.success)
      invalid.push(`${service.id}: invalid legacy configuration`)
    if (
      service.portStrategy === "COMMAND_ARGUMENT" &&
      service.arguments.length + service.portArguments.length > 128
    )
      invalid.push(`${service.id}: too many arguments`)
    if (
      service.portStrategy === "ENVIRONMENT_VARIABLE" &&
      service.portEnvironmentVariable
    ) {
      if (isProtectedEnvironmentKey(service.portEnvironmentVariable))
        invalid.push(`${service.id}: protected environment key`)
      const duplicate = await database.serviceEnvironmentVariable.findFirst({
        where: {
          serviceId: service.id,
          environment: "DEVELOPMENT",
          normalizedKey: service.portEnvironmentVariable.toUpperCase(),
        },
      })
      if (duplicate)
        invalid.push(`${service.id}: environment key already exists`)
      const count = await database.serviceEnvironmentVariable.count({
        where: { serviceId: service.id, environment: "DEVELOPMENT" },
      })
      if (count >= 64)
        invalid.push(`${service.id}: Development profile is full`)
    }
  }
  if (invalid.length)
    throw new Error(`Migration stopped before writes: ${invalid.join("; ")}`)
  let migrated = 0
  for (const service of services) {
    await database.$transaction(async (tx) => {
      const current = await tx.service.findUniqueOrThrow({
        where: { id: service.id },
      })
      if (
        current.portStrategy !== service.portStrategy ||
        current.updatedAt.getTime() !== service.updatedAt.getTime()
      )
        throw new Error(
          `Migration stopped: ${service.id} changed during review.`
        )
      if (current.portStrategy === "ENVIRONMENT_VARIABLE") {
        const name = current.portEnvironmentVariable
        if (!name || isProtectedEnvironmentKey(name))
          throw new Error(
            `Migration stopped: ${service.id} has an invalid key.`
          )
        const previous = await tx.serviceEnvironmentVariable.findFirst({
          where: { serviceId: current.id, environment: "DEVELOPMENT" },
          orderBy: { position: "desc" },
          select: { position: true },
        })
        const id = randomUUID()
        await tx.serviceEnvironmentVariable.create({
          data: {
            id,
            serviceId: current.id,
            environment: "DEVELOPMENT",
            key: name,
            normalizedKey: name.toUpperCase(),
            encryptedValue: encryptEnvironmentValue(
              current.id,
              "DEVELOPMENT",
              id,
              name,
              String(current.configuredPort)
            ),
            locked: false,
            sensitive: false,
            position: (previous?.position ?? -1) + 1,
          },
        })
        await tx.service.update({
          where: { id: current.id },
          data: {
            portStrategy: "MONITOR_ONLY",
            portEnvironmentVariable: null,
            developmentRevision: { increment: 1 },
          },
        })
      } else if (current.portStrategy === "COMMAND_ARGUMENT") {
        const parsed = serviceConfigurationSchema.parse({
          name: current.name,
          category: current.category,
          workingDirectory: current.workingDirectory,
          executable: current.executable,
          arguments: current.arguments,
          configuredPort: current.configuredPort,
          portStrategy: current.portStrategy,
          portEnvironmentVariable: current.portEnvironmentVariable,
          portArguments: current.portArguments,
        })
        await tx.service.update({
          where: { id: current.id },
          data: {
            arguments: resolveServiceArguments(parsed),
            portStrategy: "MONITOR_ONLY",
            portArguments: [],
          },
        })
      }
    })
    migrated++
  }
  console.log(
    JSON.stringify({
      target,
      reviewed: services.length,
      migrated,
      remainingLegacyStrategies: await database.service.count({
        where: {
          portStrategy: { in: ["ENVIRONMENT_VARIABLE", "COMMAND_ARGUMENT"] },
        },
      }),
    })
  )
} finally {
  await database.$disconnect()
}
