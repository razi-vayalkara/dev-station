import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:net"
import { createSocket } from "node:dgram"
import test from "node:test"

import type {
  ManagedProcessOwnership,
  ProcessManager,
} from "../../daemon/src/process/manager.ts"
import { NodeProcessAdapter } from "../../daemon/src/process/adapter.ts"
import {
  PortManagementError,
  PortManager,
} from "../../daemon/src/ports/manager.ts"
import {
  PortNativeError,
  WindowsPortAdapter,
  type NativeInventory,
  type NativeListener,
  type PortOperatingSystemAdapter,
} from "../../daemon/src/ports/native.ts"

function listener(overrides: Partial<NativeListener> = {}): NativeListener {
  return {
    protocol: "TCP",
    addressFamily: "IPV4",
    localAddress: "127.0.0.1",
    scopeId: null,
    localPort: 43210,
    process: {
      pid: 9001,
      name: "fixture.exe",
      executablePath: "C:\\fixtures\\fixture.exe",
      creationTime: "123456789",
      sessionId: 1,
    },
    metadataStatus: "VERIFIED",
    ...overrides,
  }
}

class FakeAdapter implements PortOperatingSystemAdapter {
  value: NativeInventory
  terminated: NativeListener[] = []
  constructor(listeners: NativeListener[]) {
    this.value = { listeners, truncated: false }
  }
  async inventory() {
    return {
      listeners: this.value.listeners.map((item) => ({
        ...item,
        process: { ...item.process },
      })),
      truncated: this.value.truncated,
    }
  }
  async terminate(target: NativeListener) {
    this.terminated.push(target)
    this.value.listeners = this.value.listeners.filter(
      (item) => item.process.pid !== target.process.pid
    )
  }
}

test("distinguishes an empty inventory from a sanitized enumeration failure", async () => {
  const adapter = new FakeAdapter([])
  const ports = new PortManager(fakeProcesses().value, { adapter })
  assert.deepEqual((await ports.inventory()).listeners, [])
  adapter.inventory = async () => {
    throw new PortNativeError(
      "PORT_INSPECTION_FAILED",
      "raw operating-system details"
    )
  }
  await assert.rejects(ports.inventory(), {
    code: "PORT_INSPECTION_FAILED",
    message: "Local listener inspection failed.",
  })
})

test("protects every endpoint of a reserved-port owner", async () => {
  const adapter = new FakeAdapter([listener(), listener({ localPort: 7700 })])
  const ports = new PortManager(fakeProcesses().value, {
    adapter,
    daemonPid: 99999,
    protectedPorts: new Set([7700]),
  })
  const [row] = (await ports.inspect(43210)).listeners
  assert.equal(row.ownership.kind, "PROTECTED")
  assert.equal(row.termination.confirmationId, null)
})

test("blocks concurrent confirmations for the same verified process", async () => {
  const adapter = new FakeAdapter([listener()])
  const ports = new PortManager(fakeProcesses().value, {
    adapter,
    daemonPid: 99999,
  })
  const first = (await ports.inspect(43210)).listeners[0].termination
    .confirmationId!
  const second = (await ports.inspect(43210)).listeners[0].termination
    .confirmationId!
  const original = adapter.terminate.bind(adapter)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  adapter.terminate = async (target) => {
    entered.resolve()
    await release.promise
    await original(target)
  }
  const pending = ports.terminate(first)
  await entered.promise
  try {
    await assert.rejects(ports.terminate(second), { code: "TERMINATION_BUSY" })
  } finally {
    release.resolve()
    await pending
  }
  assert.equal(adapter.terminated.length, 1)
})

test("fails closed on a partial inventory and reports verified exit independently of replacement", async () => {
  const adapter = new FakeAdapter([listener()])
  const ports = new PortManager(fakeProcesses().value, {
    adapter,
    daemonPid: 99999,
  })
  adapter.value.truncated = true
  const partial = await ports.inspect(43210)
  assert.equal(partial.truncated, true)
  assert.equal(partial.listeners[0].termination.confirmationId, null)
  adapter.value.truncated = false
  adapter.terminate = async () => {
    adapter.value.listeners = [
      listener({
        process: { ...listener().process, pid: 9002, creationTime: "9002" },
      }),
    ]
  }
  const [row] = (await ports.inspect(43210)).listeners
  const result = await ports.terminate(row.termination.confirmationId!)
  assert.equal(result.processTerminated, true)
  assert.equal(result.listenerReleased, false)
  assert.equal(result.replacementDetected, true)
})

