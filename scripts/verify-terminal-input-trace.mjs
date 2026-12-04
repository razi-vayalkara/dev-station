import { createHash } from "node:crypto"
import { StringDecoder } from "node:string_decoder"

export function terminalOutputSummary(marker) {
  const decoder = new StringDecoder("utf8")
  const summary = {
    bytes: 0,
    chunks: 0,
    result: false,
    continuation: false,
    parserError: false,
    fileError: false,
  }
  let tail = ""
  return {
    summary,
    observe(bytes) {
      summary.bytes += bytes.length
      summary.chunks++
      const text = tail + decoder.write(bytes)
      const plain = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      summary.result ||= plain.includes(marker)
      summary.continuation ||= /(?:^|[\r\n])>>\s/.test(plain)
      summary.parserError ||=
        /ParserError|IncompleteParseException|MissingEndParenthesis|TerminatorExpectedAtEndOfString/.test(
          plain
        )
      summary.fileError ||=
        /\[Out-File\]|FileOpenFailure|DirectoryNotFoundException|UnauthorizedAccessException/.test(
          plain
        )
      tail = text.slice(-1024)
    },
  }
}

const role = process.env.DEVSTATION_TERMINAL_TRACE_ROLE
delete process.env.DEVSTATION_TERMINAL_TRACE_ROLE
if (process.connected && (role === "web" || role === "daemon"))
  await installTrace(role).catch(() => undefined)

function attempt(observe) {
  try {
    return observe()
  } catch {
    // Diagnostics must preserve the observed operation and its exceptions.
  }
}

