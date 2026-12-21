import { serve } from "@hono/node-server"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  mkdir,
  writeFile,
  rm,
  symlink,
  link,
  readFile,
  rename,
  unlink,
} from "node:fs/promises"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { test } from "node:test"
import { createTemporaryProjectDirectory } from "./project-fixture.ts"
import { setTimeout as delay } from "node:timers/promises"
import { createDaemonApp } from "../../daemon/src/app.ts"
import { validateDaemonEnvironment } from "../../daemon/src/config/environment.ts"
import {
  DiscoveryService,
  scanTarget,
} from "../../daemon/src/discovery/discovery.service.ts"
import {
  ManifestReader,
  MAX_MANIFEST_BYTES,
} from "../../daemon/src/discovery/manifest-reader.ts"
import { Evidence } from "../../daemon/src/discovery/evidence.ts"
import { DiscoveredRun } from "../../daemon/src/discovery/discovered-run.ts"
import { ProcessControlError } from "../../daemon/src/process/errors.ts"
import { TerminalManagerError } from "../../daemon/src/terminals/manager.ts"
import { detectPython } from "../../daemon/src/discovery/detectors/python.ts"
import { parseToml } from "../../daemon/src/discovery/parsers.ts"
import {
  directoryDiscoveryResponseSchema,
  discoveryResponseSchema,
  discoveryResultSchema,
  DISCOVERY_RESPONSE_BYTES,
} from "../../lib/contracts/discovery.ts"
import { handleServiceGateway } from "../../lib/daemon/service-gateway.ts"
import { openSqliteFixture } from "../persistence/sqlite-fixture.ts"
import {
  discoveryKey,
  fetchDirectoryDiscovery,
  fetchDiscovery,
} from "../../lib/services/discovery-browser-client.ts"
import {
  configurationCommands,
  recommendRunCommand,
} from "../../lib/services/recommendations.ts"

test("browser discovery rejects stale revisions and identity and forwards cancellation", async (context) => {
  await fixture({}, async (root) => {
    const target = {
      ...targetFor(root),
      args: ["--token", "opaque-fixture-credential"],
    }
    const data = await scanTarget(projectId, serviceId, target)
    const signal = new AbortController().signal
    assert.equal(data.commands[0].invocation, null)
    assert.ok(!JSON.stringify(data).includes("opaque-fixture-credential"))
    assert.notDeepEqual(
      discoveryKey(projectId, serviceId, revision, revision),
      discoveryKey(projectId, randomUUID(), revision, revision)
    )
    let reply = data
    context.mock.method(
      globalThis,
      "fetch",
      async (input: string, init: RequestInit) => {
        assert.equal(
          input,
          "/api/projects/" + projectId + "/services/" + serviceId + "/discovery"
        )
        assert.equal(init.signal, signal)
        return Response.json({ ok: true, data: reply })
      }
    )
    assert.deepEqual(
      await fetchDiscovery(projectId, serviceId, revision, revision, signal),
      data
    )
    reply = { ...data, serviceRevision: "2026-12-02T00:00:01.000Z" }
    await assert.rejects(
      fetchDiscovery(projectId, serviceId, revision, revision, signal),
      { code: "STALE_DISCOVERY" }
    )
    reply = { ...data, serviceId: randomUUID() }
    await assert.rejects(
      fetchDiscovery(projectId, serviceId, revision, revision, signal),
      { code: "STALE_DISCOVERY" }
    )
  })
})

test("unsaved browser discovery rejects delayed results for another directory or project", async (context) => {
  const path = "C:\\Synthetic project\\web"
  const data = {
    projectId,
    projectRevision: revision,
    workingDirectory: path,
    cwd: "web",
    technologies: [],
    packageManagers: [],
    warnings: [],
    commands: [],
    executables: [],
    recommendations: {
      FRONTEND: null,
      BACKEND: null,
      DATABASE: null,
      WORKER: null,
      CUSTOM: null,
    },
  }
  const controller = new AbortController()
  let signal: AbortSignal | null | undefined
  let response = data
  context.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      signal = init.signal
      return Response.json({ ok: true, data: response })
    }
  )
  assert.deepEqual(
    await fetchDirectoryDiscovery(projectId, path, controller.signal),
    data
  )
  assert.equal(signal, controller.signal)
  response = { ...data, workingDirectory: "C:\\Synthetic project\\older" }
  await assert.rejects(
    fetchDirectoryDiscovery(projectId, path, controller.signal),
    { code: "STALE_DISCOVERY" }
  )
  response = { ...data, projectId: randomUUID() }
  await assert.rejects(
    fetchDirectoryDiscovery(projectId, path, controller.signal),
    { code: "STALE_DISCOVERY" }
  )
})

const projectId = randomUUID()
const serviceId = randomUUID()
const revision = "2026-12-02T00:00:00.000Z"
const targetFor = (root: string, directory = root) => ({
  root,
  directory,
  executable: "node",
  projectRevision: revision,
  serviceRevision: revision,
})

