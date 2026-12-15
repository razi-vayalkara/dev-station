import { randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  connectApplicationDatabase,
  disconnectApplicationDatabase,
  getApplicationDatabase,
} from "../../lib/persistence/application-database.ts"

export async function openSqliteFixture(context: { after: (callback: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), "devstation-sqlite-test-"))
  const previous = { file: process.env.DEVSTATION_SQLITE_FILE, key: process.env.DEVSTATION_ENV_ENCRYPTION_KEY }
  process.env.DEVSTATION_SQLITE_FILE = join(root, "application.sqlite")
  process.env.DEVSTATION_ENV_ENCRYPTION_KEY = randomBytes(32).toString("base64")
  context.after(async () => {
    await disconnectApplicationDatabase()
    if (previous.file === undefined) delete process.env.DEVSTATION_SQLITE_FILE
    else process.env.DEVSTATION_SQLITE_FILE = previous.file
    if (previous.key === undefined) delete process.env.DEVSTATION_ENV_ENCRYPTION_KEY
    else process.env.DEVSTATION_ENV_ENCRYPTION_KEY = previous.key
    await rm(root, { recursive: true, force: true })
  })
  await connectApplicationDatabase()
  return getApplicationDatabase()
}
