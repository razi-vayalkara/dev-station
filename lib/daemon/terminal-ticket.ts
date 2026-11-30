import { createHmac, randomUUID, timingSafeEqual } from "node:crypto"

interface TicketPayload {
  v: 1
  terminalId: string
  expires: number
  nonce: string
}
const used = new Map<string, number>()
type TicketEnvironment = Readonly<Record<string, string | undefined>>
function secret(environment: TicketEnvironment = process.env) {
  const value = environment.DAEMON_AUTH_TOKEN
  if (!value) throw new Error("Daemon authentication is not configured.")
  return value
}
function sign(encoded: string, environment?: TicketEnvironment) {
  return createHmac("sha256", secret(environment))
    .update(`terminal-attach:${encoded}`)
    .digest("base64url")
}

export function issueTerminalTicket(
  terminalId: string,
  environment?: TicketEnvironment
) {
  const payload: TicketPayload = {
    v: 1,
    terminalId,
    expires: Date.now() + 15_000,
    nonce: randomUUID(),
  }
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return {
    ticket: `${encoded}.${sign(encoded, environment)}`,
    expiresAt: new Date(payload.expires).toISOString(),
  }
}

export function consumeTerminalTicket(
  ticket: string,
  environment?: TicketEnvironment
): string | undefined {
  if (ticket.length > 1024) return
  const [encoded, signature, extra] = ticket.split(".")
  if (!encoded || !signature || extra) return
  const expected = Buffer.from(sign(encoded, environment)),
    supplied = Buffer.from(signature)
  if (
    expected.length !== supplied.length ||
    !timingSafeEqual(expected, supplied)
  )
    return
  let payload: TicketPayload
  try {
    payload = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8")
    ) as TicketPayload
  } catch {
    return
  }
  const now = Date.now()
  for (const [nonce, expiry] of used) if (expiry < now) used.delete(nonce)
  if (
    !payload ||
    payload.v !== 1 ||
    payload.expires < now ||
    payload.expires > now + 16_000 ||
    !/^[0-9a-f-]{36}$/i.test(payload.terminalId) ||
    !/^[0-9a-f-]{36}$/i.test(payload.nonce) ||
    used.has(payload.nonce) ||
    used.size >= 1024
  )
    return
  used.set(payload.nonce, payload.expires)
  return payload.terminalId
}
