import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { unlink, writeFile } from "node:fs/promises"
import { request } from "node:http"

export function pressureProgram() {
  return [
    "const fs = require('node:fs'); let n = 0; const line = 'x'.repeat(12000) + String.fromCharCode(10);",
    "const timer = setInterval(() => {",
    "if (!fs.existsSync(process.argv[1]) || process.stdout.writableNeedDrain) return;",
    "for (let i = 0; i < 3; i++) {",
    "if (n++ >= 1000) { clearInterval(timer); console.log('fixture-output-finished');",
    "setInterval(() => console.log('fixture-active-progress'), 1000); break; }",
    "if (!process.stdout.write(line)) break;",
    "}}, 5); setInterval(() => {}, 1000);",
  ].join(" ")
}

export async function verifyTcp({ app, upstream, token, base, trigger, api, waitFor }) {
  const clients = new Set()
  let markers = 0
  let progress = 0
  let heartbeats = 0
  function connect(target, path, options = {}) {
    return new Promise((resolve, reject) => {
      const deadline = AbortSignal.timeout(options.healthy ? 100_000 : 55_000)
      const client = request(new URL(path, target), {
        agent: false, method: options.method, headers: options.headers, signal: deadline,
      }, response => {
        const port = client.socket.localPort
        if (options.pause) response.pause()
        else {
          let tail = ""
          response.on("data", chunk => {
            const combined = tail + chunk.toString("utf8")
            if (options.healthy) {
              markers += (combined.match(/fixture-output-finished/g) ?? []).length
                - (tail.match(/fixture-output-finished/g) ?? []).length
              progress += (combined.match(/fixture-active-progress/g) ?? []).length
                - (tail.match(/fixture-active-progress/g) ?? []).length
              heartbeats += (combined.match(/event: heartbeat\n/g) ?? []).length
                - (tail.match(/event: heartbeat\n/g) ?? []).length
            }
            tail = combined.slice(-32)
          })
        }
        response.on("error", () => undefined)
        resolve({ client, port, deadline, status: response.statusCode, headers: response.headers })
      })
      clients.add(client)
      client.once("close", () => clients.delete(client))
      client.on("error", reject)
      client.end()
    })
  }
  function downstreamState(port) {
    const result = spawnSync("netstat.exe", ["-ano", "-p", "tcp"], {
      encoding: "utf8", windowsHide: true, timeout: 3_000,
    })
    assert.equal(result.status, 0)
    const row = result.stdout.split(/\r?\n/).map(line => line.trim().split(/\s+/))
      .find(fields => fields[1] === `127.0.0.1:${app.port}` && fields[2] === `127.0.0.1:${port}`)
    return row?.[3] ?? "CLOSED"
  }
  async function daemonSlots() {
    const probes = []
    try {
      for (let i = 0; i < 7; i++) {
        probes.push(await connect(upstream, base.slice(4) + "/logs/stream", {
          headers: { Authorization: `Bearer ${token}` },
        }))
      }
      return probes.map(probe => probe.status)
    } finally { for (const { client } of probes) client.destroy() }
  }
  try {
    assert.equal((await connect(app, base + "/logs/stream", { headers: { Host: "localhost:1" } })).status, 400)
    assert.equal((await connect(app, base + "/logs/stream", { headers: { Origin: "http://localhost:1" } })).status, 403)
    assert.equal((await connect(app, base + "/logs/stream?cursor=invalid")).status, 400)
    assert.equal((await connect(app, base.replace(/\/services\/[^/]+$/, "/services/invalid") + "/logs/stream")).status, 400)
    assert.equal((await connect(app, base + "/logs/stream", { method: "POST" })).status, 405)
    const obsolete = await connect(app, base + "/logs/%73tream")
    assert.ok([400, 404, 503].includes(obsolete.status))
    const healthy = await connect(app, base + "/logs/stream", { healthy: true })
    assert.equal(healthy.status, 200)
    assert.equal(healthy.headers.authorization, undefined)
    const idleStarted = performance.now()
    await waitFor(() => heartbeats >= 1, "idle SSE heartbeat after the HTTP reception deadline", 20_000)
    assert.ok(performance.now() - idleStarted > 10_000)
    assert.equal(downstreamState(healthy.port), "ESTABLISHED")
    console.log(`Idle SSE viewer heartbeat at ${Math.round(performance.now() - idleStarted)} ms.`)
    for (let cycle = 1; cycle <= 2; cycle++) {
      assert.equal((await api(base + "/start", { method: "POST" })).response.status, 200)
      const paused = await Promise.all([
        connect(app, base + "/logs/stream", { pause: true }),
        connect(app, base + "/logs/stream", { pause: true }),
      ])
      assert.ok(paused.every(receiver => receiver.status === 200))
      assert.deepEqual(await daemonSlots(), [200, 200, 200, 200, 200, 429, 429])
      const pressureStarted = Date.now()
      await writeFile(trigger, "")
      await waitFor(() => markers === cycle, "healthy viewer final fixture marker", 15_000)
      assert.equal((await api(base + "/runtime")).body.data.status, "RUNNING")
      if (cycle === 1) assert.equal((await api(base + "/stop", { method: "POST" })).response.status, 200)
      await waitFor(async () => (await daemonSlots()).every(status => status === 200), "daemon releasing stalled subscribers", 38_000)
      try {
        await waitFor(() => paused.every(receiver => downstreamState(receiver.port) !== "ESTABLISHED"),
          "server closing both paused TCP receivers", 34_000)
      } catch {
        assert.fail(`Paused receivers after the progress deadline: ${paused.map(receiver => downstreamState(receiver.port)).join(", ")}.`)
      }
      const closureMs = Date.now() - pressureStarted
      assert.ok(paused.every(receiver => !receiver.deadline.aborted), "the client timeouts must not initiate socket closure")
      if (cycle === 1) await waitFor(() => heartbeats >= 2, "healthy viewer receiving two heartbeats", 8_000)
      else {
        const acceptedProgress = progress
        await waitFor(() => progress > acceptedProgress, "healthy viewer receiving output after stalled socket closure", 5_000)
        assert.equal((await api(base + "/stop", { method: "POST" })).response.status, 200)
      }
      assert.equal(downstreamState(healthy.port), "ESTABLISHED")
      const replacement = await connect(app, base + "/logs/stream")
      assert.equal(replacement.status, 200)
      replacement.client.destroy()
      await unlink(trigger)
      console.log(`Cycle ${cycle}: server closed both stalled sockets in ${closureMs} ms. Daemon slots recovered, managed Stop succeeded, and the healthy viewer and replacement received responses.`)
    }
  } finally { for (const client of clients) client.destroy() }
}
