import { openFixture, replaceCommands, saveEnvironment } from "./fixture.mjs"

const database = openFixture(process.argv[2], "fixture.sqlite", 1000)
process.once("message", async ({ serviceId, commands, rows }) => {
  let report
  try {
    if (commands) {
      await replaceCommands(database, serviceId, commands)
      report = { applied: true }
    } else {
      report = { applied: await saveEnvironment(database, serviceId, 0, rows) }
    }
  } catch (error) {
    report = { error: error.code ?? error.name }
  } finally {
    await database.$disconnect()
  }
  process.send(report, () => process.disconnect())
})
process.send("ready")
