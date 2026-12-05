import assert from "node:assert/strict"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { TerminalManager } from "../../daemon/src/terminals/manager.ts"
import { NativeTerminal } from "../../daemon/src/terminals/native.ts"
import { ProcessManager } from "../../daemon/src/process/manager.ts"
import { PortManager } from "../../daemon/src/ports/manager.ts"
import { nativeTerminalScreen } from "../../scripts/verify-native-terminal-screen.mjs"

function outputMarker(marker: string) {
  let suffix = ""
  let seen = false
  return {
    get seen() {
      return seen
    },
    observe(data: Buffer) {
      if (seen) return
      // Markers are ASCII. Preserve byte boundaries without decoding partial UTF-8.
      const text = suffix + data.toString("latin1")
      seen = text.includes(marker)
      suffix = seen ? "" : text.slice(1 - marker.length)
    },
  }
}

test("terminal marker survives fragmented and subsequent output without matching command echo", () => {
  const marker = outputMarker("ready_0123")
  marker.observe(Buffer.from("Write-Output ('ready_'+'0123')\r\n"))
  assert.equal(marker.seen, false)
  marker.observe(Buffer.from("\x1b[32mready_01"))
  assert.equal(marker.seen, false)
  marker.observe(Buffer.from("23\x1b[0m\r\n" + "x".repeat(4096)))
  marker.observe(Buffer.from("x".repeat(4096)))
  assert.equal(marker.seen, true)
})

