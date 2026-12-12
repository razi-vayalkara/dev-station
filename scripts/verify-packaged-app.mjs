import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import Database from "better-sqlite3"
import { initializeDevelopmentSqlite } from "../dist/lib/persistence/sqlite-development.mjs"
import { nativeBinding } from "../dist/lib/persistence/sqlite-runtime.mjs"
import { verifyPackagedDependencies } from "./verify-package-paths.mjs"

assert.match(process.env.DEVSTATION_SQLITE_FILE, /[\\/]devstation-package-[^\\/]+[\\/]profile[\\/]application\.sqlite$/i)
const file = initializeDevelopmentSqlite(process.env.DEVSTATION_SQLITE_FILE, nativeBinding)
const db = new Database(file, { fileMustExist: true, timeout: 100, nativeBinding })
try {
  assert.equal(db.prepare('SELECT count(*) FROM "Project"').pluck().get(), 0)
  await verifyApplication()
} finally {
  db.close()
}

async function listener() {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  return server
}

async function freePort() {
  const server = await listener()
  const { port } = server.address()
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  )
  return port
}

async function eventually(action, description) {
  const end = Date.now() + 18_000
  while (Date.now() < end) {
    try {
      const result = await action()
      if (result) return result
    } catch {}
    await delay(100)
  }
  throw new Error(`Timed out waiting for ${description}`)
}

async function stop(child, graceful = false) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (graceful && child.connected) {
    try {
      const wait = once(child, "exit", { signal: AbortSignal.timeout(8_000) })
      child.send("shutdown")
      const [code] = await wait
      assert.equal(code, 0, "Packaged runtime must exit cleanly after shutdown")
      return
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        await stop(child)
    }
  }
  const wait = once(child, "exit", { signal: AbortSignal.timeout(8_000) })
  child.kill()
  await wait
}