async function fixture(
  files: Record<string, string>,
  callback: (root: string) => Promise<void>
) {
  const root = await createTemporaryProjectDirectory("devstation-discovery-")
  try {
    for (const [name, data] of Object.entries(files)) {
      const target = path.join(root, name)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, data)
    }
    await callback(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
const hasTech = (
  result: Awaited<ReturnType<typeof scanTarget>>,
  name: string,
  constraint?: string
) =>
  result.technologies.some(
    (item) =>
      item.name === name &&
      (constraint === undefined || item.version === constraint)
  )

test("discovered launches bind npm evidence and reserve each confirmation once", async () => {
  const task = "check:fixture"
  const packageJson = (body: string) =>
    JSON.stringify({ scripts: { [task]: body, "--option": "unused" } })
  await fixture(
    {
      "package.json": JSON.stringify({
        workspaces: ["web"],
        scripts: { parent: "unused" },
      }),
      "web/package.json": packageJson("node fixture.mjs"),
      "web/package-lock.json": "{}",
    },
    async (root) => {
      const directory = path.join(root, "web")
      const manifest = path.join(directory, "package.json")
      let target = targetFor(root, directory)
      const discovery = new DiscoveryService(5_000, async () => target)
      const signal = new AbortController().signal
      const reviewed = await discovery.discover(projectId, serviceId, signal)
      const eligible = reviewed.commands.filter(
        ({ powerShellReview }) => powerShellReview
      )
      assert.deepEqual(
        eligible.map(({ task }) => task),
        [task]
      )
      const selected = eligible[0]
      const input = {
        commandId: selected.id,
        review: selected.powerShellReview!,
        confirmationId: randomUUID(),
      }
      const next = () => ({ ...input, confirmationId: randomUUID() })
      let launches = 0
      let beforeSpawn = async () => {}
      let rejectTerminal: TerminalManagerError | undefined
      let missingLauncher = false
      const session = {
        id: randomUUID(),
        instanceId: randomUUID(),
        projectId,
        name: `npm run ${task}`,
        startingDirectory: directory,
        shell: "WINDOWS_POWERSHELL",
        status: "DETACHED",
        attached: false,
        dimensions: { rows: 30, columns: 120 },
        createdAt: revision,
        lastActivityAt: revision,
        exit: null,
      } as const
      const runner = new DiscoveredRun(
        discovery,
        {
          async create(options, signal, prepare) {
            if (rejectTerminal) throw rejectTerminal
            await beforeSpawn()
            assert.deepEqual(await prepare?.({ NODE_ENV: "test" }, signal!), {
              executable: "C:\\Program Files\\Node\\node.exe",
              directory,
              args: [
                "C:\\Program Files\\Node\\npm-cli.js",
                "--prefix=.",
                "--workspaces=false",
                "run",
                "--",
                task,
              ],
            })
            assert.equal(options.projectId, projectId)
            launches++
            return session
          },
        },
        async () => {
          if (missingLauncher)
            throw new ProcessControlError("EXECUTABLE_NOT_FOUND", "fixture")
          return {
            requested: "npm",
            resolvedPath: "npm.cmd",
            kind: "node-wrapper",
            spawnPath: "C:\\Program Files\\Node\\node.exe",
            argumentPrefix: ["C:\\Program Files\\Node\\npm-cli.js"],
          }
        }
      )

      const first = runner.run(projectId, serviceId, input, signal)
      const duplicate = runner.run(
        projectId,
        serviceId,
        { ...input, confirmationId: input.confirmationId.toUpperCase() },
        signal
      )
      assert.equal(first, duplicate)
      assert.equal(await first, session)
      assert.equal(
        await runner.run(projectId, serviceId, input, signal),
        session
      )
      assert.throws(() => runner.run(projectId, randomUUID(), input, signal), {
        code: "STALE_DISCOVERED_COMMAND",
      })
      await assert.rejects(
        runner.run(randomUUID(), serviceId, next(), signal),
        { code: "STALE_DISCOVERED_COMMAND" }
      )
      await assert.rejects(
        runner.run(projectId, randomUUID(), next(), signal),
        { code: "STALE_DISCOVERED_COMMAND" }
      )
      await assert.rejects(
        runner.run(projectId, serviceId, next(), AbortSignal.abort()),
        { code: "SCAN_CANCELLED" }
      )

      for (const code of [
        "PROJECT_TERMINAL_LIMIT",
        "DAEMON_SHUTTING_DOWN",
        "TERMINAL_START_FAILED",
      ]) {
        rejectTerminal = new TerminalManagerError(code, "fixture")
        await assert.rejects(runner.run(projectId, serviceId, next(), signal), {
          code,
        })
      }
      rejectTerminal = undefined
      missingLauncher = true
      await assert.rejects(runner.run(projectId, serviceId, next(), signal), {
        code: "NPM_LAUNCHER_UNAVAILABLE",
      })
      missingLauncher = false

      target = { ...target, serviceRevision: "2026-12-02T00:00:01.000Z" }
      await assert.rejects(runner.run(projectId, serviceId, next(), signal), {
        code: "STALE_DISCOVERED_COMMAND",
      })
      target = targetFor(root, directory)
      await writeFile(path.join(directory, "yarn.lock"), "")
      await assert.rejects(runner.run(projectId, serviceId, next(), signal), {
        code: "STALE_DISCOVERED_COMMAND",
      })
      await unlink(path.join(directory, "yarn.lock"))
      await writeFile(manifest, packageJson("node changed.mjs"))
      await assert.rejects(runner.run(projectId, serviceId, next(), signal), {
        code: "STALE_DISCOVERED_COMMAND",
      })
      await writeFile(manifest, packageJson("node fixture.mjs"))
      beforeSpawn = () =>
        writeFile(manifest, packageJson("node changed-after-scan.mjs"))
      await assert.rejects(runner.run(projectId, serviceId, next(), signal), {
        code: "STALE_DISCOVERED_COMMAND",
      })
      await writeFile(manifest, packageJson("node fixture.mjs"))
      beforeSpawn = async () => {
        await rename(directory, path.join(root, "old-web"))
        await mkdir(directory)
        await writeFile(manifest, packageJson("node fixture.mjs"))
      }
      await assert.rejects(runner.run(projectId, serviceId, next(), signal), {
        code: "STALE_DISCOVERED_COMMAND",
      })
      assert.equal(launches, 1)
    }
  )
})

const managerVersion120 = "1.0.0-preview.".padEnd(120, "a")
const longestManagerDeclaration = "npm@11.1.0+".padEnd(160, "a")

for (const { label, declaration, manager, expectedVersion, lock } of [
  {
    label: "120-character version",
    declaration: "npm@" + managerVersion120,
    manager: "npm",
    expectedVersion: managerVersion120,
  },
  {
    label: "121-character version with npm lockfile",
    declaration: "npm@" + managerVersion120 + "a",
    lock: "package-lock.json",
  },
  { label: "empty version", declaration: "npm@" },
  { label: "malformed version", declaration: "npm@^11.1.0" },
  { label: "unsupported manager", declaration: "composer@2.0.0" },
  {
    label: "160-character declaration",
    declaration: longestManagerDeclaration,
    manager: "npm",
    expectedVersion: "11.1.0",
  },
  {
    label: "161-character declaration",
    declaration: longestManagerDeclaration + "a",
  },
  {
    label: "conflicting lockfile",
    declaration: "npm@11.1.0",
    lock: "yarn.lock",
  },
  {
    label: "pnpm",
    declaration: "pnpm@10.1.2",
    manager: "pnpm",
    expectedVersion: "10.1.2",
  },
  {
    label: "Yarn",
    declaration: "yarn@4.1.2",
    manager: "yarn",
    expectedVersion: "4.1.2",
  },
  {
    label: "Bun",
    declaration: "bun@1.2.3",
    manager: "bun",
    expectedVersion: "1.2.3",
  },
]) {
  test(`package-manager declaration boundary: ${label}`, async () => {
    await fixture(
      {
        "service/package.json": JSON.stringify({
          packageManager: declaration,
          scripts: { build: "RAW_SCRIPT_FIXTURE" },
        }),
        "service/pyproject.toml":
          '[project]\nname = "fixture"\ndependencies = ["FastAPI>=0.110"]\n[tool.poetry]\n',
        ...(lock ? { [`service/${lock}`]: "{}" } : {}),
        ...(label === "121-character version with npm lockfile"
          ? {
              "package.json":
                '{"packageManager":"npm@11.1.0","workspaces":["service"]}',
            }
          : {}),
      },
      async (root) => {
        const config = validateDaemonEnvironment({
          DAEMON_URL: "http://127.0.0.1:7701",
          DAEMON_AUTH_TOKEN: "x".repeat(43),
        })
        const discovery = new DiscoveryService(5_000, async () =>
          targetFor(root, path.join(root, "service"))
        )
        const daemon = createDaemonApp(config, { discovery })
        const response = await daemon.request(
          new URL(
            `/projects/${projectId}/services/${serviceId}/discovery`,
            config.url
          ),
          {
            headers: {
              Host: config.expectedHost,
              Authorization: "Bearer " + config.authToken,
            },
          }
        )
        assert.equal(response.status, 200)
        const body = await response.text()
        assert.ok(!body.includes("RAW_SCRIPT_FIXTURE"))
        const { data } = discoveryResponseSchema.parse(JSON.parse(body))
        assert.ok(hasTech(data, "FastAPI", ">=0.110"))
        assert.ok(
          data.files.some(
            (item) =>
              item.path === "service/pyproject.toml" && item.status === "parsed"
          )
        )
        assert.equal(data.status, manager ? "complete" : "partial")
        assert.equal(
          data.packageManagers[0].status,
          manager ? "detected" : "ambiguous"
        )
        assert.equal(data.packageManagers[0].manager, manager ?? null)
        assert.equal(data.packageManagers[0].version, expectedVersion ?? null)
        assert.equal(
          data.packageManagers[0].evidence.some(
            (item) =>
              item.kind === "declaration" &&
              item.source === "service/package.json"
          ),
          Boolean(manager || label === "conflicting lockfile")
        )
        assert.equal(
          data.warnings.some(
            (item) => item.code === "PACKAGE_MANAGER_CONFLICT"
          ),
          !manager
        )
        const build = data.commands.find((item) => item.task === "build")
        assert.ok(build)
        assert.equal(build.preview, manager ? `${manager} run build` : null)
        assert.deepEqual(
          build.invocation,
          manager ? { executable: manager, args: ["run", "build"] } : null
        )
        assert.ok(
          data.commands.some(
            (item) => item.category === "configured" && item.preview === "node"
          )
        )
        assert.ok(
          data.commands.some(
            (item) =>
              item.category === "suggested" && item.preview === "poetry check"
          )
        )
      }
    )
  })
}

test("recognizes supported Python requirements and ignores directives and unsupported references", async () => {
  await fixture(
    {
      "requirements.txt": [
        "   Django   # inferred only from this declaration",
        "Flask[async, my-extra, extra_name, extra.name] >= 3.0, <4 ; python_version >= '3.10'",
        "FastAPI~=0.115.0",
        "fastapi.plugin>=9",
        "fastapi_plugin>=9",
        "fastapi-plugin>=9",
        "Django#not-a-comment",
        "Django >= ",
        "Django @ https://example.invalid/archive.zip",
        "-r nested.txt",
        "-c constraints.txt",
        "-e ./editable",
        "--index-url https://example.invalid/simple",
        "git+https://example.invalid/repository#egg=Django",
      ].join("\r\n"),
    },
    async (root) => {
      const result = await scanTarget(projectId, serviceId, targetFor(root))
      const evidence = result.technologies.filter(
        (item) => item.category === "framework"
      )
      assert.deepEqual(
        evidence.map(({ name, version, source }) => ({
          name,
          version,
          source,
        })),
        [
          { name: "Django", version: null, source: "requirements.txt" },
          { name: "Flask", version: ">= 3.0, <4", source: "requirements.txt" },
          { name: "FastAPI", version: "~=0.115.0", source: "requirements.txt" },
        ]
      )
      assert.ok(!JSON.stringify(result).includes("example.invalid"))
    }
  )
})

test("checks the deadline while iterating Python requirements", async () => {
  await fixture(
    { "requirements.txt": "not-a-framework\n".repeat(1200) + "Django==5.1\n" },
    async (root) => {
      const deadline = new Error("fixture deadline")
      const reader = new ManifestReader(root, root, () => {
        if (
          reader.files.some(
            ({ path, status }) =>
              path === "requirements.txt" && status === "parsed"
          ) &&
          ++checks === 300
        )
          throw deadline
      })
      let checks = 0
      const evidence = new Evidence(reader, projectId, serviceId)
      await assert.rejects(detectPython(evidence), deadline)
      assert.equal(checks, 300)
      assert.ok(!evidence.technologies.some(({ name }) => name === "Django"))
    }
  )
})

test("bounds CPU-heavy TOML on timeout or cancellation and releases scan capacity", async (context) => {
  await fixture(
    { "pyproject.toml": "key = 1\n# " + " ".repeat(64_000) + "x" },
    async (root) => {
      let parsing = 0
      let recovered = false
      const coordinator = new DiscoveryService(
        1_600,
        async () => targetFor(root),
        async (project, service, target, check, signal) => {
          if (recovered)
            return scanTarget(project, service, target, check, signal)
          const reader = new ManifestReader(root, root, check, signal)
          const manifest = await reader.read(
            root,
            "pyproject.toml",
            "fixture",
            true
          )
          parsing++
          try {
            await parseToml(reader, manifest)
            return await scanTarget(project, service, target, check, signal)
          } finally {
            parsing--
          }
        }
      )
      const caller = new AbortController()
      const start = performance.now()
      let longestGap = 0
      let lastTick = start
      const heartbeat = setInterval(() => {
        const now = performance.now()
        longestGap = Math.max(longestGap, now - lastTick)
        lastTick = now
      }, 20)
      try {
        const timed = assert.rejects(
          coordinator.discover(
            projectId,
            serviceId,
            new AbortController().signal
          ),
          { code: "SCAN_TIMEOUT" }
        )
        const cancelled = assert.rejects(
          coordinator.discover(projectId, randomUUID(), caller.signal),
          { code: "SCAN_CANCELLED" }
        )
        while (parsing < 2 && performance.now() - start < 800) await delay(10)
        assert.equal(parsing, 2)
        await delay(100)
        caller.abort()
        await Promise.all([timed, cancelled])
        assert.ok(performance.now() - start < 2_500)
        for (let i = 0; parsing && i < 100; i++) await delay(10)
        assert.equal(parsing, 0)
        await writeFile(
          path.join(root, "pyproject.toml"),
          '[project]\ndependencies = ["FastAPI>=0.115"]'
        )
        recovered = true
        const results = await Promise.all(
          [serviceId, randomUUID(), randomUUID()].map((id) =>
            coordinator.discover(projectId, id, new AbortController().signal)
          )
        )
        assert.ok(
          results.every((result) => hasTech(result, "FastAPI", ">=0.115"))
        )
        assert.ok(longestGap < 1_500)
        context.diagnostic(
          "20 ms heartbeat max gap during isolated TOML: " +
            Math.round(longestGap) +
            " ms"
        )
      } finally {
        clearInterval(heartbeat)
      }
    }
  )
})

test("serves independent authenticated HTTP requests during concurrent near-limit requirements scans", async (context) => {
  const sizes = [4_000, 16_000, 64_000]
  const ids: string[] = sizes.map(() => randomUUID())
  const malformed = sizes.map((size) => "Django" + " ".repeat(size) + "?")
  assert.ok(
    malformed.every((data) => Buffer.byteLength(data) < MAX_MANIFEST_BYTES)
  )
  await fixture(
    Object.fromEntries(
      malformed.map((data, index) => [index + "/requirements.txt", data])
    ),
    async (root) => {
      let admitted = 0
      let peak = 0
      let active = 0
      const { promise: scanning, resolve: allScanning } =
        Promise.withResolvers<void>()
      const coordinator = new DiscoveryService(
        5_000,
        async (_project, service) =>
          targetFor(root, path.join(root, String(ids.indexOf(service)))),
        async (...args) => {
          peak = Math.max(peak, ++active)
          if (++admitted === ids.length) allScanning()
          try {
            return await scanTarget(...args)
          } finally {
            active--
          }
        }
      )
      const config = validateDaemonEnvironment({
        DAEMON_URL: "http://127.0.0.1:7701",
        DAEMON_AUTH_TOKEN: "x".repeat(43),
      })
      const daemon = createDaemonApp(config, { discovery: coordinator })
      const server = serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: daemon.fetch,
      })
      try {
        await once(server, "listening")
        const address = server.address()
        assert.ok(address && typeof address !== "string")
        config.expectedHost = "127.0.0.1:" + address.port
        const request = (route: string) =>
          fetch("http://" + config.expectedHost + route, {
            headers: { Authorization: "Bearer " + config.authToken },
          })
        const route = (id: string) =>
          "/projects/" + projectId + "/services/" + id + "/discovery"
        const start = performance.now()
        let last = start
        let longestGap = 0
        const heartbeat = setInterval(() => {
          const now = performance.now()
          longestGap = Math.max(longestGap, now - last)
          last = now
        }, 20)
        try {
          const scanLatencies: number[] = []
          const results = Promise.all(
            ids.map(async (id, index) => {
              const response = await request(route(id))
              assert.equal(response.status, 200)
              const result = discoveryResponseSchema.parse(
                await response.json()
              ).data
              scanLatencies[index] = Math.round(performance.now() - start)
              assert.ok(!hasTech(result, "Django"))
            })
          )
          // Attach a rejection handler before awaiting the probe so failed scans never reject unobserved.
          void results.catch(() => {})
          await Promise.race([scanning, results])
          const probeStarted = performance.now()
          const probes = await Promise.all(
            ["/health/live", "/system/info"].map(async (path) => {
              const response = await request(path)
              assert.equal(response.status, 200)
              assert.equal((await response.json()).ok, true)
              return Math.round(performance.now() - probeStarted)
            })
          )
          await results
          await delay(25)
          assert.equal(peak, ids.length)
          assert.ok(longestGap < 1_500)
          assert.ok(probes.every((elapsed) => elapsed < 1_500))
          await writeFile(
            path.join(root, "2", "requirements.txt"),
            "Django>=5.1\n"
          )
          const recovered = await request(route(ids[2]))
          assert.equal(recovered.status, 200)
          assert.ok(
            hasTech(
              discoveryResponseSchema.parse(await recovered.json()).data,
              "Django",
              ">=5.1"
            )
          )
          context.diagnostic(
            JSON.stringify({
              sizes,
              scanMilliseconds: scanLatencies,
              heartbeatMaxMilliseconds: Math.round(longestGap),
              healthMilliseconds: probes[0],
              systemInfoMilliseconds: probes[1],
              peak,
            })
          )
        } finally {
          clearInterval(heartbeat)
        }
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()))
          if ("closeAllConnections" in server) server.closeAllConnections()
        })
      }
    }
  )
})