test(
  "paused native output bounds pending input and recovers on the same terminal",
  { skip: process.platform !== "win32", timeout: 55_000 },
  async (t) => {
    const fixture = await mkdtemp(
      join(tmpdir(), "devstation-terminal-pressure-")
    )
    const program = join(fixture, "producer.cjs")
    const start = join(fixture, "start")
    const done = join(fixture, "done")
    const manager = new TerminalManager()
    let native: NativeTerminal | undefined
    let closed: Promise<unknown[]> | undefined
    const timings: Record<string, number> = {}

    async function waitFor(
      check: () => boolean,
      phase: string,
      details: () => object,
      timeout = 5_000,
      started = performance.now()
    ) {
      const deadline = started + timeout
      while (!check() && performance.now() < deadline)
        await delay(10, undefined, { signal: t.signal })
      const elapsedMs = Math.round(performance.now() - started)
      assert.ok(
        check(),
        `${phase} timed out (${JSON.stringify({ elapsedMs, ...details() })})`
      )
      timings[phase] = elapsedMs
    }

    try {
      await writeFile(
        program,
        `
        const fs = require("node:fs")
        const [start, done] = process.argv.slice(2)
        process.stdin.setRawMode(true)
        process.stdin.resume()
        console.log("PRODUCER_READY")
        const gate = setInterval(() => {
          if (!fs.existsSync(start)) return
          clearInterval(gate)
          let remaining = 512
          const chunk = "x".repeat(8190) + "\\r\\n"
          function write(error) {
            if (error) throw error
            if (remaining-- > 0) process.stdout.write(chunk, write)
            else {
              fs.writeFileSync(done, "")
              console.log("PRODUCER_DONE")
            }
          }
          write()
        }, 10)
      `
      )
      const producerStarted = performance.now()
      native = new NativeTerminal({
        executable: process.execPath,
        arguments: [program, start, done],
        cwd: fixture,
        columns: 80,
        rows: 24,
        env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
      })
      closed = once(native, "exit")
      const output = native.process.stdout!
      const producerReady = outputMarker("PRODUCER_READY")
      const producerDone = outputMarker("PRODUCER_DONE")
      let accepted = 0
      native.on("data", (data: Buffer) => {
        producerReady.observe(data)
        producerDone.observe(data)
      })
      native.on("inputAccepted", (bytes: number) => {
        accepted += bytes
      })
      const nativeState = () => ({
        helperExited:
          native?.process.exitCode !== null ||
          native?.process.signalCode !== null,
        pipePaused: output.isPaused(),
        bufferedBytes: output.readableLength,
        acceptedBytes: accepted,
        producerDone: producerDone.seen,
      })
      await waitFor(
        () => producerReady.seen,
        "producer startup",
        () => ({ ...nativeState(), markerSeen: producerReady.seen }),
        5_000,
        producerStarted
      )

      const healthy = await manager.create({ name: "Healthy input fixture" })
      const healthyAttachment = manager.attach(healthy.id).attachmentId
      async function checkHealthy(phase: string, timeout: number) {
        const nonce = randomBytes(6).toString("hex")
        const marker = outputMarker(`DEVSTATION_${nonce}`)
        const observe = (id: string, _sequence: number, data: Buffer) => {
          if (id === healthy.id) marker.observe(data)
        }
        let admitted = false
        let inputAccepted = false
        const input = Buffer.from(`Write-Output ('DEVSTATION_'+'${nonce}')\r`)
        const acknowledge = (id: string, bytes: number) => {
          if (id === healthy.id && bytes === input.length) inputAccepted = true
        }
        const details = () => ({
          state: manager.get(healthy.id).status,
          admitted,
          inputAccepted,
          markerSeen: marker.seen,
          pipePaused: output.isPaused(),
        })
        manager.on("output", observe)
        manager.on("inputAccepted", acknowledge)
        const started = performance.now()
        try {
          assert.doesNotThrow(
            () => manager.input(healthy.id, healthyAttachment, input),
            `${phase} input must be admitted`
          )
          admitted = true
          await waitFor(
            () => marker.seen && inputAccepted,
            phase,
            details,
            timeout,
            started
          )
        } finally {
          manager.off("output", observe)
          manager.off("inputAccepted", acknowledge)
          if (!admitted)
            t.diagnostic(
              JSON.stringify({
                phase,
                elapsedMs: Math.round(performance.now() - started),
                ...details(),
              })
            )
        }
      }
      // Native READY confirms process creation. Give the first command its own
      // startup budget before measuring responsiveness under a blocked pipe.
      await checkHealthy("PowerShell command readiness", 10_000)

      // Pause the actual helper pipe, shared by output and the acknowledgements
      // sent after ConPTY writes. Producer completion is signalled out of band.
      output.pause()
      await writeFile(start, "")
      await waitFor(
        () => output.readableLength >= output.readableHighWaterMark,
        "paused helper pipe filling",
        nativeState
      )
      // NUL padding exercises the byte budget without queuing printable input
      // ahead of the interactive recovery probe inside the console itself.
      const frame = Buffer.alloc(65_536)
      assert.equal(native.write(frame), true)
      assert.equal(native.write(frame), true)
      const submitted = frame.length * 2
      assert.equal(
        native.write(frame),
        false,
        "native input exceeded its pending byte limit"
      )
      await checkHealthy(
        "independent terminal responsiveness under pressure",
        5_000
      )
      assert.ok(
        output.isPaused(),
        "helper pipe resumed during the healthy probe"
      )
      assert.equal(
        existsSync(done),
        false,
        "native producer completed while its pipe was blocked"
      )
      assert.equal(
        accepted,
        0,
        "paused transport advanced native input acknowledgements"
      )
      assert.equal(
        native.write(Buffer.from("x")),
        false,
        "input admission resumed while the pipe was blocked"
      )

      const resized = once(native, "resized", {
        signal: AbortSignal.timeout(5_000),
      })
      assert.equal(native.resize(100, 30), true)
      output.resume()
      await waitFor(
        () => accepted === submitted && producerDone.seen,
        "native pressure recovery",
        nativeState
      )
      assert.ok(existsSync(done))
      assert.deepEqual(await resized, [100, 30])

      const keystroke = Buffer.alloc(1)
      const beforeBurst = accepted
      const frameLimit = 64
      const producer = native
      for (let index = 0; index < frameLimit; index++)
        assert.equal(native.write(keystroke), true)
      assert.equal(native.write(keystroke), false)
      const burstResize = once(native, "resized", {
        signal: AbortSignal.timeout(5_000),
      })
      assert.equal(native.resize(120, 30), true)
      const refill = once(native, "inputAccepted", {
        signal: AbortSignal.timeout(5_000),
      }).then(() => assert.equal(producer.write(keystroke), true))
      const [, size] = await Promise.all([refill, burstResize])
      assert.deepEqual(size, [120, 30])
      const afterBurst = beforeBurst + frameLimit + 1
      await waitFor(
        () => accepted === afterBurst,
        "full input queue and resize recovery",
        nativeState
      )
      const recoveryInput = Buffer.from("pressure-ping")
      assert.equal(native.write(recoveryInput), true)
      await waitFor(
        () => accepted === afterBurst + recoveryInput.length,
        "recovered terminal input acknowledgement",
        nativeState
      )

      assert.equal(native.write(frame), true)
      const started = performance.now()
      assert.equal(native.terminate(), true)
      const [, cleanupVerified] = await once(native, "exit", {
        signal: AbortSignal.timeout(5_000),
      })
      assert.equal(cleanupVerified, true)
      assert.ok(
        performance.now() - started < 5_000,
        "pending native input delayed termination"
      )
      timings["native termination"] = Math.round(performance.now() - started)
      assert.equal(
        (await manager.terminate(healthy.id)).exit?.cleanupVerified,
        true
      )
      t.diagnostic(JSON.stringify(timings))
    } finally {
      try {
        // An exited helper can still have buffered output before its close event.
        native?.process.stdout?.resume()
        if (
          native &&
          native.process.exitCode === null &&
          native.process.signalCode === null
        )
          native.force()
        await closed
      } finally {
        try {
          await manager.shutdown()
        } finally {
          await rm(fixture, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          })
        }
      }
    }
  }
)

