import "dotenv/config"
import { randomBytes } from "node:crypto"
import { appendFile, readFile } from "node:fs/promises"
import { createDatabaseClient } from "../lib/persistence/client.ts"
import { validateDatabaseUrl } from "../lib/persistence/environment.ts"

const name = "DEVSTATION_ENV_ENCRYPTION_KEY"
const path = new URL("../.env", import.meta.url)
const contents = await readFile(path, "utf8")
if (process.env[name] && !new RegExp(`^${name}=`, "m").test(contents)) {
  console.log(
    "A dedicated environment encryption key is supplied by the process environment. No file was changed."
  )
  process.exit(0)
}
if (new RegExp(`^${name}=`, "m").test(contents)) {
  console.log("A dedicated environment encryption key is already configured.")
  process.exit(0)
}
for (const [value, databaseName] of [
  [process.env.DATABASE_URL, "devstation"],
  [process.env.TEST_DATABASE_URL, "devstation_test"],
] as const) {
  const client = createDatabaseClient(validateDatabaseUrl(value, databaseName))
  try {
    if ((await client.serviceEnvironmentVariable.count()) > 0)
      throw new Error(
        "Encrypted environment records exist. Restore the previous key from backup before continuing."
      )
  } finally {
    await client.$disconnect()
  }
}
const newline = contents.endsWith("\n") ? "" : "\n"
await appendFile(
  path,
  `${newline}${name}=${randomBytes(32).toString("base64")}\n`,
  { encoding: "utf8", flag: "a" }
)
console.log(
  "A dedicated environment encryption key was added to the ignored .env file. Back up this key securely."
)