function fakeProcesses(owner: ManagedProcessOwnership | null = null) {
  const stopped: Array<{ owner: ManagedProcessOwnership; pid: number }> = []
  return {
    value: {
      resolveManagedOwnership: async (pid: number) => ({
        owner: owner && pid === 9001 ? owner : null,
        unresolved: false,
      }),
      stopConfirmedExecution: async (
        confirmed: ManagedProcessOwnership,
        pid: number
      ) => {
        stopped.push({ owner: confirmed, pid })
      },
    } as unknown as ProcessManager,
    stopped,
  }
}

test("builds a deterministic TCP/UDP IPv4/IPv6 inventory with distinct counts", async () => {
  const adapter = new FakeAdapter([
    listener({
      protocol: "UDP",
      addressFamily: "IPV6",
      localAddress: "::",
      scopeId: 0,
      localPort: 5353,
    }),
    listener({ localPort: 3000 }),
    listener({ protocol: "UDP", localAddress: "0.0.0.0", localPort: 3000 }),
  ])
  const ports = new PortManager(fakeProcesses().value, {
    adapter,
    daemonPid: 99999,
  })
  const result = await ports.inventory()
  assert.deepEqual(
    result.listeners.map((item) => [
      item.localPort,
      item.protocol,
      item.addressFamily,
    ]),
    [
      [3000, "TCP", "IPV4"],
      [3000, "UDP", "IPV4"],
      [5353, "UDP", "IPV6"],
    ]
  )
  assert.deepEqual(result.summary, {
    listeners: 3,
    uniquePorts: 2,
    uniqueProcesses: 1,
    tcp: 1,
    udp: 2,
  })
})

test("classifies managed, protected, external, and inaccessible listeners conservatively", async () => {
  const managed: ManagedProcessOwnership = {
    projectId: "11111111-1111-4111-8111-111111111111",
    projectName: "Project",
    serviceId: "22222222-2222-4222-8222-222222222222",
    serviceName: "API",
    executionId: "33333333-3333-4333-8333-333333333333",
  }
  const adapter = new FakeAdapter([
    listener(),
    listener({
      localPort: 7701,
      process: { ...listener().process, pid: 9002, creationTime: "2" },
    }),
    listener({
      localPort: 3001,
      process: {
        pid: 9003,
        name: null,
        executablePath: null,
        creationTime: null,
        sessionId: null,
      },
      metadataStatus: "INACCESSIBLE",
    }),
    listener({
      localPort: 3002,
      process: { ...listener().process, pid: 9004, creationTime: "4" },
    }),
  ])
  const ports = new PortManager(fakeProcesses(managed).value, {
    adapter,
    daemonPid: 99999,
    protectedPorts: new Set([7701]),
  })
  const result = await ports.inventory()
  assert.deepEqual(
    Object.fromEntries(
      result.listeners.map((item) => [item.process.pid, item.ownership.kind])
    ),
    { 9001: "MANAGED", 9002: "PROTECTED", 9003: "UNKNOWN", 9004: "EXTERNAL" }
  )
  assert.equal(
    result.listeners.find((item) => item.ownership.kind === "UNKNOWN")
      ?.termination.eligible,
    false
  )
})

test("uses short-lived single-use confirmations and rejects stale ownership", async () => {
  let time = new Date("2026-11-29T00:00:00.000Z")
  const adapter = new FakeAdapter([listener()])
  const ports = new PortManager(fakeProcesses().value, {
    adapter,
    daemonPid: 99999,
    now: () => time,
    confirmationTtlMs: 100,
  })
  const first = await ports.inspect(43210)
  const confirmation = first.listeners[0].termination.confirmationId!
  adapter.value.listeners[0] = listener({
    process: { ...listener().process, creationTime: "987654321" },
  })
  await assert.rejects(
    () => ports.terminate(confirmation),
    (error: unknown) =>
      error instanceof PortManagementError && error.code === "PROCESS_CHANGED"
  )
  await assert.rejects(
    () => ports.terminate(confirmation),
    (error: unknown) =>
      error instanceof PortManagementError && error.code === "CONFIRMATION_USED"
  )
  const second = (await ports.inspect(43210)).listeners[0].termination
    .confirmationId!
  time = new Date(time.getTime() + 101)
  await assert.rejects(
    () => ports.terminate(second),
    (error: unknown) =>
      error instanceof PortManagementError &&
      error.code === "CONFIRMATION_EXPIRED"
  )
})

