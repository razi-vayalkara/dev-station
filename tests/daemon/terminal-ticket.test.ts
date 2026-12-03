import assert from "node:assert/strict"
import test from "node:test"
import {
  consumeTerminalTicket,
  issueTerminalTicket,
} from "../../lib/daemon/terminal-ticket.ts"

const environment = { DAEMON_AUTH_TOKEN: "a".repeat(43) }

test("terminal attachment tickets are scoped, signed, short lived, and single use", (context) => {
  const id = "8d57f053-2e72-4b3d-a2da-079eeeb2fac7"
  const issued = issueTerminalTicket(id, environment)
  assert.equal(consumeTerminalTicket(issued.ticket, environment), id)
  assert.equal(consumeTerminalTicket(issued.ticket, environment), undefined)
  const changed =
    issued.ticket.slice(0, -1) + (issued.ticket.endsWith("a") ? "b" : "a")
  assert.equal(consumeTerminalTicket(changed, environment), undefined)
  assert.ok(Date.parse(issued.expiresAt) > Date.now())
  const expiring = issueTerminalTicket(id, environment)
  context.mock.method(Date, "now", () => Date.parse(expiring.expiresAt) + 1)
  assert.equal(consumeTerminalTicket(expiring.ticket, environment), undefined)
})
