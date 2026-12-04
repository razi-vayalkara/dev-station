import assert from "node:assert/strict"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { createConnection } from "node:net"
import { once } from "node:events"

const chunks = []
for await (const part of process.stdin) chunks.push(part)
const { role, generation, name, key } = JSON.parse(Buffer.concat(chunks))
const mode = process.argv[2]
const socket = createConnection("\\\\.\\pipe\\" + name)
await once(socket, "connect")
const input = socket[Symbol.asyncIterator]()
let pending = Buffer.alloc(0)
async function take(length) {
  while (pending.length < length) {
    const { value, done } = await input.next()
    assert(!done)
    pending = Buffer.concat([pending, value])
  }
  const result = pending.subarray(0, length)
  pending = pending.subarray(length)
  return result
}

async function read() {
  const size = (await take(4)).readUInt32BE()
  assert(size > 0 && size <= 16384)
  return JSON.parse(await take(size))
}

function write(message) {
  const body = Buffer.from(JSON.stringify(message))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length)
  socket.write(Buffer.concat([header, body]))
}

function proof(message, session = []) {
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update(
      [
        mode === "wrong-role" ? "daemon" : role,
        mode === "stale" ? "previous-generation" : generation,
        ...session,
        message,
      ].join("|")
    )
    .digest("hex")
}

if (mode === "auth-timeout") {
  // Complete transport and identity checks, then deliberately withhold the client proof.
  socket.resume()
  await once(socket, "close")
} else {
  await exchange()
}

async function exchange() {
  const challenge = await read()
  const nonce = randomBytes(32).toString("hex")
  write({ nonce, proof: proof("client|" + challenge.nonce + "|" + nonce) })
  if (mode === "wrong-role" || mode === "stale") {
    await once(socket, "close")
  } else {
    const answer = await read()
    const expected = proof("server|" + challenge.nonce + "|" + nonce)
    assert(timingSafeEqual(Buffer.from(answer.proof), Buffer.from(expected)))
    const session = [challenge.nonce, nonce]
    for (const sequence of [1, 2]) {
      const payload = Buffer.from(
        JSON.stringify({ request: sequence })
      ).toString("base64")
      const message = {
        sequence,
        payload,
        proof: proof("in|" + sequence + "|" + payload, session),
      }
      write(message)
      const reply = await read()
      assert.equal(reply.sequence, sequence)
      assert.equal(
        reply.proof,
        proof("out|" + sequence + "|" + reply.payload, session)
      )
      assert.deepEqual(JSON.parse(Buffer.from(reply.payload, "base64")), {
        reply: sequence,
      })
      if (mode === "replay") {
        write(message)
        break
      }
    }
    socket.end()
  }
}
