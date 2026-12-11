import { importSnapshot, openRehearsal } from "./rehearsal.mjs"

process.once("message", ({ id, snapshot, key }) => {
  const database = openRehearsal(id)
  try {
    database.pragma("cache_size = 1")
    importSnapshot(database, snapshot, key, (table) => {
      if (table === "Service") process.exit(86)
    })
  } finally {
    database.close()
    process.disconnect()
  }
})