test(
  "bounded Windows output while detached reports a restoration gap and the same shell accepts interactive input",
  { skip: process.platform !== "win32", timeout: 25_000 },
  async () => {
    const manager = new TerminalManager()
    try {
      const session = await manager.create({})
      const attachment = manager.attach(session.id).attachmentId
      let tail = ""
      manager.on("output", (id: string, _sequence: number, data: Buffer) => {
        if (id === session.id)
          tail = (tail + data.toString("utf8")).slice(-1024)
      })
      const waitForMarker = async (marker: string) => {
        for (let index = 0; index < 160 && !tail.includes(marker); index++)
          await delay(50)
        assert.ok(tail.includes(marker), `Fixture marker missing: ${marker}`)
      }
      const executable = process.execPath.replaceAll("'", "''")
      const program =
        "for(let i=0;i<3600;i++)console.log(i+'0123456789'.repeat(100));console.log('VOLUME_'+'DONE')"
      await delay(500)
      manager.input(
        session.id,
        attachment,
        Buffer.from(`& '${executable}' -e "${program}"\r`)
      )
      manager.detach(session.id, attachment)
      await waitForMarker("VOLUME_DONE")
      const reattached = manager.attach(session.id)
      assert.equal(reattached.snapshot.metadata.instanceId, session.instanceId)
      assert.equal(reattached.snapshot.gap, true)
      assert.equal(manager.readOutput(session.id, 1), null)
      const active = reattached.attachmentId
      manager.input(
        session.id,
        active,
        Buffer.from(
          "$reply=Read-Host ('INPUT_'+'READY'); Write-Output ('RECEIVED_'+$reply)\r"
        )
      )
      await waitForMarker("INPUT_READY")
      manager.input(session.id, active, Buffer.from("fixture\r"))
      await waitForMarker("RECEIVED_fixture")
    } finally {
      await manager.shutdown()
    }
  }
)

