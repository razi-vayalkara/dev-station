import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm, realpath } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import assert from "node:assert/strict"

const exec = promisify(execFile)
const chrome = "C:/Program Files/Google/Chrome/Application/chrome.exe"
const powershell = join(
  process.env.SystemRoot,
  "System32/WindowsPowerShell/v1.0/powershell.exe"
)
const inspect = fileURLToPath(new URL("./inspect-peer.ps1", import.meta.url))
const tempParent = await realpath(tmpdir())
const root = await mkdtemp(join(tempParent, "devstation-chrome-peer-"))
const observations = []
const server = createServer(async (req, res) => {
  if (req.url === "/") {
    res.setHeader("Content-Type", "text/html; charset=utf-8")
    // A pending image keeps dump-dom from exiting while the POST is inspected.
    res.end(
      '<img src="/wait"><script>fetch("/identity",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"})</script>'
    )
  } else if (req.url === "/wait") {
    setTimeout(() => res.end(), 4500)
  } else if (req.url === "/identity" && req.method === "POST") {
    try {
      const result = await exec(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-File",
          inspect,
          String(req.socket.localPort),
          String(req.socket.remotePort),
        ],
        { timeout: 8000, windowsHide: true }
      )
      const peer = JSON.parse(result.stdout)
      observations.push({
        ...peer,
        exactHost: req.headers.host === new URL(origin).host,
        exactOrigin: req.headers.origin === origin,
        fetchSite: req.headers["sec-fetch-site"],
      })
      res.end("ok")
    } catch (error) {
      observations.push({ error: error.stderr || error.message })
      res.writeHead(500).end()
    }
  } else res.writeHead(404).end()
})
server.listen(0, "127.0.0.1")
await once(server, "listening")
const origin = "http://127.0.0.1:" + server.address().port
try {
  for (const profile of ["dedicated profile", "independent profile"]) {
    const child = spawn(
      chrome,
      [
        "--headless",
        "--dump-dom",
        "--timeout=12000",
        "--disable-default-apps",
        "--no-first-run",
        "--no-default-browser-check",
        "--user-data-dir=" + join(root, profile),
        origin,
      ],
      { windowsHide: true, stdio: ["ignore", "ignore", "inherit"] }
    )
    const timeout = setTimeout(() => {
      child.kill()
    }, 30000)
    const [code] = await once(child, "exit").finally(() =>
      clearTimeout(timeout)
    )
    const observation = observations.at(-1)
    console.log(
      JSON.stringify({
        profile,
        browserPid: child.pid,
        browserExit: code,
        ...observation,
      })
    )
    assert.equal(code, 0)
    assert.equal(observation?.error, undefined)
    assert.equal(await realpath(observation.image), await realpath(chrome))
    assert.notEqual(observation.pid, child.pid)
    assert.equal(observation.sameUser, true)
    assert.equal(observation.sameLogon, true)
    assert.equal(observation.sameSession, true)
    assert.equal(observation.networkService, true)
    assert.equal(observation.exactHost, true)
    assert.equal(observation.exactOrigin, true)
    assert.equal(observation.fetchSite, "same-origin")
  }
  assert.equal(observations.length, 2)
  assert.notEqual(observations[0].pid, observations[1].pid)
} finally {
  server.closeAllConnections()
  server.close()
  assert.equal(dirname(await realpath(root)), tempParent)
  await rm(root, { recursive: true, maxRetries: 5, retryDelay: 200 })
}
