import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto"
import { once } from "node:events"
import { createConnection, type Socket } from "node:net"

const MAX_FRAME = 16 * 1024
const HEX = /^[a-f0-9]{64}$/
const ID = /^[a-f0-9-]{1,64}$/

export function launcherMode(): boolean {
  return process.env.DEVSTATION_LAUNCHER_MODE === "1"
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Invalid runtime control message.")
  return value as Record<string, unknown>
}

class Frames {
  private pending = Buffer.alloc(0)
  private readonly input: AsyncIterator<Buffer>

  constructor(readonly socket: Socket) {
    this.input = socket[Symbol.asyncIterator]()
  }

  private async take(length: number): Promise<Buffer> {
    while (this.pending.length < length) {
      const { value, done } = await this.input.next()
      if (done) throw new Error("Runtime control disconnected.")
      this.pending = Buffer.concat([this.pending, value])
    }
    const result = this.pending.subarray(0, length)
    this.pending = this.pending.subarray(length)
    return result
  }

  async read(): Promise<Record<string, unknown>> {
    const length = (await this.take(4)).readUInt32BE()
    if (length < 1 || length > MAX_FRAME)
      throw new Error("Invalid runtime control frame size.")
    return record(JSON.parse((await this.take(length)).toString("utf8")))
  }

  write(value: unknown): Promise<void> {
    const payload = Buffer.from(JSON.stringify(value))
    if (payload.length > MAX_FRAME)
      throw new Error("Runtime control frame exceeds its limit.")
    const frame = Buffer.alloc(4 + payload.length)
    frame.writeUInt32BE(payload.length)
    payload.copy(frame, 4)
    return new Promise((resolve, reject) =>
      this.socket.write(frame, (error) => (error ? reject(error) : resolve()))
    )
  }
}

type Pending = {
  resolve(value: unknown): void
  reject(reason: Error): void
  timeout: ReturnType<typeof setTimeout>
}
type Incoming = (operation: string, data: unknown) => unknown

export class RuntimeControl {
  private sent = 0
  private received = 0
  private readonly pending = new Map<string, Pending>()

  constructor(
    private readonly frames: Frames,
    private readonly key: Buffer,
    private readonly session: string
  ) {}

  private proof(value: string): string {
    return createHmac("sha256", this.key)
      .update(this.session + "|" + value)
      .digest("hex")
  }

  private write(message: Record<string, unknown>): Promise<void> {
    const sequence = ++this.sent
    const payload = Buffer.from(JSON.stringify(message)).toString("base64")
    return this.frames.write({
      sequence,
      payload,
      proof: this.proof(`in|${sequence}|${payload}`),
    })
  }

  async request(operation: string, data?: unknown): Promise<unknown> {
    if (this.pending.size >= 16) throw new Error("Runtime control is busy.")
    const id = randomUUID()
    const response = new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error("Runtime control request timed out."))
        this.close()
      }, 8_000)
      this.pending.set(id, { resolve, reject, timeout })
    })
    // Register the rejection handler before the write can yield.
    const [, result] = await Promise.all([
      this.write({ id, operation, data }),
      response,
    ])
    return result
  }

  async run(handle: Incoming): Promise<void> {
    try {
      for (;;) {
        const { sequence, payload, proof } = await this.frames.read()
        if (
          sequence !== this.received + 1 ||
          typeof payload !== "string" ||
          typeof proof !== "string" ||
          !HEX.test(proof) ||
          !timingSafeEqual(
            Buffer.from(proof),
            Buffer.from(this.proof(`out|${sequence}|${payload}`))
          )
        )
          throw new Error("Runtime control authentication failed.")
        this.received++
        const { id, operation, data } = record(
          JSON.parse(Buffer.from(payload, "base64").toString("utf8"))
        )
        if (
          typeof id !== "string" ||
          !ID.test(id) ||
          typeof operation !== "string"
        )
          throw new Error("Invalid runtime control request.")
        if (operation === "result") {
          const request = this.pending.get(id)
          if (!request) throw new Error("Unexpected runtime control reply.")
          this.pending.delete(id)
          clearTimeout(request.timeout)
          request.resolve(data)
        } else {
          const reply = await handle(operation, data)
          await this.write({ id, operation: "result", data: reply })
          if (operation === "drain") {
            this.frames.socket.end()
            return
          }
        }
      }
    } finally {
      this.close()
    }
  }

  close(): void {
    this.frames.socket.destroy()
    for (const request of this.pending.values()) {
      clearTimeout(request.timeout)
      request.reject(new Error("Runtime control disconnected."))
    }
    this.pending.clear()
    this.key.fill(0)
  }
}

export async function connectRuntimeControl(
  role: "web" | "daemon"
): Promise<RuntimeControl> {
  const buffers: Buffer[] = []
  let size = 0
  for await (const buffer of process.stdin) {
    size += buffer.length
    if (size > 1024) throw new Error("Invalid runtime bootstrap.")
    buffers.push(buffer)
  }
  const encoded = Buffer.concat(buffers)
  const bootstrap = record(JSON.parse(encoded.toString("utf8")))
  encoded.fill(0)
  for (const buffer of buffers) buffer.fill(0)
  const { role: actualRole, generation, name, key: keyHex } = bootstrap
  if (
    actualRole !== role ||
    typeof generation !== "string" ||
    !/^[0-9a-f]{32}$/.test(generation) ||
    typeof name !== "string" ||
    !/^DevStation\.runtime\.[0-9a-f]{32}$/.test(name) ||
    typeof keyHex !== "string" ||
    !HEX.test(keyHex)
  )
    throw new Error("Invalid runtime bootstrap.")
  const key = Buffer.from(keyHex, "hex")
  const context = role + "|" + generation
  const proof = (value: string) =>
    createHmac("sha256", key)
      .update(context + "|" + value)
      .digest("hex")
  const socket = createConnection("\\\\.\\pipe\\" + name)
  const deadline = setTimeout(
    () => socket.destroy(new Error("Runtime handshake timed out.")),
    5000
  )
  try {
    await once(socket, "connect")
    const frames = new Frames(socket)
    const { nonce: server } = await frames.read()
    if (typeof server !== "string" || !HEX.test(server))
      throw new Error("Invalid runtime challenge.")
    const client = randomBytes(32).toString("hex")
    const nonces = server + "|" + client
    await frames.write({ nonce: client, proof: proof("client|" + nonces) })
    const answer = (await frames.read()).proof
    if (
      typeof answer !== "string" ||
      !HEX.test(answer) ||
      !timingSafeEqual(
        Buffer.from(answer),
        Buffer.from(proof("server|" + nonces))
      )
    )
      throw new Error("Runtime controller authentication failed.")
    return new RuntimeControl(frames, key, context + "|" + nonces)
  } catch (error) {
    socket.destroy()
    key.fill(0)
    throw error
  } finally {
    clearTimeout(deadline)
  }
}