test(
  "terminal-owned listener is external to managed services and closes with its job",
  { skip: process.platform !== "win32", timeout: 18_000 },
  async () => {
    const terminals = new TerminalManager()
    const ports = new PortManager(new ProcessManager())
    try {
      const session = await terminals.create({})
      const attachment = terminals.attach(session.id).attachmentId
      let output = ""
      terminals.on("output", (id: string, _sequence: number, data: Buffer) => {
        if (id === session.id) output += data.toString("utf8")
      })
      const executable = process.execPath.replaceAll("'", "''")
      await delay(500)
      terminals.input(
        session.id,
        attachment,
        Buffer.from(
          `& '${executable}' -e "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>console.log('PORT_'+'READY:'+s.address().port));setTimeout(()=>s.close(),15000)"\r`
        )
      )
      let port: number | undefined
      for (let index = 0; index < 100 && !port; index++) {
        port = Number(/PORT_READY:(\d+)/.exec(output)?.[1]) || undefined
        if (!port) await delay(50)
      }
      assert.ok(port)
      const tcp = (await ports.inspect(port)).listeners.find(
        (listener) => listener.protocol === "TCP"
      )
      assert.equal(tcp?.ownership.kind, "EXTERNAL")
      assert.equal(
        (await terminals.terminate(session.id)).exit?.cleanupVerified,
        true
      )
      assert.equal((await ports.inspect(port)).listeners.length, 0)
    } finally {
      await terminals.shutdown()
    }
  }
)

test(
  "Ctrl+C interrupts foreground PowerShell work on the native PTY",
  { skip: process.platform !== "win32", timeout: 15_000 },
  async (t) => {
    const manager = new TerminalManager()
    const dimensions = { columns: 120, rows: 30 }
    const screen = nativeTerminalScreen(dimensions.columns, dimensions.rows)
    const probeId = randomBytes(6).toString("hex")
    const started = `WAIT_STARTED:${probeId}`
    const completed = `WAIT_COMPLETED:${probeId}`
    const recoveryPrompt = `PS interrupt_${probeId}>`
    const recoveryResult = `INTERRUPT_OK:${probeId}`
    try {
      const session = await manager.create({ dimensions })
      const { attachmentId: attachment, snapshot } = manager.attach(session.id)
      assert.equal(snapshot.gap, false, "Startup terminal output was lost")
      for (let sequence = 1; sequence <= snapshot.latestSequence; sequence++) {
        const output = manager.readOutput(session.id, sequence)
        assert.ok(output, `Startup terminal output ${sequence} is missing`)
        screen.observe(output.data)
      }
      manager.on("output", (id: string, _sequence: number, data: Buffer) => {
        if (id === session.id) screen.observe(data)
      })
      async function awaitScreen(
        ready: () => boolean,
        phase: string,
        deadline = performance.now() + 3_000
      ) {
        while (performance.now() < deadline) {
          if (ready() && performance.now() < deadline) return
          await delay(25, undefined, { signal: t.signal })
        }
        assert.fail(`${phase}: ${JSON.stringify(screen.diagnostics())}`)
      }
      await awaitScreen(
        () => screen.hasPrompt(),
        "Initial PowerShell prompt missing"
      )
      const sleepSeconds = 12
      // Anchor the deadline before sending the command so even an event-loop
      // stall cannot make the naturally completed command look interrupted.
      const foregroundDeadline = performance.now() + sleepSeconds * 1_000
      manager.input(
        session.id,
        attachment,
        Buffer.from(
          `function global:prompt { 'PS '+('interrupt_'+'${probeId}')+'> ' }; Write-Output ('WAIT_'+'STARTED:'+'${probeId}'); Start-Sleep -Seconds ${sleepSeconds}; Write-Output ('WAIT_'+'COMPLETED:'+'${probeId}')\r`
        )
      )
      await awaitScreen(
        () => screen.hasText(started),
        "Foreground work did not start"
      )
      const recoveryDeadline = Math.min(
        foregroundDeadline,
        performance.now() + 3_500
      )
      assert(
        !screen.hasText(recoveryPrompt),
        "Recovery prompt was already present before Ctrl+C"
      )
      manager.input(session.id, attachment, Buffer.from([3]))
      await awaitScreen(
        () => screen.hasPrompt(recoveryPrompt),
        "Fresh prompt missing after Ctrl+C",
        recoveryDeadline
      )
      assert(
        !screen.hasText(completed),
        "The foreground command completed instead of being interrupted"
      )
      assert(
        !screen.hasText(recoveryResult),
        "Recovery output was already present before input"
      )
      manager.input(
        session.id,
        attachment,
        Buffer.from(`Write-Output ('INTERRUPT_'+'OK:'+'${probeId}')\r`)
      )
      await awaitScreen(
        () => screen.hasText(recoveryResult),
        "Recovery command did not execute",
        recoveryDeadline
      )
      assert(
        !screen.hasText(completed),
        "The foreground command completed after Ctrl+C"
      )
    } finally {
      try {
        await manager.shutdown()
      } finally {
        screen.dispose()
      }
    }
  }
)