async function installTrace(role) {
  const { WebSocket } = await import("ws")
  const nativeModules =
    role === "daemon"
      ? await Promise.all([
          import("../dist/daemon/src/terminals/manager.js"),
          import("../dist/daemon/src/terminals/native.js"),
        ])
      : undefined
  const records = []
  const streams = new Map()
  const sockets = new WeakMap()
  const nativeSessions = new WeakMap()
  const focusIn = Buffer.from("\x1b[I")
  const focusOut = Buffer.from("\x1b[O")
  let target
  let attachment
  let generation = 0
  let activeInput

  process.on("message", (message) => {
    attempt(() => {
      const type = message?.terminalTraceRequest
      if (type === "arm" && !target) target = message.data
      if (type === "arm" || type === "snapshot")
        process.send(
          {
            terminalTraceReply: type,
            value: type === "arm" ? true : snapshot(),
          },
          () => undefined
        )
    })
  })
  process.channel.unref()

  let output
  function snapshot() {
    return {
      records,
      truncated: records.length === 64,
      ...(output ? { nativeOutput: output.summary } : {}),
    }
  }

  const record = (stage, details) => {
    if (records.length < 64)
      records.push({ time: Date.now(), stage, ...details })
  }
  const recordInput = (stage, bytes) => {
    let stream = streams.get(stage)
    if (!stream) {
      stream = { hash: createHash("sha256"), bytes: 0, index: 0 }
      streams.set(stage, stream)
    }
    const enter = bytes.length === 1 && bytes[0] === 13
    const focus = bytes.equals(focusIn)
      ? "in"
      : bytes.equals(focusOut)
        ? "out"
        : undefined
    if (!enter && !focus) {
      stream.hash.update(bytes)
      stream.bytes += bytes.length
    }
    const entry = {
      generation,
      index: ++stream.index,
      bytes: bytes.length,
      enter,
      focus,
      statementMatched:
        stream.bytes === target.bytes &&
        stream.hash.copy().digest("hex") === target.sha256,
    }
    record(stage, entry)
    return entry
  }
  const inspectFrame = (socket, stage, data) => {
    if (!target || !(typeof data === "string" || Buffer.isBuffer(data))) return
    const frame = JSON.parse(data.toString())
    if (frame?.v !== 1) return
    if (frame.type === "attached") {
      if (
        frame.session?.id !== target.id ||
        frame.session.instanceId !== target.instanceId ||
        typeof frame.attachmentId !== "string"
      )
        return
      if (frame.attachmentId !== attachment) {
        attachment = frame.attachmentId
        generation++
        streams.clear()
        output = undefined
        record("attachment", { generation })
      }
      sockets.set(socket, generation)
      return
    }
    if (
      stage &&
      frame.type === "input" &&
      attachment &&
      sockets.get(socket) === generation &&
      frame.attachmentId === attachment &&
      typeof frame.data === "string"
    ) {
      recordInput(stage, Buffer.from(frame.data, "base64"))
    }
  }

  const emit = WebSocket.prototype.emit
  WebSocket.prototype.emit = function (...args) {
    if (args[0] === "message" && !args[2])
      attempt(() =>
        inspectFrame(
          this,
          role === "daemon" ? "daemonReceived" : "gatewayReceived",
          args[1]
        )
      )
    return Reflect.apply(emit, this, args)
  }
  const send = WebSocket.prototype.send
  WebSocket.prototype.send = function (...args) {
    const result = Reflect.apply(send, this, args)
    attempt(() =>
      inspectFrame(
        this,
        role === "web" ? "gatewayForwarded" : undefined,
        args[0]
      )
    )
    return result
  }
  if (!nativeModules) return

  const [{ TerminalManager }, { NativeTerminal }] = nativeModules
  const input = TerminalManager.prototype.input
  TerminalManager.prototype.input = function (...args) {
    const [id, attachmentId, bytes] = args
    const previous = activeInput
    activeInput =
      id === target?.id && attachmentId === attachment
        ? attempt(() => recordInput("managerReceived", bytes))
        : undefined
    try {
      const result = Reflect.apply(input, this, args)
      if (activeInput)
        attempt(() =>
          record("managerAdmitted", {
            ...activeInput,
            dimensions: this.get(id).dimensions,
          })
        )
      return result
    } catch (error) {
      if (activeInput)
        attempt(() =>
          record("managerRejected", {
            index: activeInput.index,
            generation: activeInput.generation,
            reason: error?.code === "INPUT_REJECTED" ? "queue" : "manager",
          })
        )
      throw error
    } finally {
      activeInput = previous
    }
  }

  const nativeEmit = NativeTerminal.prototype.emit
  NativeTerminal.prototype.emit = function (...args) {
    const session = nativeSessions.get(this)
    if (session)
      attempt(() => {
        if (args[0] === "inputAccepted") {
          const entry = session.pending.shift()
          if (entry)
            record("conptyWriteReceipt", {
              index: entry.index,
              generation: entry.generation,
              bytes: args[1],
              enter: entry.enter,
              focus: entry.focus,
              matchesAdmittedLength: args[1] === entry.bytes,
            })
        }
        if (session.output && session.generation === generation) {
          if (args[0] === "data") session.output.observe(args[1])
          if (args[0] === "exit")
            record("nativeExit", {
              code: args[1],
              verified: args[2],
              generation,
            })
        }
      })
    return Reflect.apply(nativeEmit, this, args)
  }

  const write = NativeTerminal.prototype.write
  NativeTerminal.prototype.write = function (...args) {
    const admitted = Reflect.apply(write, this, args)
    attempt(() => {
      if (activeInput) record("nativeQueue", { ...activeInput, admitted })
      if (!admitted) return
      let session = nativeSessions.get(this)
      if (!session) {
        session = { pending: [] }
        nativeSessions.set(this, session)
      }
      // Keep a slot for earlier or unrelated writes so their receipts cannot
      // consume the slot of an observed statement or Enter.
      session.pending.push(activeInput)
      if (activeInput && session.generation !== activeInput.generation) {
        session.generation = activeInput.generation
        session.output = terminalOutputSummary(target.marker)
        output = session.output
      }
    })
    return admitted
  }
}