test("terminates only the explicitly confirmed external owner and verifies release", async () => {
  const other = listener({
    protocol: "UDP",
    process: { ...listener().process, pid: 9002, creationTime: "2" },
  })
  const adapter = new FakeAdapter([listener(), other])
  const ports = new PortManager(fakeProcesses().value, {
    adapter,
    daemonPid: 99999,
  })
  const inspected = await ports.inspect(43210)
  const selected = inspected.listeners.find(
    (item) => item.process.pid === 9001
  )!
  const result = await ports.terminate(selected.termination.confirmationId!)
  assert.equal(result.processTerminated, true)
  assert.equal(result.listenerReleased, true)
  assert.deepEqual(
    adapter.terminated.map((item) => item.process.pid),
    [9001]
  )
  assert.deepEqual(
    adapter.value.listeners.map((item) => item.process.pid),
    [9002]
  )
})

test("managed termination delegates to the generation-bound ProcessManager operation", async () => {
  const owner: ManagedProcessOwnership = {
    projectId: "11111111-1111-4111-8111-111111111111",
    projectName: "Project",
    serviceId: "22222222-2222-4222-8222-222222222222",
    serviceName: "API",
    executionId: "33333333-3333-4333-8333-333333333333",
  }
  const process = fakeProcesses(owner)
  const adapter = new FakeAdapter([listener()])
  process.value.stopConfirmedExecution = async (confirmed, pid) => {
    process.stopped.push({ owner: confirmed, pid })
    adapter.value.listeners = []
    return undefined as never
  }
  const ports = new PortManager(process.value, { adapter, daemonPid: 99999 })
  const inspected = await ports.inspect(43210)
  const result = await ports.terminate(
    inspected.listeners[0].termination.confirmationId!
  )
  assert.equal(result.ownership, "MANAGED")
  assert.equal(process.stopped[0].pid, 9001)
  assert.deepEqual(
    { ...process.stopped[0].owner, kind: undefined },
    { ...owner, kind: undefined }
  )
  assert.equal(adapter.terminated.length, 0)
})

async function waitForOutput(child: ChildProcess): Promise<string> {
  child.stdout!.setEncoding("utf8")
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("fixture startup timed out")),
      5_000
    )
    child.stdout!.once("data", (value: string) => {
      clearTimeout(timer)
      resolve(value.trim())
    })
    child.once("error", reject)
  })
}

test(
  "rejects a real replacement owner after the inspected fixture exits",
  { skip: process.platform !== "win32" },
  async () => {
    const script =
      "const s=require('node:net').createServer();s.listen({host:'127.0.0.1',port:Number(process.argv[1])},()=>console.log(s.address().port))"
    const spawnFixture = (port: number) =>
      spawn(process.execPath, ["-e", script, String(port)], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      })
    async function stopFixture(child?: ChildProcess) {
      if (child && child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close")
        child.kill()
        await closed
      }
    }
    const first = spawnFixture(0)
    let replacement: ChildProcess | undefined
    try {
      const port = Number(await waitForOutput(first))
      const manager = new PortManager(fakeProcesses().value)
      const intent = (await manager.inspect(port)).listeners.find(
        (row) => row.process.pid === first.pid
      )?.termination.confirmationId
      assert.ok(intent)
      await stopFixture(first)
      replacement = spawnFixture(port)
      assert.equal(Number(await waitForOutput(replacement)), port)
      await assert.rejects(manager.terminate(intent), {
        code: "PROCESS_CHANGED",
      })
      assert.equal(replacement.exitCode, null)
      assert.equal(
        (await manager.inspect(port)).listeners.some(
          (row) => row.process.pid === replacement?.pid
        ),
        true
      )
    } finally {
      await stopFixture(first)
      await stopFixture(replacement)
    }
  }
)