test(
  "loss of the daemon-side control pipe reclaims the native shell",
  { skip: process.platform !== "win32", timeout: 12_000 },
  async () => {
    const source = `
    import { join } from 'node:path'
    import { homedir } from 'node:os'
    import { NativeTerminal } from ${JSON.stringify(new URL("../../daemon/src/terminals/native.ts", import.meta.url).href)}
    const native = new NativeTerminal({
      executable: join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      arguments: ['-NoLogo', '-NoProfile'], cwd: homedir(), columns: 80, rows: 24,
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
    })
    native.once('ready', (pid) => console.log(pid))
  `
    const owner = spawn(
      process.execPath,
      ["--experimental-transform-types", "--input-type=module", "-e", source],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
    )
    const exited = once(owner, "close")
    try {
      const [identity] = await Promise.race([
        once(owner.stdout, "data"),
        exited.then(() => {
          throw new Error("Fixture owner closed before reporting its shell.")
        }),
      ])
      const pid = Number(identity.toString().trim())
      assert.ok(Number.isInteger(pid) && pid > 0)
      assert.doesNotThrow(() => process.kill(pid, 0))
      owner.kill()
      await exited
      let reclaimed = false
      for (let index = 0; index < 80; index++) {
        try {
          process.kill(pid, 0)
        } catch {
          reclaimed = true
          break
        }
        await delay(50)
      }
      assert.ok(reclaimed)
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill()
      await exited
    }
  }
)

test(
  "concurrent launch reservations cap pending work and recover on cleanup",
  { skip: process.platform !== "win32", timeout: 20_000 },
  async () => {
    const manager = new TerminalManager()
    const launches = Array.from({ length: 4 }, () => manager.create({}))
    const settled = Promise.allSettled(launches)
    try {
      await assert.rejects(manager.create({}), {
        code: "TERMINAL_CREATION_BUSY",
      })
      const outcomes = await settled
      assert.ok(outcomes.every((value) => value.status === "fulfilled"))
      assert.equal(
        new Set(manager.list().map((value) => value.instanceId)).size,
        4
      )
      const active = manager.list()[0]
      const ended = await Promise.all([
        manager.terminate(active.id),
        manager.terminate(active.id),
      ])
      assert.ok(ended.every((value) => value.exit?.cleanupVerified))
      assert.equal((await manager.create({})).status, "DETACHED")
    } finally {
      await settled
      await manager.shutdown()
    }
  }
)

