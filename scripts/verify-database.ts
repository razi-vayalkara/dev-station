import "dotenv/config"

import { getDatabaseClient } from "@/lib/persistence/client"

async function verifyDatabase(): Promise<void> {
  const database = getDatabaseClient()

  try {
    await database.$connect()

    const [projectCount, serviceCount] = await Promise.all([
      database.project.count(),
      database.service.count(),
    ])

    console.log(
      `Database verification passed. Expected schema is available (${projectCount} projects, ${serviceCount} services).`
    )
  } finally {
    await database.$disconnect()
  }
}

verifyDatabase().then(
  () => process.exit(0),
  (error: unknown) => {
    const message =
      error instanceof Error ? error.message : "Unknown database error"
    const redactedMessage = process.env.DATABASE_URL
      ? message.replaceAll(process.env.DATABASE_URL, "[redacted]")
      : message

    console.error(`Database verification failed: ${redactedMessage}`)
    process.exit(1)
  }
)