async function verifyApplication() {
  const root = process.cwd()
  await verifyPackagedDependencies(root, [
    "next",
    "@hono/node-server",
    "@prisma/client/runtime/client",
    "@prisma/adapter-better-sqlite3",
    "better-sqlite3",
    "ws",
  ])
  const build = JSON.parse(
    await readFile(join(root, "build-info.json"), "utf8")
  )
  const identity = {
    version: build.version,
    sourceCommit: build.sourceCommit,
    builtAt: build.builtAt,
    dirty: build.dirty,
  }
  const [webPort, daemonPort, servicePort] = await Promise.all([
    freePort(),
    freePort(),
    freePort(),
  ])
  const web = new URL(`http://127.0.0.1:${webPort}`)
  const daemon = new URL(`http://127.0.0.1:${daemonPort}`)
  const token = randomBytes(32).toString("base64url")
  const base = { ...process.env }
  delete base.GITHUB_ACTIONS
  delete base.DEVSTATION_BROWSER
  const env = {
    ...base,
    NODE_ENV: "test",
    DAEMON_HOST: daemon.hostname,
    DAEMON_PORT: daemon.port,
    DAEMON_URL: daemon.origin,
    DAEMON_AUTH_TOKEN: token,
    DEVSTATION_WEB_PORT: web.port,
  }
  const auth = { Authorization: `Bearer ${token}` }
  const daemonArgs = [join(root, "dist/daemon/src/index.js")]
  const webArgs = [
    "--experimental-transform-types",
    join(root, "scripts/web-server.mjs"),
    "start",
  ]
  const signalRelay = join(root, ".verification", "shutdown-relay.mjs")
  // A private fixture channel exercises the production SIGTERM handlers on Windows.
  await writeFile(
    signalRelay,
    `process.once("message", (message) => {
    if (message === "shutdown") process.emit("SIGTERM");
    process.disconnect();
  });\n`
  )
  function start(args, environment, stdio = "inherit") {
    return spawn(process.execPath, args, {
      cwd: root,
      env: environment,
      stdio,
      windowsHide: true,
    })
  }
  function startRuntime(args, environment) {
    return start(
      ["--import", pathToFileURL(signalRelay).href, ...args],
      environment,
      ["ignore", "inherit", "inherit", "ipc"]
    )
  }
  async function rejectStartup(args, environment, reason) {
    const child = start(args, environment, ["ignore", "ignore", "pipe"])
    let diagnostics = ""
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      diagnostics += chunk
    })
    try {
      const [code] = await once(child, "close", {
        signal: AbortSignal.timeout(15_000),
      })
      assert.equal(code, 1, "Invalid runtime startup must fail")
      assert.match(diagnostics, reason)
    } finally {
      await stop(child)
    }
  }
  async function occupyPort(args, configure, reason) {
    const socket = await listener()
    try {
      await rejectStartup(
        args,
        configure(String(socket.address().port)),
        reason
      )
      assert(socket.listening, "Unrelated port owner must remain active")
    } finally {
      await new Promise((resolve) => socket.close(resolve))
    }
  }
  function request(origin, path, init = {}) {
    return fetch(new URL(path, origin), {
      signal: AbortSignal.timeout(5_000),
      ...init,
    })
  }
  async function api(path, method = "GET", body, status = 200) {
    const response = await request(web, path, {
      method,
      headers: {
        Origin: web.origin,
        "Content-Type": "application/json",
        "X-DevStation-CSRF": "1",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const result = await response.json()
    assert.equal(
      response.status,
      status,
      `${method} ${path} (${result.error?.code ?? "success"})`
    )
    return result.data
  }

  await rejectStartup(
    daemonArgs,
    { ...env, DAEMON_AUTH_TOKEN: "invalid" },
    /DAEMON_AUTH_TOKEN must contain/
  )
  await rejectStartup(
    webArgs,
    { ...env, DEVSTATION_WEB_PORT: "invalid" },
    /configured DevStation web port/
  )
  await occupyPort(
    daemonArgs,
    (port) => ({
      ...env,
      DAEMON_PORT: port,
      DAEMON_URL: `http://127.0.0.1:${port}`,
    }),
    /Daemon port \d+ is already in use/
  )
  await occupyPort(
    webArgs,
    (port) => ({ ...env, DEVSTATION_WEB_PORT: port }),
    /EADDRINUSE/
  )
  let unavailable
  let upstream
  let frontend
  let projectId
  let service
  try {
    unavailable = startRuntime(daemonArgs, {
      ...env,
      DEVSTATION_SQLITE_FILE: join(file, "unreachable.sqlite"),
    })
    assert.equal((await once(unavailable, "exit", { signal: AbortSignal.timeout(8_000) }))[0], 1)
    upstream = startRuntime(daemonArgs, env)
    frontend = startRuntime(webArgs, env)
    await eventually(
      async () => (await api("/api/daemon/status")).state === "connected",
      "production gateway with database readiness"
    )
    assert.equal((await request(daemon, "/health/live")).status, 401)
    const live = await request(daemon, "/health/live", { headers: auth })
    assert.equal(live.status, 200)
    assert.equal((await live.json()).data.version, build.version)
    const status = await api("/api/daemon/status")
    assert.deepEqual(status.diagnostics.build, identity)
    assert.deepEqual(status.webRuntime.build, identity)
    const page = await request(web, "/settings")
    assert.equal(page.status, 200)
    const html = await page.text()
    assert(html.includes(build.version) && !html.includes(token))
    const assets = [
      ...new Set(
        [
          ...html.matchAll(
            /(?:src|href)="(\/_next\/static\/[^"?]+\.(?:js|css))(?:\?[^" ]*)?"/g
          ),
        ].map((match) => match[1])
      ),
    ]
    assert(
      assets.some((path) => path.endsWith(".js")) &&
        assets.some((path) => path.endsWith(".css"))
    )
    for (const path of assets) {
      const response = await request(web, path)
      assert.equal(response.status, 200, path)
      assert(
        !Buffer.from(await response.arrayBuffer()).includes(token),
        `Runtime token exposed in ${path}`
      )
    }

    const projectRoot = join(root, ".verification", "project")
    await mkdir(projectRoot)
    for (const headers of [
      { Origin: web.origin },
      { Origin: daemon.origin, "X-DevStation-CSRF": "1" },
    ]) {
      const forbidden = await request(web, "/api/projects", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Rejected fixture",
          rootPath: projectRoot,
        }),
      })
      assert.equal(forbidden.status, 403)
    }
    const project = await api(
      "/api/projects",
      "POST",
      { name: "Packaged runtime fixture", rootPath: projectRoot },
      201
    )
    projectId = project.id
    const value = randomBytes(24).toString("hex")
    const fixture = join(projectRoot, "service.cjs")
    await writeFile(
      fixture,
      [
        "const assert = require('node:assert/strict');",
        "const fs = require('node:fs');",
        "const [port, mode] = process.argv.slice(2);",
        "if (mode) { fs.appendFileSync('sequence.txt', mode); process.exit(0); }",
        "assert.equal(fs.readFileSync('sequence.txt', 'utf8'), '12'); fs.unlinkSync('sequence.txt');",
        "assert(process.env.PACKAGE_FIXTURE_VALUE);",
        "assert(!process.env.DATABASE_URL && !process.env.DAEMON_AUTH_TOKEN && !process.env.DEVSTATION_ENV_ENCRYPTION_KEY);",
        "require('node:http').createServer((_, res) => res.end(JSON.stringify([process.pid,process.env.PACKAGE_FIXTURE_VALUE]))).listen(Number(port), '127.0.0.1');",
      ].join("\n")
    )
    const projectServices = `/api/projects/${projectId}/services`
    const created = await api(
      projectServices,
      "POST",
      {
        name: "Packaged service",
        category: "CUSTOM",
        workingDirectory: projectRoot,
        executable: process.execPath,
        arguments: [fixture, String(servicePort)],
        configuredPort: null,
        portStrategy: "MONITOR_ONLY",
        portEnvironmentVariable: null,
        portArguments: [],
        preCommands: ["1", "2"].map((step) => ({
          executable: process.execPath,
          arguments: [fixture, String(servicePort), step],
        })),
      },
      201
    )
    service = `${projectServices}/${created.id}`
    const saved = await api(`${service}/environments/DEVELOPMENT`, "PUT", {
      revision: 0,
      rows: [
        { key: "PACKAGE_FIXTURE_VALUE", value, sensitive: true, locked: false },
      ],
    })
    assert.equal(saved.rows[0].value, undefined)
    const cipher = db.prepare('SELECT "encryptedValue" FROM "ServiceEnvironmentVariable" WHERE "serviceId" = ?').pluck().get(created.id)
    assert.equal(typeof cipher, "string")
    assert(!cipher.includes(value))
    const serviceUrl = new URL(`http://127.0.0.1:${servicePort}`)
    async function servicePid() {
      const [pid, injected] = await eventually(
        async () => (await request(serviceUrl, "/")).json(),
        "service listener after ordered pre-commands"
      )
      assert.equal(injected, value)
      return pid
    }
    await api(`${service}/start`, "POST", { environment: "DEVELOPMENT" })
    const firstPid = await servicePid()
    await api(`${service}/restart`, "POST")
    const secondPid = await servicePid()
    assert.notEqual(firstPid, secondPid)
    const inspection = await api(`/api/ports/${servicePort}`)
    const owned = inspection.listeners.find(
      (row) => row.process.pid === secondPid
    )
    assert.equal(owned?.ownership.kind, "MANAGED")
    assert(
      owned.termination.confirmationId,
      "Expected a verified termination confirmation for the test service"
    )
    await api("/api/ports/terminate", "POST", {
      confirmationId: owned.termination.confirmationId,
    })
    await eventually(
      async () =>
        !(await api(`/api/ports/${servicePort}`)).listeners.some(
          (row) => row.process.pid === secondPid
        ),
      "managed listener termination"
    )
    await api(`${service}/start`, "POST", { environment: "DEVELOPMENT" })
    const thirdPid = await servicePid()
    await api(`${service}/stop`, "POST")
    await eventually(
      async () =>
        !(await api(`/api/ports/${servicePort}`)).listeners.some(
          (row) => row.process.pid === thirdPid
        ),
      "service stop and listener cleanup"
    )
    console.log(
      "Production database connectivity, startup failures, identity, static assets, service lifecycle, ordered pre-commands, encrypted environment, and verified port termination passed."
    )
  } finally {
    try {
      if (service) await api(`${service}/stop`, "POST").catch(() => undefined)
      await Promise.all([
        stop(unavailable, true),
        stop(upstream, true),
        stop(frontend, true),
      ])
    } finally {
      if (projectId)
        db.prepare('DELETE FROM "Project" WHERE id = ?').run(projectId)
      assert.equal(db.prepare("SELECT 1").pluck().get(), 1)
    }
  }
}