test(
  "actual Windows helper enumerates TCP, UDP, IPv4, and supported IPv6 fixtures",
  { skip: process.platform !== "win32" },
  async (context) => {
    const tcp = createServer()
    const udp = createSocket("udp4")
    const tcp6 = createServer()
    const udp6 = createSocket("udp6")
    await new Promise<void>((resolve) =>
      tcp.listen({ host: "127.0.0.1", port: 0 }, resolve)
    )
    await new Promise<void>((resolve) =>
      udp.bind({ address: "127.0.0.1", port: 0 }, resolve)
    )
    let ipv6Port: number | null = null
    try {
      await new Promise<void>((resolve, reject) =>
        tcp6.listen({ host: "::1", port: 0 }, resolve).once("error", reject)
      )
      const address = tcp6.address()
      ipv6Port = typeof address === "object" && address ? address.port : null
    } catch {
      context.diagnostic("TCP IPv6 loopback is unavailable.")
    }
    let udp6Port: number | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        udp6.once("error", reject)
        udp6.bind({ address: "::1", port: 0 }, resolve)
      })
      udp6Port = udp6.address().port
    } catch {
      context.diagnostic("UDP IPv6 loopback is unavailable.")
    }
    try {
      const tcpAddress = tcp.address()
      const udpAddress = udp.address()
      const tcpPort =
        typeof tcpAddress === "object" && tcpAddress ? tcpAddress.port : 0
      const adapter = new WindowsPortAdapter()
      const inventory = await adapter.inventory()
      assert.ok(
        inventory.listeners.some(
          (item) =>
            item.protocol === "TCP" &&
            item.addressFamily === "IPV4" &&
            item.localPort === tcpPort &&
            item.process.pid === process.pid
        )
      )
      assert.ok(
        inventory.listeners.some(
          (item) =>
            item.protocol === "UDP" &&
            item.addressFamily === "IPV4" &&
            item.localPort === udpAddress.port &&
            item.process.pid === process.pid
        )
      )
      if (ipv6Port)
        assert.ok(
          inventory.listeners.some(
            (item) =>
              item.protocol === "TCP" &&
              item.addressFamily === "IPV6" &&
              item.localPort === ipv6Port &&
              item.process.pid === process.pid
          )
        )
      if (udp6Port)
        assert.ok(
          inventory.listeners.some(
            (item) =>
              item.protocol === "UDP" &&
              item.addressFamily === "IPV6" &&
              item.localPort === udp6Port &&
              item.localAddress === "::1" &&
              item.process.pid === process.pid
          )
        )
    } finally {
      await new Promise<void>((resolve) => tcp.close(() => resolve()))
      udp.close()
      udp6.close()
      if (tcp6.listening)
        await new Promise<void>((resolve) => tcp6.close(() => resolve()))
    }
  }
)

test(
  "live Job membership proves a managed root and descendant after root exit",
  { skip: process.platform !== "win32" },
  async () => {
    const adapter = new NodeProcessAdapter()
    const script =
      "const{spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',detached:true,windowsHide:true});c.unref();console.log(c.pid)"
    const owned = adapter.spawn({
      executable: process.execPath,
      arguments: ["-e", script],
      cwd: process.cwd(),
      env: process.env,
    })
    try {
      const rootExit = once(owned, "rootExit")
      await once(owned, "spawn")
      const rootPid = owned.pid!
      const descendantPid = Number(
        (await once(owned.stdout!, "data"))[0].toString().trim()
      )
      assert.equal(await owned.containsPid?.(rootPid), true)
      await rootExit
      assert.equal(await owned.containsPid?.(descendantPid), true)
      await adapter.terminateTree(owned, false)
      await once(owned, "exit")
    } finally {
      if (owned.exitCode === null) await adapter.terminateTree(owned, true)
    }
  }
)

test(
  "actual Windows external termination holds identity and releases only its fixture endpoint",
  { skip: process.platform !== "win32" },
  async () => {
    const script =
      "const n=require('node:net');const s=n.createServer();s.listen({host:'127.0.0.1',port:0},()=>console.log(s.address().port));setInterval(()=>{},1000)"
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    })
    try {
      const port = Number(await waitForOutput(child))
      const processes = fakeProcesses().value
      const manager = new PortManager(processes, { daemonPid: process.pid })
      let inspected = await manager.inspect(port)
      for (
        let attempt = 0;
        !inspected.listeners.length && attempt < 10;
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        inspected = await manager.inspect(port)
      }
      const target = inspected.listeners.find(
        (item) => item.process.pid === child.pid
      )
      assert.ok(
        target?.termination.confirmationId,
        target?.termination.reason ?? "Fixture listener was missing"
      )
      const result = await manager.terminate(target.termination.confirmationId)
      assert.equal(result.processTerminated, true)
      assert.equal(result.listenerReleased, true)
      if (child.exitCode === null) await once(child, "close")
    } finally {
      if (child.exitCode === null) child.kill()
    }
  }
)
