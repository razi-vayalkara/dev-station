import assert from "node:assert/strict"
import { once } from "node:events"
import { Agent, request } from "node:http"
import { connect } from "node:net"

async function measureClosure(app, prefix, drip, threshold) {
  const socket = connect(Number(app.port), app.hostname)
  const deadline = AbortSignal.timeout(threshold + 4_000)
  let response = ""
  let interval
  socket.setEncoding("utf8")
  socket.on("data", (chunk) => { response = (response + chunk).slice(0, 256) })
  try {
    await once(socket, "connect", { signal: deadline })
    const started = performance.now()
    const closed = once(socket, "close", { signal: deadline })
    if (prefix) socket.write(prefix)
    if (drip) interval = setInterval(() => socket.write("."), 700)
    await closed
    const elapsed = Math.round(performance.now() - started)
    assert.match(response, /^HTTP\/1\.1 408\b/, "Node must issue the reception timeout")
    assert.ok(elapsed >= threshold - 100 && elapsed <= threshold + 2_500,
      `Connection closed after ${elapsed} ms, expected near ${threshold} ms`)
    return elapsed
  } finally {
    clearInterval(interval)
    socket.destroy()
  }
}

export async function measureHeaderDeadlines(app, path) {
  const incomplete = `GET ${path} HTTP/1.1\r\nHost: ${app.host}\r\n`
  const [idle, incompleteHeaders, drippingHeaders] = await Promise.all([
    measureClosure(app, "", false, 5_000),
    measureClosure(app, incomplete, false, 5_000),
    measureClosure(app, `${incomplete}X-Fixture: `, true, 5_000),
  ])
  return { idle, incompleteHeaders, drippingHeaders }
}

export function measureBodyDeadline(app, path, body) {
  const headers = [
    `POST ${path} HTTP/1.1`,
    `Host: ${app.host}`,
    `Origin: ${app.origin}`,
    "X-DevStation-CSRF: 1",
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: keep-alive",
  ]
  return measureClosure(app, `${headers.join("\r\n")}\r\n\r\n${body.slice(0, 1)}`, false, 10_000)
}

export async function verifyKeepAlive(app, path) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  const get = () => new Promise((resolve, reject) => {
    const client = request(new URL(path, app), {
      agent,
      signal: AbortSignal.timeout(5_000),
    }, (response) => {
      response.resume()
      response.once("error", reject)
      response.once("end", () => {
        try {
          assert.equal(response.statusCode, 200)
          resolve(client.reusedSocket)
        } catch (error) { reject(error) }
      })
    })
    client.once("error", reject)
    client.end()
  })
  try {
    assert.equal(await get(), false)
    assert.equal(await get(), true)
  } finally { agent.destroy() }
}
