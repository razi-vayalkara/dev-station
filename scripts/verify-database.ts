import "dotenv/config"
import { connectApplicationDatabase, disconnectApplicationDatabase } from "../lib/persistence/application-database.ts"

try {
  await connectApplicationDatabase()
  console.log("SQLite connection verified.")
} catch {
  console.error("Database verification failed.")
  process.exitCode = 1
} finally {
  await disconnectApplicationDatabase()
}