test(
  "real Windows ConPTY accepts input, resizes, detaches, and verifies Job Object cleanup",
  { skip: process.platform !== "win32", timeout: 20_000 },
  async () => {
    const manager = new TerminalManager()
    try {
      const session = await manager.create({
        name: "PowerShell fixture",
        dimensions: { columns: 90, rows: 24 },
      })
      const attached = manager.attach(session.id)
      let output = ""
      let accepted = 0
      let controlError = 0
      let diagnostic = ""
      manager.on("inputAccepted", (id: string, bytes: number) => {
        if (id === session.id) accepted += bytes
      })
      manager.on("controlError", (id: string, code: number) => {
        if (id === session.id) controlError = code
      })
      manager.on("protocolError", (id: string, reason: string) => {
        if (id === session.id) diagnostic = reason
      })
      manager.on("ownershipLost", (id: string, reason: string) => {
        if (id === session.id) diagnostic = reason
      })
      const marker = new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(
          () =>
            reject(
              new Error(
                `PowerShell did not emit the marker: ${JSON.stringify({ output, accepted, controlError, diagnostic, state: manager.get(session.id) })}`
              )
            ),
          8_000
        )
        manager.on("output", (id: string, _sequence: number, data: Buffer) => {
          if (id !== session.id) return
          output += data.toString("utf8")
          if (output.includes("DEVSTATION_TERMINAL_OK")) {
            clearTimeout(deadline)
            resolve()
          }
        })
      })
      await delay(500)
      manager.input(
        session.id,
        attached.attachmentId,
        Buffer.from("Write-Output ('DEVSTATION_'+'TERMINAL_OK')\r", "utf8")
      )
      await marker
      manager.resize(session.id, attached.attachmentId, 110, 32)
      for (
        let count = 0;
        count < 20 && manager.get(session.id).dimensions.columns !== 110;
        count++
      )
        await delay(50)
      assert.deepEqual(manager.get(session.id).dimensions, {
        columns: 110,
        rows: 32,
      })
      manager.detach(session.id, attached.attachmentId)
      assert.equal(manager.get(session.id).status, "DETACHED")
      const ended = await manager.terminate(session.id)
      assert.equal(ended.status, "EXITED")
      assert.equal(ended.exit?.cleanupVerified, true)
    } finally {
      await manager.shutdown()
    }
  }
)

test(
  "root shell exit cannot leave a terminal-owned descendant running",
  { skip: process.platform !== "win32", timeout: 20_000 },
  async () => {
    const manager = new TerminalManager()
    try {
      const session = await manager.create({ name: "Descendant fixture" })
      const attached = manager.attach(session.id)
      let output = "",
        childPid: number | undefined
      manager.on("output", (id: string, _sequence: number, data: Buffer) => {
        if (id !== session.id) return
        output += data.toString("utf8")
        const match = /DEVSTATION_CHILD:(\d+)/.exec(output)
        if (match) childPid = Number(match[1])
      })
      await delay(500)
      manager.input(
        session.id,
        attached.attachmentId,
        Buffer.from(
          "$p=Start-Process powershell.exe -ArgumentList '-NoLogo','-Command','Start-Sleep -Seconds 30' -PassThru; Write-Output \"DEVSTATION_CHILD:$($p.Id)\"; exit\r"
        )
      )
      for (
        let count = 0;
        count < 80 && (!childPid || !manager.get(session.id).exit);
        count++
      )
        await delay(100)
      assert.ok(childPid, "child identity was reported")
      assert.equal(manager.get(session.id).exit?.cleanupVerified, true)
      assert.throws(() => process.kill(childPid!, 0))
    } finally {
      await manager.shutdown()
    }
  }
)

test(
  "forced terminal helper death releases the owned root",
  { skip: process.platform !== "win32", timeout: 10_000 },
  async () => {
    const native = new NativeTerminal({
      executable: join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe"
      ),
      arguments: ["-NoLogo", "-NoProfile"],
      cwd: homedir(),
      columns: 80,
      rows: 24,
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
      },
    })
    const closed = once(native, "exit")
    try {
      const [pid] = await once(native, "ready")
      assert.doesNotThrow(() => process.kill(pid, 0))
      native.force()
      assert.equal((await closed)[1], false)
      let reclaimed = false
      for (let index = 0; index < 50; index++) {
        try {
          process.kill(pid, 0)
        } catch {
          reclaimed = true
          break
        }
        await delay(50)
      }
      assert.ok(reclaimed)
    } finally {
      native.force()
      await closed
    }
  }
)
