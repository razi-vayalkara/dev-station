import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { join, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import pg from "pg"

const db = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 5_000,
  query_timeout: 5_000,
})
await db.connect()
try {
  const {
    rows: [identity],
  } = await db.query(
    "SELECT current_database() AS name, to_regclass('public._prisma_migrations') AS migrations"
  )
  assert.equal(identity.name, "devstation")
  if (process.argv.includes("--preflight")) {
    assert.equal(
      identity.migrations,
      null,
      "A fresh disposable devstation database is required"
    )
    const { rows } = await db.query(
      "SELECT name FROM (SELECT relname AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace UNION ALL SELECT typname FROM pg_type WHERE typnamespace = 'public'::regnamespace) AS public_objects LIMIT 1"
    )
    assert.equal(
      rows.length,
      0,
      "The disposable devstation schema must be empty"
    )
  } else {
    await verifyApplication()
  }
} finally {
  await db.end()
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
  const moduleRoot =
    (await realpath(join(root, "node_modules"))).toLowerCase() + sep
  const require = createRequire(join(root, "package.json"))
  for (const dependency of [
    "next",
    "@hono/node-server",
    "@prisma/client/runtime/client",
    "@prisma/adapter-pg",
    "pg",
    "ws",
  ]) {
    assert(
      require.resolve(dependency).toLowerCase().startsWith(moduleRoot),
      `${dependency} resolved outside the relocated package`
    )
  }
  const build = JSON.parse(
    await readFile(join(root, "build-info.json"), "utf8")
  )
  const identity = {
    version: build.version,
    sourceCommit: build.sourceCommit,
    builtAt: build.builtAt,
    dirty: build.dirty,
  }
  const { rows } = await db.query(
    'SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name'
  )
  assert.deepEqual(
    rows.map((row) => row.migration_name),
    build.migrations.map((path) => path.split("/")[2])
  )
  const [webPort, daemonPort, servicePort] = await Promise.all([
    freePort(),
    freePort(),
    freePort(),
  ])
  const web = new URL(`http://127.0.0.1:${webPort}`)
  const daemon = new URL(`http://127.0.0.1:${daemonPort}`)
  const token = randomBytes(32).toString("base64url")
  const base = { ...process.env }
  delete base.TEST_DATABASE_URL
  delete base.GITHUB_ACTIONS
  delete base.DEVSTATION_BROWSER
  const env = {
    ...base,
    NODE_ENV: "production",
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
  const offlinePort = await freePort()
  let unavailable
  let upstream
  let frontend
  let projectId
  let service
  try {
    unavailable = startRuntime(daemonArgs, {
      ...env,
      DATABASE_URL: `postgresql://fixture@127.0.0.1:${offlinePort}/devstation`,
    })
    await eventually(
      async () => (await request(daemon, "/health/live", { headers: auth })).ok,
      "daemon when PostgreSQL is unavailable"
    )
    assert.equal(
      (await request(daemon, "/health/ready", { headers: auth })).status,
      503
    )
    await stop(unavailable, true)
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
    const cipher = await db.query(
      'SELECT "encryptedValue" FROM "ServiceEnvironmentVariable" WHERE "serviceId" = $1',
      [created.id]
    )
    assert.equal(cipher.rowCount, 1)
    assert(!cipher.rows[0].encryptedValue.includes(value))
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
        await db.query('DELETE FROM "Project" WHERE id = $1', [projectId])
      assert.equal((await db.query("SELECT 1 AS alive")).rows[0].alive, 1)
    }
  }
}