test("discovery pins the saved project root before scanning a registered service", async (context) => {
  const env = {
    DAEMON_URL: "http://127.0.0.1:7701",
    DAEMON_AUTH_TOKEN: "x".repeat(43),
  }
  const previousMode = process.env.NODE_ENV
  Reflect.set(process.env, "NODE_ENV", "test")
  try {
    await fixture(
      {
        "Registered/Project/package.json":
          '{"name":"workspace","workspaces":["Service"],"packageManager":"pnpm@10.0.0","scripts":{"root-only":"ignored"}}',
        "Registered/Project/Service/package.json":
          '{"name":"original-fixture","dependencies":{"react":"19.0.0","next":"16.0.0"},"scripts":{"original-task":"ignored","dev":"secret body not returned","build":"ignored"}}',
        "Replacement/Project/Service/package.json":
          '{"name":"replacement-fixture","dependencies":{"vue":"3.0.0"},"scripts":{"replacement-task":"ignored"}}',
      },
      async (root) => {
        const ancestor = path.join(root, "Registered")
        const parked = path.join(root, "Parked")
        const database = await openSqliteFixture(context)
        const config = validateDaemonEnvironment(env)
        let scans = 0
        const discovery = new DiscoveryService(5_000, undefined, (...args) => {
          scans++
          return scanTarget(...args)
        })
        const daemon = createDaemonApp(config, { discovery })
        const daemonRequest = (route: string, body?: object) =>
          daemon.request(new URL(route, config.url), {
            method: body ? "POST" : "GET",
            headers: {
              Host: config.expectedHost,
              Authorization: "Bearer " + config.authToken,
              ...(body ? { "Content-Type": "application/json" } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
          })
        const registered = await daemonRequest("/projects", {
          name: "Discovery containment fixture",
          rootPath: path.join(ancestor, "Project"),
        })
        assert.equal(registered.status, 201)
        const { id, rootPath: savedRoot } = (await registered.json()).data
        try {
          const services = "/projects/" + id + "/services"
          const draftRoute = services + "/discovery"
          const workdir = path.join(savedRoot, "Service")
          const scanDraft = (workingDirectory: string, header = true) =>
            handleServiceGateway(
              new Request("http://localhost:7700/api" + draftRoute, {
                method: "POST",
                headers: {
                  Host: "localhost:7700",
                  "Content-Type": "application/json",
                  ...(header ? { "X-DevStation-CSRF": "1" } : {}),
                },
                body: JSON.stringify({ workingDirectory }),
              }),
              { kind: "directory-discovery", projectId: id },
              env,
              (input, init) =>
                Promise.resolve(daemon.fetch(new Request(input, init)))
            )
          assert.equal((await scanDraft(workdir, false)).status, 403)
          const auth = await daemon.request(new URL(draftRoute, config.url), {
            method: "POST",
            headers: {
              Host: config.expectedHost,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ workingDirectory: workdir }),
          })
          assert.equal(auth.status, 401)
          assert.equal((await scanDraft("relative")).status, 400)
          assert.equal((await scanDraft(savedRoot + "-sibling")).status, 400)
          assert.equal(
            (await scanDraft(path.join(savedRoot, "Missing"))).status,
            404
          )
          const rootResult = directoryDiscoveryResponseSchema.parse(
            await (await scanDraft(savedRoot)).json()
          ).data
          assert.equal(rootResult.cwd, ".")
          assert.ok(
            rootResult.commands.some(({ name }) => name === "root-only")
          )
          const child = directoryDiscoveryResponseSchema.parse(
            await (await scanDraft(workdir.toUpperCase())).json()
          ).data
          assert.equal(child.workingDirectory, workdir.toUpperCase())
          assert.equal(child.cwd.toLowerCase(), "service")
          assert.ok(child.technologies.some(({ name }) => name === "Next.js"))
          assert.equal(
            child.packageManagers.find(({ cwd }) => cwd === child.cwd)?.manager,
            "pnpm"
          )
          assert.ok(!JSON.stringify(child).includes("secret body not returned"))
          assert.ok(
            !child.commands.some(({ category }) => category === "configured")
          )
          assert.equal(
            await database.service.count({ where: { projectId: id } }),
            0
          )
          assert.ok(
            configurationCommands(child).every(
              ({ label }) => !label.includes("root-only")
            )
          )
          const withPnpm = {
            ...child,
            executables: [
              {
                executable: "pnpm",
                status: "resolvable",
                kind: "node-wrapper",
              },
            ] as typeof child.executables,
          }
          assert.deepEqual(recommendRunCommand(withPnpm, "FRONTEND")?.args, [
            "run",
            "dev",
          ])
          assert.equal(recommendRunCommand(withPnpm, "DATABASE"), undefined)
          assert.equal(recommendRunCommand(withPnpm, "BACKEND"), undefined)
          assert.equal(recommendRunCommand(withPnpm, "WORKER"), undefined)
          assert.equal(
            recommendRunCommand({ ...withPnpm, executables: [] }, "CUSTOM"),
            undefined
          )
          assert.equal(
            recommendRunCommand(
              {
                ...withPnpm,
                warnings: [{ code: "PACKAGE_MANAGER_CONFLICT", source: null }],
              },
              "CUSTOM"
            ),
            undefined
          )
          assert.equal(
            recommendRunCommand(
              {
                ...withPnpm,
                commands: child.commands.filter(({ task }) => task !== "dev"),
              },
              "CUSTOM"
            ),
            undefined
          )
          const created = await daemonRequest(services, {
            name: "Discovery fixture",
            category: "CUSTOM",
            workingDirectory: path.join(savedRoot, "Service"),
            executable: "node",
            arguments: [],
            portStrategy: "MONITOR_ONLY",
          })
          assert.equal(created.status, 201)
          const sid = (await created.json()).data.id
          const route = services + "/" + sid + "/discovery"
          const scan = () =>
            handleServiceGateway(
              new Request("http://localhost:7700/api" + route, {
                headers: { Host: "localhost:7700" },
              }),
              { kind: "service-discovery", projectId: id, serviceId: sid },
              env,
              (input, init) =>
                Promise.resolve(daemon.fetch(new Request(input, init)))
            )
          const original = discoveryResponseSchema.parse(
            await (await scan()).json()
          ).data
          assert.ok(hasTech(original, "React"))
          assert.equal(scans, 1)
          assert.equal(
            (await daemonRequest(services + "/" + randomUUID() + "/discovery"))
              .status,
            404
          )
          assert.equal(scans, 1)
          await database.project.update({
            where: { id },
            data: { rootPath: savedRoot.toLowerCase() },
          })
          await database.service.update({
            where: { id: sid },
            data: { workingDirectory: workdir.toLowerCase() },
          })
          const equivalent = discoveryResponseSchema.parse(
            await (await scan()).json()
          ).data
          assert.ok(hasTech(equivalent, "React"))
          assert.equal(scans, 2)
          await database.project.update({
            where: { id },
            data: { rootPath: savedRoot },
          })
          const sibling = savedRoot + "-sibling"
          await mkdir(sibling)
          await database.service.update({
            where: { id: sid },
            data: { workingDirectory: sibling },
          })
          const outside = await scan()
          assert.equal(outside.status, 400)
          assert.equal(
            (await outside.json()).error.code,
            "INVALID_SERVICE_DIRECTORY"
          )
          assert.equal(scans, 2)
          await database.service.update({
            where: { id: sid },
            data: { workingDirectory: workdir },
          })

          await rename(ancestor, parked)
          try {
            assert.equal((await scan()).status, 404)
            await symlink(path.join(root, "Replacement"), ancestor, "junction")
            try {
              const rejected = await scan()
              assert.equal(rejected.status, 409)
              assert.equal((await scanDraft(workdir)).status, 409)
              assert.deepEqual(await rejected.json(), {
                ok: false,
                error: {
                  code: "PROJECT_ROOT_CHANGED",
                  message:
                    "The saved project directory resolves to a different location.",
                },
              })
              assert.equal(
                scans,
                2,
                "A rejected root must not enter the manifest reader"
              )
              assert.equal(
                (await database.project.findUniqueOrThrow({ where: { id } }))
                  .rootPath,
                savedRoot
              )
              const terminal = await daemonRequest("/terminals", {
                projectId: id,
              })
              assert.equal(terminal.status, 409)
              assert.equal(
                (await terminal.json()).error.code,
                "DIRECTORY_UNAVAILABLE"
              )
              const blockedService = await daemonRequest(services, {
                name: "Blocked service",
                category: "CUSTOM",
                workingDirectory: workdir,
                executable: "node",
                arguments: [],
                portStrategy: "MONITOR_ONLY",
              })
              assert.equal(blockedService.status, 409)
              assert.equal(
                (await blockedService.json()).error.code,
                "PROJECT_ROOT_CHANGED"
              )
            } finally {
              await unlink(ancestor)
            }
          } finally {
            await rename(parked, ancestor)
          }
          const restored = discoveryResponseSchema.parse(
            await (await scan()).json()
          ).data
          assert.ok(hasTech(restored, "React"))
          assert.ok(!hasTech(restored, "Vue"))
          assert.equal(scans, 3)
        } finally {
          await database.project.delete({ where: { id } })
        }
      }
    )
  } finally {
    if (previousMode === undefined)
      Reflect.deleteProperty(process.env, "NODE_ENV")
    else Reflect.set(process.env, "NODE_ENV", previousMode)
  }
})

for (const [manager, lock] of [
  ["npm", "package-lock.json"],
  ["pnpm", "pnpm-lock.yaml"],
  ["yarn", "yarn.lock"],
  ["bun", "bun.lock"],
]) {
  test(
    "discovers " + manager + " scripts and versions without running them",
    async () => {
      const manifest = {
        name: "@sample/app",
        version: "1.0.0",
        packageManager: manager + "@1.2.3",
        engines: { node: ">=22" },
        dependencies: { next: "^16.0.0", react: "19.0.0" },
        peerDependencies: { hono: "^4.0.0" },
        devDependencies: { typescript: "~5.8.0" },
        scripts: {
          "daemon:dev":
            "node -e \"require('node:fs').writeFileSync('sentinel', 'ran')\"",
          "with space": "ignored",
          invalid: 123,
          empty: "",
          ["a".repeat(300)]: "long",
        },
      }
      const data = JSON.stringify(manifest)
      await fixture(
        {
          "package.json": data,
          [lock]: "unused",
          ".env": "NEVER_DISCLOSE=secret",
        },
        async (root) => {
          const result = await scanTarget(projectId, serviceId, targetFor(root))
          assert.equal(result.packageManagers[0].manager, manager)
          assert.equal(result.packageManagers[0].version, "1.2.3")
          assert.equal(
            result.technologies.find((item) => item.name === "Next.js")
              ?.versionSource,
            "dependencies"
          )
          assert.ok(hasTech(result, "TypeScript", "~5.8.0"))
          assert.ok(hasTech(result, "Hono", "^4.0.0"))
          assert.ok(hasTech(result, "Node.js", ">=22"))
          const command = result.commands.find(
            (entry) => entry.task === "daemon:dev"
          )!
          assert.deepEqual(command.invocation, {
            executable: manager,
            args: ["run", "daemon:dev"],
          })
          assert.equal(command.cwd, ".")
          assert.equal(command.source, "package.json")
          assert.equal(command.category, "declared")
          assert.equal(
            result.commands.find((entry) => entry.task === "with space")
              ?.invocation,
            null
          )
          assert.equal(result.commands.length, 3)
          assert.ok(!JSON.stringify(result).includes("writeFileSync"))
          assert.ok(!JSON.stringify(result).includes("NEVER_DISCLOSE"))
          await assert.rejects(readFile(path.join(root, "sentinel")), {
            code: "ENOENT",
          })
          await writeFile(
            path.join(root, "package.json"),
            data.replace("~5.8.0", "~5.9.0")
          )
          const updated = await scanTarget(
            projectId,
            serviceId,
            targetFor(root)
          )
          const rescanned = updated.commands.find(
            (entry) => entry.task === command.task
          )!
          assert.equal(rescanned.id, command.id)
          assert.notEqual(rescanned.fingerprint, command.fingerprint)
          assert.ok(hasTech(updated, "TypeScript", "~5.9.0"))
          await rm(path.join(root, "package.json"))
          const deleted = await scanTarget(
            projectId,
            serviceId,
            targetFor(root)
          )
          assert.ok(!deleted.files.some((file) => file.path === "package.json"))
          assert.equal(deleted.commands.length, 1)
        }
      )
    }
  )
}

test("keeps owning workspace scripts separate and ignores excluded and unrelated siblings", async () => {
  await fixture(
    {
      "package.json": JSON.stringify({
        name: "workspace",
        scripts: { build: "work" },
      }),
      "pnpm-workspace.yaml": "packages:\n  - 'apps/**'\n  - '!apps/excluded'\n",
      "pnpm-lock.yaml": "ignored",
      "apps/nested/site/package.json": JSON.stringify({
        name: "site",
        scripts: { build: "site" },
      }),
      "apps/nested/package.json": JSON.stringify({
        name: "unrelated",
        scripts: { check: "fake" },
      }),
      "apps/excluded/package.json": JSON.stringify({
        name: "excluded",
        scripts: { dev: "fake" },
      }),
      "apps/unrelated/package.json": JSON.stringify({
        name: "sibling",
        scripts: { lint: "fake" },
      }),
      "apps/inherited/placeholder": "",
      "services/package.json":
        '{"workspaces":["*/sub","!{worker,test}/sub"],"scripts":{"invalid-parent":"fake"}}',
      "services/worker/sub/marker": "",
    },
    async (root) => {
      const local = await scanTarget(
        projectId,
        serviceId,
        targetFor(root, path.join(root, "apps/nested/site"))
      )
      const build = local.commands.filter((entry) => entry.task === "build")
      assert.deepEqual(
        build.map(({ scope, cwd, preview }) => ({ scope, cwd, preview })),
        [
          {
            scope: "service",
            cwd: "apps/nested/site",
            preview: "pnpm run build",
          },
          { scope: "workspace", cwd: ".", preview: "pnpm run build" },
        ]
      )
      assert.notEqual(build[0].id, build[1].id)
      assert.equal(local.commands.length, 3)
      assert.ok(
        !local.files.some((entry) => entry.path === "apps/nested/package.json")
      )
      const excluded = await scanTarget(
        projectId,
        serviceId,
        targetFor(root, path.join(root, "apps/excluded"))
      )
      assert.equal(excluded.packageManagers[0].status, "assumed")
      const inherited = await scanTarget(
        projectId,
        serviceId,
        targetFor(root, path.join(root, "apps/inherited"))
      )
      assert.equal(inherited.packageManagers[0].manager, "pnpm")
      assert.equal(
        inherited.commands.find((item) => item.task === "build")?.scope,
        "workspace"
      )
      assert.ok(inherited.files.every((file) => file.scope === "workspace"))
      const outside = await scanTarget(
        projectId,
        serviceId,
        targetFor(root, path.join(root, "services/worker/sub"))
      )
      assert.equal(outside.status, "unknown")
      assert.equal(outside.commands.length, 1)
    }
  )
})

test("conflicts suppress invocations and malformed manifests preserve safe evidence", async () => {
  await fixture(
    {
      "package.json":
        '{"packageManager":"bun@1.2.3","scripts":{"dev":"run"},"dependencies":{"hono":"^4"}}',
      "package-lock.json": "",
      "yarn.lock": "",
      "composer.json": "{",
    },
    async (root) => {
      const result = await scanTarget(projectId, serviceId, targetFor(root))
      assert.equal(result.status, "partial")
      assert.equal(result.packageManagers[0].status, "ambiguous")
      assert.equal(result.packageManagers[0].evidence.length, 3)
      assert.equal(
        result.commands.find((item) => item.name === "dev")?.invocation,
        null
      )
      assert.ok(hasTech(result, "Hono"))
      assert.ok(
        result.files.some(
          (item) => item.path === "composer.json" && item.status === "malformed"
        )
      )
    }
  )
})

const ecosystems: {
  files: Record<string, string>
  tech: string[]
  commands: string[]
  forbidden: string[]
}[] = [
  {
    files: {
      "pubspec.yaml":
        "name: demo\nversion: 1.0.0\nenvironment:\n  sdk: '>=3.4.0 <4.0.0'\ndependencies:\n  flutter:\n    sdk: flutter\n  dio: ^5.0.0\n",
    },
    tech: ["Dart", "Flutter", "Dio"],
    commands: ["flutter analyze", "flutter test"],
    forbidden: ["flutter build apk"],
  },
  {
    files: {
      "pubspec.yaml": "name: dart_only\ndev_dependencies:\n  test: ^1.0.0\n",
    },
    tech: ["Dart"],
    commands: ["dart pub get", "dart test"],
    forbidden: ["flutter test"],
  },
  {
    files: {
      "pyproject.toml":
        '[project]\nname = "example"\nrequires-python = ">=3.12"\ndependencies = ["FastAPI>=0.110", "Flask"]\n[project.scripts]\nserve = "app:main"\n[tool.uv]\n',
      Pipfile: '[packages]\ndjango = "*"\n',
      "uv.lock": "",
    },
    tech: ["Python", "FastAPI", "Flask", "Django", "uv", "Pipenv"],
    commands: ["serve"],
    forbidden: ["uvicorn main:app"],
  },
  {
    files: {
      "pom.xml": '<!DOCTYPE project SYSTEM "file:///outside"><project/>',
      "build.gradle.kts": "never evaluated",
      "gradlew.bat": "",
    },
    tech: ["Maven", "Gradle", "Kotlin DSL"],
    commands: [],
    forbidden: [],
  },
  {
    files: {
      "go.mod":
        "module example.test/app\ngo 1.25.0\nrequire (\n github.com/gin-gonic/gin v1.10.0\n github.com/gofiber/fiber/v2 v2.1.0\n)\n",
    },
    tech: ["Go", "Gin", "Fiber"],
    commands: ["go build ./...", "go test ./..."],
    forbidden: ["go run ."],
  },
  {
    files: {
      "Cargo.toml":
        '[package]\nname = "example"\nversion = "1.0.0"\n[dependencies]\naxum = "0.8"\n',
      "rust-toolchain.toml": '[toolchain]\nchannel = "stable"\n',
      "src/main.rs": "SOURCE_CONTENT_MUST_NOT_LEAK",
    },
    tech: ["Rust", "Cargo", "Axum"],
    commands: ["cargo check", "cargo run"],
    forbidden: [],
  },
  {
    files: {
      "global.json": '{"sdk":{"version":"9.0.100"}}',
      "App.csproj": '<Project Sdk="Microsoft.NET.Sdk.Web"/>',
    },
    tech: [".NET SDK", ".NET", "C#"],
    commands: ["dotnet build ./App.csproj"],
    forbidden: [],
  },
  {
    files: {
      "composer.json":
        '{"name":"app/example","require":{"php":"^8.4","laravel/framework":"^12"},"scripts":{"test":["command"]}}',
    },
    tech: ["PHP", "Composer", "Laravel"],
    commands: ["test", "composer validate"],
    forbidden: [],
  },
  {
    files: {
      Dockerfile: "FROM anything",
      "compose.yaml":
        "services:\n  web:\n    image: private\n    environment:\n      TEST_SECRET: NEVER_DISCLOSE\ninclude:\n  - https://example.test/compose.yaml\n",
    },
    tech: ["Docker", "Docker Compose"],
    commands: [],
    forbidden: ["docker compose up"],
  },
]

for (const { files, tech, commands, forbidden } of ecosystems) {
  test("detects fixture for " + tech.join(", "), async () => {
    await fixture(files, async (root) => {
      const result = await scanTarget(projectId, serviceId, targetFor(root))
      for (const name of tech)
        assert.ok(hasTech(result, name), name + " missing")
      for (const command of commands)
        assert.ok(result.commands.some((entry) => entry.name === command))
      for (const command of forbidden)
        assert.ok(!result.commands.some((entry) => entry.name === command))
      const json = JSON.stringify(result)
      if (files["compose.yaml"]) {
        assert.deepEqual(result.composeServices, [
          { name: "web", source: "compose.yaml" },
        ])
      }
      assert.ok(
        !/SOURCE_CONTENT_MUST_NOT_LEAK|NEVER_DISCLOSE|https:|file:/.test(json)
      )
      for (const xml of result.files.filter((file) =>
        /\.(xml|csproj)$/.test(file.path)
      ))
        assert.equal(xml.status, "presence")
    })
  })
}

test("rejects unsafe links, blocked directories, oversized files, deep JSON and YAML aliases", async () => {
  await fixture(
    {
      "service/pubspec.yaml":
        "root: &anchor\n  sample: value\nalias: *anchor\n",
      "service/composer.json": " ".repeat(MAX_MANIFEST_BYTES + 1),
      "service/global.json":
        '{"sdk":' + "[".repeat(45) + "{}" + "]".repeat(45) + "}",
      "external/package.json": '{"scripts":{"rogue":"irrelevant"}}',
      "service/node_modules/nested/package.json": "{}",
    },
    async (root) => {
      const service = path.join(root, "service")
      const external = path.join(root, "external")
      const testRoot = path.join(root, "service")
      await symlink(external, path.join(service, "shadow"), "junction")
      const externalManifest = path.join(external, "package.json")
      const linkedManifest = path.join(service, "package.json")
      try {
        await symlink(externalManifest, linkedManifest, "file")
      } catch (error) {
        if (
          process.platform !== "win32" ||
          !["EPERM", "EACCES"].includes(
            (error as NodeJS.ErrnoException).code ?? ""
          )
        )
          throw error
        await link(externalManifest, linkedManifest)
      }
      const result = await scanTarget(projectId, serviceId, targetFor(testRoot))
      assert.equal(result.status, "partial")
      assert.ok(!result.commands.some((command) => command.task === "rogue"))
      assert.ok(
        result.files.some(
          (file) => file.path === "package.json" && file.status === "unreadable"
        )
      )
      assert.ok(
        result.warnings.some(
          (warning) => warning.code === "MANIFEST_SIZE_LIMIT"
        )
      )
      assert.ok(
        result.warnings.some(
          (warning) =>
            warning.source === "pubspec.yaml" &&
            warning.code === "MALFORMED_MANIFEST"
        )
      )
      assert.ok(
        result.warnings.some(
          (warning) =>
            warning.source === "global.json" &&
            warning.code === "MALFORMED_MANIFEST"
        )
      )
      await assert.rejects(
        scanTarget(
          projectId,
          serviceId,
          targetFor(root, path.join(service, "node_modules/nested"))
        )
      )
      await assert.rejects(
        scanTarget(projectId, serviceId, targetFor(testRoot, external))
      )
      await assert.rejects(
        scanTarget(
          projectId,
          serviceId,
          targetFor(testRoot, path.join(service, "shadow"))
        )
      )
    }
  )
})

test("caps detection contracts and handles large directories without choosing a random project", async () => {
  const scripts = Object.fromEntries(
    Array.from({ length: 150 }, (_, i) => ["task-" + i, "unused"])
  )
  const entries = Object.fromEntries(
    Array.from({ length: 260 }, (_, i) => ["unrelated-" + i, ""])
  )
  await fixture(
    {
      "package.json": JSON.stringify({ scripts }),
      "app.csproj": "",
      ...entries,
    },
    async (root) => {
      const result = await scanTarget(projectId, serviceId, targetFor(root))
      assert.ok(
        result.warnings.some(
          (warning) => warning.code === "DIRECTORY_ENTRY_LIMIT"
        )
      )
      assert.ok(
        result.warnings.some((warning) => warning.code === "COMMAND_LIMIT")
      )
      assert.ok(!hasTech(result, ".NET"))
      assert.ok(result.commands.length <= 96)
      assert.equal(
        discoveryResultSchema.safeParse({
          ...result,
          commands: Array(97).fill(result.commands[0]),
        }).success,
        false
      )
      assert.ok(
        Buffer.byteLength(JSON.stringify({ ok: true, data: result })) <=
          DISCOVERY_RESPONSE_BYTES
      )
    }
  )
})

test("coalesces and bounds active scans, supports independent cancellation, and expires blocked work", async () => {
  let releases: (() => void)[] = []
  let scans = 0
  const subject = new DiscoveryService(
    250,
    async () => {
      await new Promise<void>((resolve) => {
        releases.push(resolve)
      })
      return targetFor("unused")
    },
    async () => {
      scans++
      return {} as Awaited<ReturnType<typeof scanTarget>>
    }
  )
  const left = new AbortController()
  const right = new AbortController()
  const first = subject.discover(projectId, serviceId, left.signal)
  const second = subject.discover(projectId, serviceId, right.signal)
  const other = subject.discover(projectId, randomUUID(), right.signal)
  const third = subject.discover(projectId, randomUUID(), right.signal)
  const timeout = assert.rejects(third, { code: "SCAN_TIMEOUT" })
  await assert.rejects(
    subject.discoverDirectory(projectId, "C:\\Rejected", right.signal),
    { code: "SCAN_CAPACITY" }
  )
  assert.equal(releases.length, 3)
  left.abort()
  await assert.rejects(first, { code: "SCAN_CANCELLED" })
  releases[0]()
  releases[1]()
  await Promise.all([second, other])
  assert.equal(scans, 2)
  const keepAlive = setInterval(() => {}, 100)
  try {
    await timeout
  } finally {
    clearInterval(keepAlive)
    releases[2]()
    releases = []
  }
})

test("fixed gateway and authenticated daemon preserve identity and bound upstream payloads", async () => {
  await fixture(
    { "package.json": '{"name":"app","scripts":{"dev":"ignored"}}' },
    async (root) => {
      const env = {
        DAEMON_URL: "http://127.0.0.1:7701",
        DAEMON_AUTH_TOKEN: "x".repeat(43),
      }
      let lookups = 0
      const config = validateDaemonEnvironment(env)
      const discovery = new DiscoveryService(5_000, async (pid, sid) => {
        assert.equal(pid, projectId)
        assert.equal(sid, serviceId)
        lookups++
        return targetFor(root)
      })
      const daemon = createDaemonApp(config, { discovery })
      const route =
        "/projects/" + projectId + "/services/" + serviceId + "/discovery"
      const url = "http://localhost:7700/api" + route
      const request = (search = "") =>
        new Request(url + search, { headers: { Host: "localhost:7700" } })
      const operation = {
        kind: "service-discovery",
        projectId,
        serviceId,
      } as const
      const transport = (input: string | URL | Request, init?: RequestInit) =>
        Promise.resolve(daemon.fetch(new Request(input, init)))
      assert.equal(
        (
          await daemon.request(new URL(route, config.url), {
            headers: { Host: config.expectedHost },
          })
        ).status,
        401
      )
      assert.equal(
        (
          await handleServiceGateway(
            request("?path=C:\\hello"),
            operation,
            env,
            transport
          )
        ).status,
        400
      )
      assert.equal(lookups, 0)
      const direct = await daemon.request(new URL(route, config.url), {
        headers: {
          Host: config.expectedHost,
          Authorization: "Bearer " + config.authToken,
        },
      })
      assert.equal(
        direct.status,
        200,
        JSON.stringify(await direct.clone().json())
      )
      const response = await handleServiceGateway(
        request(),
        operation,
        env,
        transport
      )
      assert.equal(
        response.status,
        200,
        JSON.stringify(await response.clone().json())
      )
      assert.equal(response.headers.get("cache-control"), "no-store")
      assert.equal(
        discoveryResponseSchema.parse(await response.json()).data.serviceId,
        serviceId
      )
      assert.equal(lookups, 2)
      const mismatch = await scanTarget(
        randomUUID(),
        serviceId,
        targetFor(root)
      )
      assert.equal(
        (
          await handleServiceGateway(request(), operation, env, async () =>
            Response.json({ ok: true, data: mismatch })
          )
        ).status,
        502
      )
      assert.equal(
        (
          await handleServiceGateway(
            request(),
            operation,
            env,
            async () => new Response("a".repeat(DISCOVERY_RESPONSE_BYTES + 1))
          )
        ).status,
        502
      )
    }
  )
})
