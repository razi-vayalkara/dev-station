import assert from "node:assert/strict"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"
import { TerminalManager } from "../../daemon/src/terminals/manager.ts"
import { NativeTerminal } from "../../daemon/src/terminals/native.ts"
import { ProcessManager } from "../../daemon/src/process/manager.ts"
import { PortManager } from "../../daemon/src/ports/manager.ts"

test(
  "slow native input consumer keeps pending input bounded and termination responsive",
  { skip: process.platform !== "win32", timeout: 20_000 },
  async () => {
    const manager = new TerminalManager()
    try {
      const slow = await manager.create({ name: "Slow input fixture" })
      const healthy = await manager.create({ name: "Healthy input fixture" })
      const slowAttachment = manager.attach(slow.id).attachmentId
      const healthyAttachment = manager.attach(healthy.id).attachmentId
      let slowOutput = "", healthyOutput = ""
      manager.on("output", (id: string, _sequence: number, data: Buffer) => {
        if (id === slow.id) slowOutput = (slowOutput + data.toString()).slice(-4096)
        if (id === healthy.id) healthyOutput = (healthyOutput + data.toString()).slice(-4096)
      })
      const executable = process.execPath.replaceAll("'", "''")
      manager.input(slow.id, slowAttachment, Buffer.from(`& '${executable}' -e "console.log('SLOW_INPUT_READY');setInterval(()=>{},1000)"\r`))
      for (let index = 0; index < 100 && !slowOutput.includes("SLOW_INPUT_READY"); index++) await delay(50)
      assert.match(slowOutput, /SLOW_INPUT_READY/)
      let nativeAccepted = 0, submitted = 0, peakPending = 0, rejected = 0
      manager.on("inputAccepted", (id: string, bytes: number) => {
        if (id === slow.id) nativeAccepted += bytes
      })
      const until = Date.now() + 2_000
      let attempts = 0
      while (Date.now() < until && attempts++ < 250) {
        try { manager.input(slow.id, slowAttachment, Buffer.alloc(8_192, 0x78)); submitted += 8_192 }
        catch (error) { assert.equal((error as { code?: string }).code, "INPUT_REJECTED"); rejected++ }
        peakPending = Math.max(peakPending, submitted - nativeAccepted)
        assert.ok(submitted - nativeAccepted <= 128 * 1_024)
        await delay(10)
      }
      assert.ok(attempts >= 100, "sustained interval ended before meaningful input pressure")
      assert.ok(peakPending > 0)
      assert.ok(rejected > 0, "slow consumer never exercised native backpressure")
      const frame = Buffer.alloc(65_536, 0x78)
      let admitted = 0
      for (let index = 0; index < 8; index++) {
        try { manager.input(slow.id, slowAttachment, frame); admitted++ }
        catch (error) { assert.equal((error as { code?: string }).code, "INPUT_REJECTED"); break }
      }
      assert.ok(admitted <= 2, `admitted ${admitted} frames beyond the 128 KiB pending limit`)
      manager.input(healthy.id, healthyAttachment, Buffer.from("Write-Output ('HEALTHY_'+'INPUT_OK')\r"))
      for (let index = 0; index < 100 && !healthyOutput.includes("HEALTHY_INPUT_OK"); index++) await delay(50)
      assert.match(healthyOutput, /HEALTHY_INPUT_OK/)
      const started = Date.now()
      const ended = await manager.terminate(slow.id)
      assert.ok(Date.now() - started < 5_000, "blocked native input delayed termination")
      assert.equal(ended.exit?.cleanupVerified, true)
      assert.equal((await manager.terminate(healthy.id)).exit?.cleanupVerified, true)
    } finally {
      await manager.shutdown()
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
  async () => {
    const manager = new TerminalManager()
    try {
      const session = await manager.create({})
      const attachment = manager.attach(session.id).attachmentId
      let output = ""
      manager.on("output", (id: string, _sequence: number, data: Buffer) => {
        if (id === session.id) output += data.toString("utf8")
      })
      async function awaitOutput(marker: string) {
        for (let index = 0; index < 60 && !output.includes(marker); index++)
          await delay(50)
        assert.ok(
          output.includes(marker),
          `Expected ${marker}. Fixture output ${JSON.stringify(output.slice(-1000))}`
        )
      }
      await delay(500)
      manager.input(
        session.id,
        attachment,
        Buffer.from(
          "Write-Output ('WAIT_'+'STARTED'); Start-Sleep -Seconds 12\r"
        )
      )
      await awaitOutput("WAIT_STARTED")
      await delay(250)
      manager.input(session.id, attachment, Buffer.from([3]))
      await delay(500)
      manager.input(
        session.id,
        attachment,
        Buffer.from("Write-Output ('INTERRUPT_'+'OK')\r")
      )
      await awaitOutput("INTERRUPT_OK")
    } finally {
      await manager.shutdown()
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
