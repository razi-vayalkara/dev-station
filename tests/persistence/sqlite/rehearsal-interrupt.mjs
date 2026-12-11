import { importUntilInterrupted } from "./rehearsal.mjs"

process.once("message", ({ id, snapshot, key }) => {
  try {
    importUntilInterrupted(id, snapshot, key)
  } finally {
    process.disconnect()
  }
})
