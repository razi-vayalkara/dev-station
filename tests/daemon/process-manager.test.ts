import assert from "node:assert/strict"
import {
  access,
  copyFile,
  mkdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { basename, join } from "node:path"
import { createServer } from "node:net"
import { request as httpRequest, type ServerResponse } from "node:http"
import { serve } from "@hono/node-server"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { createTemporaryProjectDirectory } from "./project-fixture.ts"

import type { Service } from "../../lib/persistence/services.ts"
import type { ProjectRecord } from "../../lib/persistence/projects.ts"
import { NodeProcessAdapter } from "../../daemon/src/process/adapter.ts"
import { createChildEnvironment } from "../../daemon/src/process/environment.ts"
import { ProcessControlError } from "../../daemon/src/process/errors.ts"
import { resolveExecutable } from "../../daemon/src/process/executable.ts"
import {
  ProcessManager,
  type ProcessManagerDependencies,
} from "../../daemon/src/process/manager.ts"
import { PortManager } from "../../daemon/src/ports/manager.ts"
import { BoundedOutput } from "../../daemon/src/process/output.ts"
import { LogManager } from "../../daemon/src/logs/manager.ts"
import { createDaemonApp } from "../../daemon/src/app.ts"
import {
  inspectDirectory,
  inspectRegisteredProjectRoot,
} from "../../daemon/src/services/filesystem.ts"

const projectId = "11111111-1111-4111-8111-111111111111"
const serviceId = "22222222-2222-4222-8222-222222222222"

test(
  "a stalled Windows TCP log receiver is disconnected while the managed process and a healthy viewer progress",
  { timeout: 18_000 },
  async () => {
    const root = await createTemporaryProjectDirectory(
      "devstation-stalled-log-fixture-"
    )
    const trigger = join(root, "start")
    const program = [
      "const fs = require('node:fs'); let n = 0; const line = 'x'.repeat(12000) + '\\n';",
      "const timer = setInterval(() => {",
      "if (!fs.existsSync(process.argv[1]) || process.stdout.writableNeedDrain) return;",
      "for (let i = 0; i < 3; i++) {",
      "if (n++ >= 768) { clearInterval(timer); console.log('fixture-output-finished'); break; }",
      "if (!process.stdout.write(line)) break;",
      "}",
      "}, 5); setInterval(() => {}, 1000);",
    ].join(" ")
    const processes = manager(root, [
      service(root, { arguments: ["-e", program, trigger] }),
    ])
    const token = "s".repeat(43)
    const host = "127.0.0.1:7701"
    const app = createDaemonApp(
      {
        host: "127.0.0.1",
        port: 7701,
        authToken: token,
        url: new URL(`http://${host}`),
        expectedHost: host,
        requestTimeoutMs: 1_000,
        databaseTimeoutMs: 25,
      },
      { processManager: processes }
    )
    let stalledResponse: ServerResponse | undefined
    let port = 0
    const server = serve(
      {
        hostname: "127.0.0.1",
        port: 0,
        fetch(request, env) {
          if (
            request.headers.get("x-fixture-receiver") === "paused" &&
            "writableNeedDrain" in env.outgoing
          ) {
            stalledResponse = env.outgoing as ServerResponse
          }
          return app.fetch(request, env)
        },
      },
      (info) => {
        port = info.port
      }
    )
    const clients: ReturnType<typeof httpRequest>[] = []
    let healthyTail = ""
    let healthyFinished = false
    const connect = (pause: boolean) =>
      new Promise<void>((resolve, reject) => {
        const request = httpRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: `/projects/${projectId}/services/${serviceId}/logs/stream`,
            headers: {
              Host: host,
              Authorization: `Bearer ${token}`,
              "x-fixture-receiver": pause ? "paused" : "reading",
            },
          },
          (response) => {
            if (response.statusCode !== 200) {
              response.resume()
              reject(new Error("SSE establishment failed."))
              return
            }
            if (pause) response.pause()
            else
              response.on("data", (chunk: Buffer) => {
                const combined = healthyTail + chunk.toString("utf8")
                healthyFinished ||= combined.includes("fixture-output-finished")
                healthyTail = combined.slice(-32)
              })
            response.on("error", () => undefined)
            resolve()
          }
        )
        clients.push(request)
        request.on("error", reject)
        request.end()
      })
    try {
      await eventually(() => port !== 0)
      await processes.start(projectId, serviceId)
      await Promise.all([connect(true), connect(false)])
      assert.equal(processes.logs.subscriberCount(), 2)
      await writeFile(trigger, "")
      await eventually(() => stalledResponse?.writableNeedDrain === true, 8_000)
      await eventually(() => stalledResponse?.destroyed === true, 8_000)
      await eventually(() => healthyFinished, 8_000)
      assert.equal(
        (await processes.getRuntime(projectId, serviceId)).status,
        "RUNNING"
      )
      assert.equal(processes.logs.subscriberCount(), 1)
      assert.equal(
        (await processes.stop(projectId, serviceId)).status,
        "STOPPED"
      )
    } finally {
      for (const client of clients) client.destroy()
      if ("closeAllConnections" in server) server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      try {
        await processes.shutdown()
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  }
)

function service(root: string, overrides: Partial<Service> = {}): Service {
  return {
    id: serviceId,
    projectId,
    name: "fixture",
    category: "CUSTOM",
    workingDirectory: root,
    executable: "node",
    arguments: ["-e", "setInterval(() => {}, 1000)"],
    configuredPort: null,
    portStrategy: "MONITOR_ONLY",
    portEnvironmentVariable: null,
    portArguments: [],
    developmentRevision: 0,
    testingRevision: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

function project(root: string): ProjectRecord {
  return {
    id: projectId,
    name: "fixture",
    description: null,
    rootPath: root,
    createdAt: new Date(),
    updatedAt: new Date(),
    _count: { services: 1 },
  }
}

function manager(
  root: string,
  services: Service[],
  environment: NodeJS.ProcessEnv = process.env,
  realResolver = false,
  logManager?: LogManager,
  loadEnvironment?: (
    projectId: string,
    serviceId: string,
    profile: "DEVELOPMENT" | "TESTING"
  ) => Promise<Record<string, string>>
) {
  return new ProcessManager({
    getProject: async (id) => (id === projectId ? project(root) : null),
    getService: async (project, id) => {
      const found = services.find(
        (item) => item.projectId === project && item.id === id
      )
      if (!found)
        throw new ProcessControlError("SERVICE_NOT_FOUND", "Service not found.")
      return found
    },
    listServices: async (id) => {
      if (id !== projectId)
        throw new ProcessControlError("PROJECT_NOT_FOUND", "Project not found.")
      return services
    },
    resolveExecutable: realResolver
      ? resolveExecutable
      : async (requested) => ({
          requested,
          resolvedPath: process.execPath,
          spawnPath: process.execPath,
          argumentPrefix: [],
          kind: "native" as const,
        }),
    protectedPorts: new Set(),
    environment,
    logManager,
    loadEnvironment,
  })
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen({ host: "127.0.0.1", port: 0 }, () => resolve())
  })
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  )
  return port
}

async function eventually(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 2_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline)
      throw new Error("Timed out waiting for process state.")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test(
  "actual managed child receives selected profile and restart reloads the running profile",
  { timeout: 15_000 },
  async () => {
    const root = await createTemporaryProjectDirectory(
      "devstation-env-fixture-"
    )
    const program =
      "setInterval(() => console.log(process.env.DEVSTATION_TEST_PROFILE + ':' + process.env.FIXTURE_MARKER), 60)"
    const configured = service(root, { arguments: ["-e", program] })
    const values = { DEVELOPMENT: "first", TESTING: "second" }
    const processes = manager(
      root,
      [configured],
      process.env,
      false,
      undefined,
      async (_project, _service, profile) => ({
        DEVSTATION_TEST_PROFILE: profile.toLowerCase(),
        FIXTURE_MARKER: values[profile],
      })
    )
    try {
      const development = await processes.start(
        projectId,
        serviceId,
        "DEVELOPMENT"
      )
      assert.equal(development.launchEnvironment, "DEVELOPMENT")
      await eventually(
        () =>
          processes.registry
            .get(serviceId)
            ?.output.text()
            .includes("development:first") ?? false
      )
      values.DEVELOPMENT = "changed"
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(
        processes.registry
          .get(serviceId)
          ?.output.text()
          .includes("development:changed"),
        false
      )
      const restarted = await processes.restart(projectId, serviceId)
      assert.equal(restarted.launchEnvironment, "DEVELOPMENT")
      await eventually(
        () =>
          processes.registry
            .get(serviceId)
            ?.output.text()
            .includes("development:changed") ?? false
      )
      await processes.stop(projectId, serviceId)
      const testing = await processes.start(projectId, serviceId, "TESTING")
      assert.equal(testing.launchEnvironment, "TESTING")
      await eventually(
        () =>
          processes.registry
            .get(serviceId)
            ?.output.text()
            .includes("testing:second") ?? false
      )
      await processes.stop(projectId, serviceId)
    } finally {
      await processes.shutdown()
      await rm(root, { recursive: true, force: true })
    }
  }
)

function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true
    throw error
  }
}

const listenerSource =
  "require('http').createServer((_,res)=>res.end(String(process.pid))).listen(Number(process.argv[1]),'127.0.0.1')"
const rootSource =
  "require('child_process').spawn(process.execPath,['-e',process.argv[1],process.argv[2]],{detached:true,windowsHide:true,stdio:'ignore'}).unref()"

async function listenerPid(port: number): Promise<number> {
  let pid = 0
  await eventually(async () => {
    try {
      pid = Number(
        await (
          await fetch(`http://127.0.0.1:${port}`, {
            signal: AbortSignal.timeout(250),
          })
        ).text()
      )
      return pid > 0
    } catch {
      return false
    }
  }, 5_000)
  return pid
}

async function assertListenerGone(port: number, pid: number) {
  await eventually(() => processGone(pid), 5_000)
  await assert.rejects(
    fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(500) })
  )
}

test("canonical project fixtures launch under an aliased Windows temp ancestor", async () => {
  const fixture = await createTemporaryProjectDirectory(
    "devstation-project-alias-"
  )
  const target = join(fixture, "Profile with spaces")
  const alias = join(fixture, "profile-alias")
  const temp = join(target, "Temp")
  let processes: ProcessManager | undefined
  try {
    await mkdir(temp, { recursive: true })
    await symlink(target, alias, "junction")
    const requestedParent = join(alias, "Temp")
    const root = await createTemporaryProjectDirectory(
      "Project \u65E5\u672C\u8A9E ",
      requestedParent
    )
    const requestedRoot = join(requestedParent, basename(root))
    assert.notEqual(requestedRoot, root)
    assert.equal((await inspectDirectory(requestedRoot)).displayPath, root)
    await assert.rejects(inspectRegisteredProjectRoot(requestedRoot), {
      code: "PROJECT_ROOT_CHANGED",
    })
    assert.equal(await inspectRegisteredProjectRoot(root), root)
    await inspectRegisteredProjectRoot(root.toLowerCase().replaceAll("\\", "/"))

    processes = manager(root, [service(root)])
    assert.equal(
      (await processes.start(projectId, serviceId)).status,
      "RUNNING"
    )
    assert.equal((await processes.stop(projectId, serviceId)).status, "STOPPED")
  } finally {
    await processes?.shutdown()
    await rm(fixture, { recursive: true, force: true })
  }
})

test("a live descendant remains owned after root exit and across restart", async () => {
  const root = await createTemporaryProjectDirectory("devstation-job-root-")
  const port = await freePort()
  const loggingRoot = rootSource.replace(
    "stdio:'ignore'",
    "stdio:['ignore','inherit','inherit']"
  )
  const loggingListener = listenerSource.replace(
    "(_,res)=>res.end(String(process.pid))",
    "(_,res)=>{console.log('descendant '+process.pid);res.end(String(process.pid))}"
  )
  const configured = service(root, {
    arguments: ["-e", loggingRoot, loggingListener, String(port)],
    configuredPort: port,
  })
  const processes = manager(root, [configured])
  const unmanaged = spawn(
    process.execPath,
    ["-e", "setInterval(()=>{},1000)"],
    { cwd: root, stdio: "ignore" }
  )
  try {
    const first = await processes.start(projectId, serviceId)
    const firstDescendant = await listenerPid(port)
    await eventually(
      async () =>
        (await processes.getRuntime(projectId, serviceId)).pid === null
    )
    assert.equal(
      (await processes.getRuntime(projectId, serviceId)).status,
      "RUNNING"
    )
    assert.equal((await processes.getRuntime(projectId, serviceId)).exitCode, 0)
    const before = processes.logs.snapshot(projectId, serviceId).execution!
      .latestSequence
    assert.equal(await listenerPid(port), firstDescendant)
    await eventually(() => {
      const execution = processes.logs.snapshot(projectId, serviceId).execution
      return (
        execution?.executionId === first.executionId &&
        execution?.completedAt === null &&
        execution.records.some(
          (record) =>
            record.sequence > before &&
            record.source === "stdout" &&
            record.text === `descendant ${firstDescendant}\n`
        )
      )
    })
    await assert.rejects(processes.start(projectId, serviceId), {
      code: "SERVICE_ALREADY_RUNNING",
    })
    await assert.rejects(
      processes.withConfigurationMutation(
        projectId,
        serviceId,
        async () => undefined
      ),
      { code: "ACTIVE_SERVICE_CONFIGURATION_LOCKED" }
    )
    const ports =
      process.platform === "win32" ? new PortManager(processes) : undefined
    const oldOwner = (await ports?.inspect(port))?.listeners.find(
      (item) => item.process.pid === firstDescendant
    )
    const selected = (await ports?.developmentInventory())?.listeners.find(
      (item) => item.pid === firstDescendant && item.port === port
    )
    if (ports) {
      assert.equal(selected?.ownership.kind, "MANAGED")
      assert.equal(
        selected?.ownership.kind === "MANAGED" &&
          selected.ownership.executionId,
        first.executionId
      )
      assert.equal(
        selected?.ownership.kind === "MANAGED" &&
          selected.ownership.capturedLogs,
        true
      )
      assert.equal(oldOwner?.ownership.executionId, first.executionId)
      assert.ok(oldOwner?.termination.confirmationId)
    }
    const replacement = await processes.restart(projectId, serviceId)
    assert.notEqual(replacement.executionId, first.executionId)
    assert.ok(processGone(firstDescendant))
    const secondDescendant = await listenerPid(port)
    await eventually(
      async () =>
        (await processes.getRuntime(projectId, serviceId)).pid === null
    )
    if (ports) {
      await assert.rejects(
        ports.terminate(oldOwner!.termination.confirmationId!),
        { code: "PROCESS_CHANGED" }
      )
      const current = (await ports.inspect(port)).listeners.find(
        (item) => item.process.pid === secondDescendant
      )
      assert.equal(current?.ownership.executionId, replacement.executionId)
      const projected = (await ports.developmentInventory()).listeners.filter(
        (item) => item.port === port
      )
      assert.equal(projected.length, 1)
      assert.equal(projected[0].pid, secondDescendant)
      assert.notEqual(projected[0].id, selected?.id)
      assert.ok(
        processes.logs
          .snapshot(projectId, serviceId, first.executionId!)
          .execution?.records.some(
            (record) =>
              record.source === "stdout" &&
              record.text === `descendant ${firstDescendant}\n`
          )
      )
      assert.ok(current?.termination.confirmationId)
      const stopped = await ports.terminate(current.termination.confirmationId)
      assert.equal(stopped.processTerminated, true)
    }
    assert.equal((await processes.stop(projectId, serviceId)).status, "STOPPED")
    await assertListenerGone(port, secondDescendant)
    assert.equal((await processes.stop(projectId, serviceId)).status, "STOPPED")
    assert.equal(unmanaged.exitCode, null)
    assert.ok(unmanaged.pid && !processGone(unmanaged.pid))
  } finally {
    unmanaged.kill()
    if (unmanaged.exitCode === null && unmanaged.signalCode === null)
      await new Promise<void>((resolve) =>
        unmanaged.once("close", () => resolve())
      )
    try {
      await processes.shutdown()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test("forced supervisor death closes the job and releases a descendant listener", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-job-supervisor-"
  )
  const port = await freePort()
  const executable = fileURLToPath(
    new URL(
      "../../dist/daemon/windows/DevStation.JobSupervisor.exe",
      import.meta.url
    )
  )
  const helper = spawn(
    executable,
    [process.execPath, "-e", rootSource, listenerSource, String(port)],
    {
      cwd: root,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    }
  )
  let protocol = ""
  helper.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    protocol += chunk
  })
  const closed = new Promise<void>((resolve) =>
    helper.once("close", () => resolve())
  )
  try {
    const pid = await listenerPid(port)
    await eventually(() => /S \d+\r?\nR 0\r?\n/.test(protocol))
    assert.equal(helper.kill(), true)
    await closed
    await assertListenerGone(port, pid)
  } finally {
    if (helper.exitCode === null && helper.signalCode === null) helper.kill()
    await closed
    await rm(root, { recursive: true, force: true })
  }
})

test("CreateProcess rejection produces a startup failure with no owned execution", async () => {
  const root = await createTemporaryProjectDirectory("devstation-job-invalid-")
  try {
    const executable = join(root, "bad-image.exe")
    await writeFile(executable, "not a PE image")
    const processes = manager(
      root,
      [service(root, { executable })],
      process.env,
      true
    )
    await assert.rejects(processes.start(projectId, serviceId), {
      code: "PROCESS_START_FAILED",
    })
    const runtime = await processes.getRuntime(projectId, serviceId)
    assert.equal(runtime.status, "FAILED")
    assert.equal(runtime.pid, null)
    assert.equal(processes.registry.get(serviceId)?.child, null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const restrictedJobSource = String.raw`
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

// Isolated Windows probe. The outer job can hold only this probe and the
// supervisor, so Windows must reject creation of the service within it.
internal static class RestrictedJob
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Limits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateJobObjectW(IntPtr security, string name);
    [DllImport("kernel32.dll")]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int type, ref Limits limits, int size);
    [DllImport("kernel32.dll")]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);

    public static int Main(string[] arguments)
    {
        using (var job = CreateJobObjectW(IntPtr.Zero, null))
        using (var self = Process.GetCurrentProcess())
        {
            var limits = new Limits { Flags = 8, ActiveProcessLimit = 2 };
            if (job.IsInvalid || !SetInformationJobObject(job, 2, ref limits, Marshal.SizeOf(typeof(Limits))) ||
                !AssignProcessToJobObject(job, self.Handle)) return 2;

            var start = new ProcessStartInfo(arguments[0], "\"" + arguments[1] + "\" -e \"process.exit(0)\"")
            {
                UseShellExecute = false, RedirectStandardInput = true,
                RedirectStandardOutput = true, CreateNoWindow = true,
            };
            using (var supervisor = Process.Start(start))
            {
                if (!supervisor.WaitForExit(5000))
                {
                    supervisor.Kill();
                    supervisor.WaitForExit();
                    return 3;
                }
                Console.Write(supervisor.StandardOutput.ReadToEnd());
                return supervisor.ExitCode == 1 ? 0 : 4;
            }
        }
    }
}
`

test("an outer Windows job refusing another member fails closed at native startup", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-job-restricted-"
  )
  try {
    const compiler = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "Microsoft.NET",
      "Framework64",
      "v4.0.30319",
      "csc.exe"
    )
    const fixture = join(root, "RestrictedJob.cs")
    await writeFile(fixture, restrictedJobSource)
    const executable = join(root, "RestrictedJob.exe")
    const built = spawnSync(
      compiler,
      ["/nologo", "/platform:x64", `/out:${executable}`, fixture],
      { cwd: root, encoding: "utf8", windowsHide: true, timeout: 5_000 }
    )
    assert.equal(built.status, 0, built.error?.message ?? built.stdout)
    const supervisor = fileURLToPath(
      new URL(
        "../../dist/daemon/windows/DevStation.JobSupervisor.exe",
        import.meta.url
      )
    )
    const result = spawnSync(executable, [supervisor, process.execPath], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      timeout: 8_000,
    })
    assert.equal(result.status, 0, result.error?.message ?? result.stdout)
    assert.match(result.stdout.trim(), /^F \d+$/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("the supervisor preserves empty, quoted, Unicode and trailing slash arguments on both output channels", async () => {
  const root = await createTemporaryProjectDirectory("devstation-job-argv-")
  const values = ["", "a b", 'a"b', "日本語", "C:\\test dir\\", "&|<>^%!"]
  const program =
    "console.log(JSON.stringify(process.argv.slice(1)));console.error('fixture-stderr');setInterval(()=>{},1000)"
  const processes = manager(root, [
    service(root, { arguments: ["-e", program, ...values] }),
  ])
  try {
    await processes.start(projectId, serviceId)
    await eventually(() => {
      const output = processes.registry.get(serviceId)?.output.text() ?? ""
      return (
        output.includes(JSON.stringify(values)) &&
        output.includes("fixture-stderr")
      )
    })
  } finally {
    try {
      await processes.shutdown()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test("actual Windows execution retains distinct stdout and stderr and streams later output", async () => {
  const root = await createTemporaryProjectDirectory("devstation-job-logs-")
  const program =
    "console.log('stdout 🧪');console.error('stderr <script>');setTimeout(()=>console.log('later output'),600);setInterval(()=>{},1000)"
  const processes = manager(root, [
    service(root, { arguments: ["-e", program] }),
  ])
  try {
    const runtime = await processes.start(projectId, serviceId)
    await eventually(() => {
      const records =
        processes.logs.snapshot(projectId, serviceId).execution?.records ?? []
      return (
        records.some(
          (record) =>
            record.source === "stdout" && record.text === "stdout 🧪\n"
        ) &&
        records.some(
          (record) =>
            record.source === "stderr" && record.text === "stderr <script>\n"
        )
      )
    })
    const snapshot = processes.logs.snapshot(projectId, serviceId)
    assert.equal(snapshot.execution?.executionId, runtime.executionId)
    const cursor = `${snapshot.daemonInstanceId}.${runtime.executionId}.${snapshot.execution!.latestSequence}`
    const subscription = processes.logs.subscribe(projectId, serviceId, cursor)
    const iterator = subscription[Symbol.asyncIterator]()
    assert.equal((await iterator.next()).value?.type, "metadata")
    const live = await Promise.race([
      iterator.next(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("Timed out waiting for live log output.")),
          2_000
        )
      ),
    ])
    assert.equal(live.value?.type, "record")
    if (live.value?.type === "record")
      assert.equal(live.value.record.text, "later output\n")
    subscription.close()
    await processes.stop(projectId, serviceId)
    const completed = processes.logs.snapshot(projectId, serviceId).execution
    assert.ok(completed?.completedAt)
    assert.ok(
      completed?.records.some(
        (record) => record.source === "system" && /stopped/i.test(record.text)
      )
    )
  } finally {
    await processes.shutdown().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test("child environments filter daemon secrets and replace Windows keys case-insensitively", () => {
  const environment = createChildEnvironment(
    {
      NODE_ENV: "test",
      Path: "fixture",
      DATABASE_URL: "secret",
      DAEMON_AUTH_TOKEN: "secret",
      DEVSTATION_ENV_ENCRYPTION_KEY: "secret",
      Port: "1",
    },
    { name: "PORT", value: 4100 },
    "win32"
  )
  assert.equal(environment.Path, "fixture")
  assert.equal(environment.DATABASE_URL, undefined)
  assert.equal(environment.DAEMON_AUTH_TOKEN, undefined)
  assert.equal(environment.DEVSTATION_ENV_ENCRYPTION_KEY, undefined)
  assert.equal(environment.Port, undefined)
  assert.equal(environment.PORT, "4100")
})

test("Windows fixture output remains live under retention pressure and history stays bounded across executions", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-job-log-pressure-"
  )
  const logs = new LogManager({
    limits: {
      maxExecutionRecords: 8,
      maxCompletedContexts: 2,
      maxAggregateRecords: 20,
    },
  })
  const services = Array.from({ length: 4 }, (_, index) =>
    service(root, {
      id: `22222222-2222-4222-8222-22222222222${index}`,
      arguments: [
        "-e",
        "for(let i=0;i<100;i++) console.log('fixture '+i);setInterval(()=>{},1000)",
      ],
    })
  )
  const processes = manager(root, services, process.env, false, logs)
  try {
    for (const configured of services) {
      const runtime = await processes.start(projectId, configured.id)
      await eventually(
        () =>
          logs.snapshot(projectId, configured.id).execution?.latestSequence ===
          101
      )
      const subscriber = logs.subscribe(projectId, configured.id)
      try {
        const reader = subscriber[Symbol.asyncIterator]()
        assert.equal((await reader.next()).value?.type, "metadata")
        assert.deepEqual((await reader.next()).value, {
          type: "gap",
          executionId: runtime.executionId,
          requestedSequence: 0,
          earliestSequence: 94,
        })
      } finally {
        subscriber.close()
      }
      assert.equal(
        (await processes.getRuntime(projectId, configured.id)).status,
        "RUNNING"
      )
      await processes.stop(projectId, configured.id)
    }
    assert.deepEqual(logs.resourceCounts(), {
      active: 0,
      completed: 2,
      services: 2,
      records: 16,
      decoders: 0,
    })
  } finally {
    try {
      await processes.shutdown()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test("bounded process output retains only a finite tail", () => {
  const output = new BoundedOutput(8)
  output.append("123456")
  output.append("7890")
  assert.equal(Buffer.byteLength(output.text()) <= 8, true)
  assert.equal(output.text().endsWith("7890"), true)
})

test("resolves the current Node executable by absolute path", async () => {
  const resolved = await resolveExecutable(process.execPath)
  assert.equal(resolved.kind, "native")
  assert.equal(resolved.spawnPath.toLowerCase().endsWith("node.exe"), true)
})

test("resolves an absolute executable path containing spaces and Unicode", async () => {
  const root = await createTemporaryProjectDirectory("devstation-executable-")
  try {
    const directory = join(root, "Tools 日本語")
    await mkdir(directory)
    const executable = join(directory, "node copy.exe")
    await copyFile(process.execPath, executable)
    const resolved = await resolveExecutable(executable)
    assert.equal(resolved.kind, "native")
    assert.match(resolved.spawnPath, /Tools 日本語/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("rejects unsupported command wrappers without invoking a shell", async () => {
  const root = await createTemporaryProjectDirectory("devstation-wrapper-")
  try {
    const wrapper = join(root, "unsafe.cmd")
    await writeFile(wrapper, "@echo off\r\n")
    await assert.rejects(
      () => resolveExecutable(wrapper),
      (error: unknown) =>
        error instanceof ProcessControlError &&
        error.code === "UNSUPPORTED_EXECUTABLE"
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("translates the installed npm wrapper to Node without enabling a shell", async () => {
  const resolved = await resolveExecutable("npm")
  assert.equal(resolved.kind, "node-wrapper")
  assert.equal(resolved.spawnPath.toLowerCase().endsWith("node.exe"), true)
  assert.equal(
    resolved.argumentPrefix[0]?.toLowerCase().endsWith("npm-cli.js"),
    true
  )
})

test("launches and stops a real fixture through the translated npm wrapper", async () => {
  const root = await createTemporaryProjectDirectory("devstation-npm-")
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      private: true,
      scripts: { fixture: 'node -e "setInterval(()=>{},1000)"' },
    })
  )
  const configured = service(root, {
    executable: "npm",
    arguments: ["run", "fixture"],
  })
  const processes = manager(root, [configured], process.env, true)
  try {
    const runtime = await processes.start(projectId, serviceId)
    assert.equal(runtime.status, "RUNNING")
    await eventually(
      () =>
        processes.registry
          .get(serviceId)
          ?.output.text()
          .includes("> fixture") ?? false
    )
    assert.equal((await processes.stop(projectId, serviceId)).status, "STOPPED")
  } finally {
    await processes.shutdown().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test("launches real HTTP fixtures with environment and command-argument ports", async () => {
  const root = await createTemporaryProjectDirectory("devstation-http-")
  for (const strategy of [
    "ENVIRONMENT_VARIABLE",
    "COMMAND_ARGUMENT",
  ] as const) {
    const port = await freePort()
    const script =
      strategy === "ENVIRONMENT_VARIABLE"
        ? "require('node:http').createServer((q,r)=>r.end('ok')).listen(Number(process.env.TEST_PORT));setInterval(()=>{},1000)"
        : "require('node:http').createServer((q,r)=>r.end('ok')).listen(Number(process.argv[1]));setInterval(()=>{},1000)"
    const configured = service(root, {
      arguments: ["-e", script],
      configuredPort: port,
      portStrategy: strategy,
      portEnvironmentVariable:
        strategy === "ENVIRONMENT_VARIABLE" ? "TEST_PORT" : null,
      portArguments: strategy === "COMMAND_ARGUMENT" ? ["{{port}}"] : [],
    })
    const processes = manager(root, [configured])
    try {
      const started = await processes.start(projectId, serviceId)
      await eventually(async () => {
        try {
          return (
            (await fetch(`http://127.0.0.1:${port}`, {
              signal: AbortSignal.timeout(250),
            }).then((response) => response.text())) === "ok"
          )
        } catch {
          return false
        }
      })
      if (process.platform === "win32") {
        const ports = new PortManager(processes)
        const projected = (await ports.developmentInventory()).listeners.find(
          (item) => item.port === port
        )
        assert.equal(projected?.pid, started.pid)
        assert.equal(projected?.ownership.kind, "MANAGED")
        assert.equal(
          projected?.ownership.kind === "MANAGED" &&
            projected.ownership.executionId,
          started.executionId
        )
      }
      await processes.stop(projectId, serviceId)
      await assert.rejects(() =>
        fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(500) })
      )
    } finally {
      await processes.shutdown().catch(() => undefined)
    }
  }
  await rm(root, { recursive: true, force: true })
})

test("injects configured ports and strips secrets only in the child environment", async () => {
  const root = await createTemporaryProjectDirectory("devstation-environment-")
  const port = await freePort()
  const configured = service(root, {
    arguments: [
      "-e",
      "console.log(JSON.stringify({port:process.env.TEST_PORT,secret:process.env.DATABASE_URL??null,safe:process.env.SAFE_VALUE}));setInterval(()=>{},1000)",
    ],
    configuredPort: port,
    portStrategy: "ENVIRONMENT_VARIABLE",
    portEnvironmentVariable: "TEST_PORT",
  })
  const processes = manager(root, [configured], {
    ...process.env,
    DATABASE_URL: "must-not-leak",
    DAEMON_AUTH_TOKEN: "must-not-leak",
    SAFE_VALUE: "preserved",
  })
  try {
    await processes.start(projectId, serviceId)
    await eventually(
      () =>
        processes.registry
          .get(serviceId)
          ?.output.text()
          .includes(`\"port\":\"${port}\"`) ?? false
    )
    const output = processes.registry.get(serviceId)!.output.text()
    assert.match(output, /"secret":null/)
    assert.match(output, /"safe":"preserved"/)
    await processes.stop(projectId, serviceId)
  } finally {
    await processes.shutdown().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test("preserves structured command-port argument boundaries", async () => {
  const root = await createTemporaryProjectDirectory("devstation-arguments-")
  const port = await freePort()
  const configured = service(root, {
    arguments: [
      "-e",
      "console.log(JSON.stringify(process.argv.slice(1)));setInterval(()=>{},1000)",
      "value with spaces",
      "&not-a-command",
    ],
    configuredPort: port,
    portStrategy: "COMMAND_ARGUMENT",
    portArguments: ["--port", "{{port}}"],
  })
  const processes = manager(root, [configured])
  try {
    await processes.start(projectId, serviceId)
    await eventually(
      () =>
        processes.registry
          .get(serviceId)
          ?.output.text()
          .includes(String(port)) ?? false
    )
    assert.match(
      processes.registry.get(serviceId)!.output.text(),
      new RegExp(
        `\\[\"value with spaces\",\"&not-a-command\",\"--port\",\"${port}\"\\]`
      )
    )
    await processes.stop(projectId, serviceId)
  } finally {
    await processes.shutdown().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test("rejects an occupied configured port without terminating its external owner", async () => {
  const root = await createTemporaryProjectDirectory("devstation-port-")
  const server = createServer()
  await new Promise<void>((resolve) =>
    server.listen({ host: "127.0.0.1", port: 0 }, () => resolve())
  )
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  const configured = service(root, { configuredPort: port })
  const processes = manager(root, [configured])
  try {
    await assert.rejects(
      () => processes.start(projectId, serviceId),
      (error: unknown) =>
        error instanceof ProcessControlError && error.code === "PORT_CONFLICT"
    )
    assert.equal(server.listening, true)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

test("starts and stops an actual long-running Windows process", async () => {
  const root = await createTemporaryProjectDirectory("devstation-process-")
  const configured = service(root)
  const processes = manager(root, [configured])
  try {
    const running = await processes.start(projectId, serviceId)
    assert.equal(running.status, "RUNNING")
    assert.ok(running.pid)
    const stopped = await processes.stop(projectId, serviceId)
    assert.equal(stopped.status, "STOPPED")
    assert.equal(stopped.pid, null)
  } finally {
    await processes.shutdown().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test("stops the root and multiple descendants in a real owned job", async () => {
  const root = await createTemporaryProjectDirectory("devstation-tree-")
  const script =
    "const{spawn}=require('node:child_process');const pids=Array.from({length:2},()=>spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}).pid);console.log('DESCENDANTS='+pids.join(','));setInterval(()=>{},1000)"
  const processes = manager(root, [
    service(root, { arguments: ["-e", script] }),
  ])
  try {
    const started = await processes.start(projectId, serviceId)
    await eventually(() =>
      /DESCENDANTS=\d+,\d+/.test(
        processes.registry.get(serviceId)?.output.text() ?? ""
      )
    )
    const match = processes.registry
      .get(serviceId)!
      .output.text()
      .match(/DESCENDANTS=(\d+),(\d+)/)
    assert.ok(match)
    assert.ok(started.pid)
    const pids = [started.pid, Number(match[1]), Number(match[2])]
    assert.ok(pids.every((pid) => !processGone(pid)))
    await processes.stop(projectId, serviceId)
    await eventually(() => pids.every(processGone))
  } finally {
    await processes.shutdown().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test("prevents concurrent duplicate starts and locks active configuration", async () => {
  const root = await createTemporaryProjectDirectory("devstation-concurrency-")
  const processes = manager(root, [service(root)])
  try {
    const outcomes = await Promise.allSettled([
      processes.start(projectId, serviceId),
      processes.start(projectId, serviceId),
    ])
    assert.equal(
      outcomes.filter((item) => item.status === "fulfilled").length,
      1
    )
    const rejected = outcomes.find(
      (item): item is PromiseRejectedResult => item.status === "rejected"
    )
    assert.ok(rejected?.reason instanceof ProcessControlError)
    assert.equal(rejected.reason.code, "SERVICE_ALREADY_RUNNING")
    await assert.rejects(
      () =>
        processes.withConfigurationMutation(
          projectId,
          serviceId,
          async () => undefined
        ),
      (error: unknown) =>
        error instanceof ProcessControlError &&
        error.code === "ACTIVE_SERVICE_CONFIGURATION_LOCKED"
    )
  } finally {
    await processes.shutdown().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test("restart creates a fresh execution only after the previous process exits", async () => {
  const root = await createTemporaryProjectDirectory("devstation-restart-")
  const processes = manager(root, [service(root)])
  try {
    const first = await processes.start(projectId, serviceId)
    const previousChild = processes.registry.get(serviceId)!.child!
    const second = await processes.restart(projectId, serviceId)
    assert.equal(second.status, "RUNNING")
    assert.notEqual(second.executionId, first.executionId)
    assert.notEqual(second.pid, first.pid)
    previousChild.emit("error", new Error("stale execution event"))
    assert.equal(
      (await processes.getRuntime(projectId, serviceId)).executionId,
      second.executionId
    )
  } finally {
    await processes.shutdown().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test("project operations preserve partial failures", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-project-operation-"
  )
  const failedId = "33333333-3333-4333-8333-333333333333"
  const services = [
    service(root),
    service(root, { id: failedId, name: "missing", executable: "missing" }),
  ]
  const processes = new ProcessManager({
    getProject: async () => project(root),
    getService: async (_, id) => services.find((item) => item.id === id)!,
    listServices: async () => services,
    resolveExecutable: async (requested) => {
      if (requested === "missing")
        throw new ProcessControlError(
          "EXECUTABLE_NOT_FOUND",
          "Executable missing."
        )
      return {
        requested,
        resolvedPath: process.execPath,
        spawnPath: process.execPath,
        argumentPrefix: [],
        kind: "native",
      }
    },
    protectedPorts: new Set(),
  })
  try {
    const result = await processes.operateProject(projectId, "start")
    assert.equal(result.results.filter((item) => item.ok).length, 1)
    assert.equal(
      result.results.find((item) => !item.ok)?.error?.code,
      "EXECUTABLE_NOT_FOUND"
    )
    await processes.operateProject(projectId, "stop")
  } finally {
    await processes.shutdown().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test("concurrent services cannot reserve the same configured port", async () => {
  const root = await createTemporaryProjectDirectory("devstation-managed-port-")
  const configuredPort = await freePort()
  const otherId = "44444444-4444-4444-8444-444444444444"
  const processes = manager(root, [
    service(root, { configuredPort }),
    service(root, { id: otherId, configuredPort }),
  ])
  try {
    const result = await processes.operateProject(projectId, "start")
    assert.equal(result.summary.running, 1)
    assert.equal(
      result.results.find((item) => !item.ok)?.error?.code,
      "PORT_CONFLICT"
    )
  } finally {
    await processes.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

test("reports unknown when owned process-tree termination cannot be verified", async () => {
  const root = await createTemporaryProjectDirectory("devstation-unverified-")
  const fake = Object.assign(new EventEmitter(), {
    pid: 424242,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: () => false,
  }) as unknown as ChildProcess
  const processes = new ProcessManager({
    getProject: async () => project(root),
    getService: async () => service(root),
    listServices: async () => [service(root)],
    inspectDirectory: async () => ({
      displayPath: root,
      exists: true,
      accessible: true,
      supported: true,
      isDirectory: true,
      suggestedName: "fixture",
    }),
    resolveExecutable: async (requested) => ({
      requested,
      resolvedPath: process.execPath,
      spawnPath: process.execPath,
      argumentPrefix: [],
      kind: "native",
    }),
    adapter: {
      spawn: () => {
        queueMicrotask(() => fake.emit("spawn"))
        return fake
      },
      terminateTree: async () => false,
    },
    protectedPorts: new Set(),
    gracefulStopMs: 5,
    forcedStopMs: 5,
  })
  try {
    await processes.start(projectId, serviceId)
    await assert.rejects(
      () => processes.stop(projectId, serviceId),
      (error: unknown) =>
        error instanceof ProcessControlError &&
        error.code === "PROCESS_TERMINATION_UNVERIFIED"
    )
    assert.equal(
      (await processes.getRuntime(projectId, serviceId)).status,
      "UNKNOWN"
    )
    const generation = (await processes.getRuntime(projectId, serviceId))
      .executionId
    await assert.rejects(processes.restart(projectId, serviceId), {
      code: "PROCESS_TERMINATION_UNVERIFIED",
    })
    assert.equal(
      (await processes.getRuntime(projectId, serviceId)).executionId,
      generation
    )
  } finally {
    fake.emit("exit", 1, null)
    await rm(root, { recursive: true, force: true })
  }
})

test("shutdown waits for pending Windows ownership startup and termination", async () => {
  const root = "C:\\devstation-fixture"
  const child = Object.assign(new EventEmitter(), {
    pid: 414141,
    stdout: null,
    stderr: null,
    exitCode: null as number | null,
    signalCode: null,
  })
  let enteredSpawn!: () => void
  let enteredStop!: () => void
  const spawning = new Promise<void>((resolve) => {
    enteredSpawn = resolve
  })
  const terminating = new Promise<void>((resolve) => {
    enteredStop = resolve
  })
  const processes = new ProcessManager({
    getProject: async () => project(root),
    getService: async () => service(root),
    inspectDirectory: async () => ({
      displayPath: root,
      exists: true,
      accessible: true,
      supported: true,
      isDirectory: true,
      suggestedName: "fixture",
    }),
    resolveExecutable: async (requested) => ({
      requested,
      resolvedPath: process.execPath,
      spawnPath: process.execPath,
      argumentPrefix: [],
      kind: "native",
    }),
    adapter: {
      spawn: () => {
        enteredSpawn()
        return child
      },
      terminateTree: async (target) => {
        assert.equal(target, child)
        enteredStop()
        return true
      },
    },
  })
  const launch = processes.start(projectId, serviceId)
  await spawning
  const shutdown = processes.shutdown()
  let mutated = false
  const edit = processes.withConfigurationMutation(
    projectId,
    serviceId,
    async () => {
      mutated = true
    }
  )
  child.emit("spawn")
  await launch
  await terminating
  assert.equal(
    (await processes.getRuntime(projectId, serviceId)).status,
    "STOPPING"
  )
  assert.equal(mutated, false)
  child.exitCode = 1
  child.emit("exit", 1)
  await shutdown
  await edit
  assert.equal(mutated, true)
  assert.equal(
    (await processes.getRuntime(projectId, serviceId)).status,
    "STOPPED"
  )
})

test("records unexpected non-zero exits as failures", async () => {
  const root = await createTemporaryProjectDirectory("devstation-crash-")
  const configured = service(root, {
    arguments: ["-e", "setTimeout(() => process.exit(7), 30)"],
  })
  const processes = manager(root, [configured])
  try {
    await processes.start(projectId, serviceId)
    await eventually(
      () => processes.registry.get(serviceId)?.status === "FAILED"
    )
    const runtime = await processes.getRuntime(projectId, serviceId)
    assert.equal(runtime.status, "FAILED")
    assert.equal(runtime.exitCode, 7)
    assert.equal(runtime.terminationReason, "CRASHED")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("does not report an immediately exited process as running", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-immediate-exit-"
  )
  const processes = manager(root, [
    service(root, { arguments: ["-e", "process.exit(0)"] }),
  ])
  try {
    const result = await processes.start(projectId, serviceId)
    if (result.status === "RUNNING")
      await eventually(
        () => processes.registry.get(serviceId)?.status === "STOPPED"
      )
    assert.equal(
      (await processes.getRuntime(projectId, serviceId)).status,
      "STOPPED"
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("shutdown terminates owned processes and rejects new launches", async () => {
  const root = await createTemporaryProjectDirectory("devstation-shutdown-")
  const processes = manager(root, [service(root)])
  try {
    await processes.start(projectId, serviceId)
    await processes.shutdown()
    assert.equal(
      (await processes.getRuntime(projectId, serviceId)).status,
      "STOPPED"
    )
    await assert.rejects(
      () => processes.start(projectId, serviceId),
      (error: unknown) =>
        error instanceof ProcessControlError &&
        error.code === "DAEMON_SHUTTING_DOWN"
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const preparationCommand = (program: string, ...args: string[]) => ({
  executable: process.execPath,
  arguments: ["-e", program, ...args],
})

const holdPreparation = `
const fs = require('node:fs')
console.log('preparation-ready')
const timer = setInterval(() => {
  if (fs.existsSync(process.argv[1])) clearInterval(timer)
}, 20)
`

function pipelineManager(
  root: string,
  commands: ReturnType<typeof preparationCommand>[],
  overrides: Partial<Service> = {},
  dependencies: ProcessManagerDependencies = {}
) {
  const configured = {
    ...service(root, {
      arguments: [
        "-e",
        "console.log('main:' + process.env.FIXTURE_VALUE); setInterval(() => {}, 1000)",
      ],
      ...overrides,
    }),
    preCommands: commands,
  }
  return new ProcessManager({
    getProject: async () => project(root),
    getService: async () => configured,
    listServices: async () => [configured],
    ...dependencies,
  })
}

function pipelineOutput(processes: ProcessManager, executionId?: string) {
  return (
    processes.logs
      .snapshot(projectId, serviceId, executionId)
      .execution?.records.filter(({ source }) => source !== "system")
      .map(({ text }) => text)
      .join("") ?? ""
  )
}

test("preparation streams ordered Windows output and snapshots the profile across all jobs and restart", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-preparation-order-"
  )
  const release = join(root, "release")
  const args = ["a b", "", 'quoted "value"', "λ", "trailing\\", "{{port}}"]
  const program =
    "console.log(JSON.stringify(process.argv.slice(1))); console.error(process.env.FIXTURE_VALUE); process.stdout.write(Buffer.from([0xe2,0x82]))"
  const second =
    "process.stdout.write(Buffer.from([0xac,0x0a])); console.log('second:' + process.env.FIXTURE_VALUE)"
  let profileValue = "before"
  let loads = 0
  const processes = pipelineManager(
    root,
    [
      preparationCommand(
        rootSource.replace(
          "stdio:'ignore'",
          "stdio:['ignore','inherit','inherit']"
        ),
        holdPreparation,
        release
      ),
      preparationCommand(program, ...args),
      preparationCommand(second),
    ],
    {},
    {
      loadEnvironment: async (_project, _service, profile) => {
        assert.equal(profile, "TESTING")
        loads++
        return { FIXTURE_VALUE: profileValue }
      },
    }
  )
  const startAt = performance.now()
  try {
    const admitted = await processes.start(projectId, serviceId, "TESTING")
    assert.equal(admitted.status, "PREPARING")
    assert.equal(admitted.pid, null)
    assert.equal(admitted.uptimeMs, null)
    assert.equal(admitted.preparation?.completedSteps, 0)
    const admissionMs = performance.now() - startAt
    const executionId = admitted.executionId!
    const stream = processes.logs.subscribe(
      projectId,
      serviceId,
      undefined,
      true,
      executionId
    )
    const records: string[] = []
    const drained = (async () => {
      for await (const event of stream) {
        if (event.type === "record") records.push(event.record.text)
      }
    })()
    try {
      await eventually(() =>
        pipelineOutput(processes).includes("preparation-ready")
      )
      const inspectAt = performance.now()
      const preparing = await processes.getProjectRuntime(projectId)
      const inspectionMs = performance.now() - inspectAt
      assert.equal(preparing.summary.preparing, 1)
      assert.equal(preparing.services[0].executionId, executionId)
      await assert.rejects(processes.start(projectId, serviceId), {
        code: "SERVICE_BUSY",
      })
      await assert.rejects(processes.restart(projectId, serviceId), {
        code: "SERVICE_BUSY",
      })
      await assert.rejects(
        processes.withConfigurationMutation(
          projectId,
          serviceId,
          async () => {}
        ),
        {
          code: "ACTIVE_SERVICE_CONFIGURATION_LOCKED",
        }
      )
      const portlessApp = createDaemonApp(
        {
          host: "127.0.0.1",
          port: 7701,
          url: new URL("http://127.0.0.1:7701"),
          expectedHost: "127.0.0.1:7701",
          authToken: "t".repeat(43),
          requestTimeoutMs: 5_000,
          databaseTimeoutMs: 500,
        },
        { processManager: processes }
      )
      const healthAt = performance.now()
      const health = await portlessApp.request(
        "http://127.0.0.1:7701/health/live",
        {
          headers: {
            Host: "127.0.0.1:7701",
            Authorization: "Bearer " + "t".repeat(43),
          },
        }
      )
      assert.equal(health.status, 200)
      console.log(
        `Preparation fixture admission ${admissionMs.toFixed(1)} ms, runtime inspection ${inspectionMs.toFixed(1)} ms, liveness ${(performance.now() - healthAt).toFixed(1)} ms.`
      )
      profileValue = "after"
      await writeFile(release, "")
      await eventually(() =>
        records.some((text) => text.includes("main:before"))
      )
      const output = pipelineOutput(processes, executionId)
      assert.ok(output.includes(JSON.stringify(args)))
      assert.ok(output.includes("before\n"))
      assert.ok(output.includes("second:before"))
      assert.ok(
        !output.includes("€"),
        "incomplete UTF-8 cannot cross job boundaries"
      )
      assert.ok(output.indexOf("second:") < output.indexOf("main:"))
      assert.equal(loads, 1)
      const running = await processes.getRuntime(projectId, serviceId)
      assert.equal(running.status, "RUNNING")
      assert.equal(running.executionId, executionId)
      assert.ok(running.pid && running.startedAt)
      const replacement = await processes.restart(projectId, serviceId)
      assert.notEqual(replacement.executionId, executionId)
      await eventually(() => pipelineOutput(processes).includes("main:after"))
      assert.equal(loads, 2)
      assert.ok(pipelineOutput(processes, executionId).includes("main:before"))
      assert.ok(!records.some((text) => text.includes("main:after")))
    } finally {
      stream.close()
      await drained
    }
  } finally {
    await processes.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

test("a Windows preparation descendant gates startup and exact Kill Port cancels the generation", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-preparation-port-"
  )
  const port = await freePort()
  const processes = pipelineManager(root, [
    preparationCommand(rootSource, listenerSource, String(port)),
    preparationCommand("console.log('unexpected-second')"),
  ])
  const unrelated = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { stdio: "ignore" }
  )
  const unrelatedClosed = new Promise<void>((resolve) =>
    unrelated.once("close", () => resolve())
  )
  try {
    const admitted = await processes.start(projectId, serviceId)
    const pid = await listenerPid(port)
    const job = processes.registry.get(serviceId)?.child
    assert.ok(job)
    const ports = new PortManager(processes)
    const selected = (await ports.developmentInventory(port)).listeners.find(
      (item) => item.pid === pid
    )
    assert.equal(selected?.ownership.kind, "MANAGED")
    assert.equal(
      selected?.ownership.kind === "MANAGED" && selected.ownership.executionId,
      admitted.executionId
    )
    assert.equal(
      selected?.ownership.kind === "MANAGED" && selected.ownership.capturedLogs,
      true
    )
    const inspected = (await ports.inspect(port)).listeners.find(
      (item) => item.process.pid === pid
    )
    assert.ok(inspected?.termination.confirmationId)
    const preparing = await processes.getRuntime(projectId, serviceId)
    assert.equal(preparing.preparation?.completedSteps, 0)
    assert.equal(preparing.status, "PREPARING")
    assert.equal(preparing.pid, null)
    const stoppedAt = performance.now()
    const stopped = await ports.terminate(inspected.termination.confirmationId)
    assert.equal(stopped.processTerminated, true)
    await assertListenerGone(port, pid)
    console.log(
      `Preparation fixture Kill Port and verified cleanup ${(performance.now() - stoppedAt).toFixed(1)} ms.`
    )
    assert.equal(
      (await processes.getRuntime(projectId, serviceId)).status,
      "STOPPED"
    )
    assert.doesNotMatch(pipelineOutput(processes), /unexpected-second|main:/)
    assert.ok(unrelated.pid && !processGone(unrelated.pid))
    const replacement = await processes.start(projectId, serviceId)
    assert.notEqual(replacement.executionId, admitted.executionId)
    job.emit("exit", 0)
    job.emit("ownershipLost")
    assert.equal(
      (await processes.getRuntime(projectId, serviceId)).executionId,
      replacement.executionId
    )
    const secondPid = await listenerPid(port)
    const bulk = await processes.operateProject(projectId, "stop")
    assert.equal(bulk.results[0].runtime?.status, "STOPPED")
    await assertListenerGone(port, secondPid)
  } finally {
    unrelated.kill()
    await unrelatedClosed
    await processes.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

test("a preparation deadline cleans up a real Windows descendant after its root exits", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-preparation-timeout-"
  )
  const port = await freePort()
  const processes = pipelineManager(
    root,
    [
      preparationCommand(rootSource, listenerSource, String(port)),
      preparationCommand("console.log('unexpected-second')"),
    ],
    {},
    { preparationStepMs: 2_000 }
  )
  try {
    await processes.start(projectId, serviceId)
    const pid = await listenerPid(port)
    await eventually(
      () => processes.registry.get(serviceId)?.status === "FAILED"
    )
    await assertListenerGone(port, pid)
    const runtime = await processes.getRuntime(projectId, serviceId)
    assert.match(runtime.lastError!, /Pre-command 1 of 2 timed out/)
    assert.equal(runtime.exitCode, null)
    assert.doesNotMatch(pipelineOutput(processes), /unexpected-second|main:/)
  } finally {
    await processes.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

test("a later failure preserves real output and prevents main startup", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-preparation-failure-"
  )
  const processes = pipelineManager(root, [
    preparationCommand("console.log('first completed')"),
    preparationCommand(
      "console.error('fixture failed'); process.exitCode = 28"
    ),
    preparationCommand("console.log('unexpected-third')"),
  ])
  try {
    const admitted = await processes.start(projectId, serviceId)
    await eventually(
      () => processes.registry.get(serviceId)?.status === "FAILED"
    )
    const failed = await processes.getRuntime(projectId, serviceId)
    assert.equal(failed.exitCode, 28)
    assert.equal(failed.preparation?.completedSteps, 1)
    const output = pipelineOutput(processes, admitted.executionId!)
    assert.match(output, /first completed\nfixture failed/)
    assert.doesNotMatch(output, /unexpected-third|main:/)
  } finally {
    await processes.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

for (const blockedAt of ["before-first", "between-commands", "before-main"]) {
  test(`Stop cancels preparation ${blockedAt} while executable resolution is pending`, async () => {
    const root = await createTemporaryProjectDirectory(
      "devstation-preparation-cancel-"
    )
    const first = {
      ...preparationCommand("console.log('first')"),
      executable: "first",
    }
    const second = {
      ...preparationCommand("console.log('second')"),
      executable: "second",
    }
    const blocked = {
      "before-first": "first",
      "between-commands": "second",
      "before-main": "node",
    }[blockedAt]
    let entered!: () => void
    const resolving = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const processes = pipelineManager(
      root,
      [first, second],
      {},
      {
        resolveExecutable: async (requested) => {
          if (requested === blocked) {
            entered()
            await held
          }
          return resolveExecutable(process.execPath)
        },
      }
    )
    try {
      const admitted = await processes.start(projectId, serviceId)
      await resolving
      const stopped = await processes.stop(projectId, serviceId)
      const expected = {
        "before-first": 0,
        "between-commands": 1,
        "before-main": 2,
      }[blockedAt]
      assert.equal(stopped.status, "STOPPED")
      assert.equal(stopped.preparation?.completedSteps, expected)
      assert.equal(stopped.executionId, admitted.executionId)
      release()
      await new Promise((resolve) => setTimeout(resolve, 75))
      assert.equal(
        (await processes.getRuntime(projectId, serviceId)).status,
        "STOPPED"
      )
      assert.doesNotMatch(pipelineOutput(processes), /main:/)
    } finally {
      release()
      await processes.shutdown()
      await rm(root, { recursive: true, force: true })
    }
  })
}

test("main refuses a test-owned port acquired during preparation and preserves output", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-preparation-conflict-"
  )
  const release = join(root, "release")
  const port = await freePort()
  const external = createServer((socket) => socket.end())
  const processes = pipelineManager(
    root,
    [preparationCommand(holdPreparation, release)],
    { configuredPort: port }
  )
  try {
    await processes.start(projectId, serviceId)
    await eventually(() =>
      pipelineOutput(processes).includes("preparation-ready")
    )
    await new Promise<void>((resolve, reject) => {
      external.once("error", reject).listen(port, "127.0.0.1", resolve)
    })
    await writeFile(release, "")
    await eventually(
      () => processes.registry.get(serviceId)?.status === "FAILED"
    )
    const failed = await processes.getRuntime(projectId, serviceId)
    assert.match(
      failed.lastError!,
      /Main startup failed.*port is currently occupied/i
    )
    assert.equal(failed.terminationReason, "START_FAILED")
    assert.equal(failed.preparation?.completedSteps, 1)
    assert.equal(external.listening, true)
    assert.doesNotMatch(pipelineOutput(processes), /main:/)
  } finally {
    await new Promise<void>((resolve) => external.close(() => resolve()))
    await processes.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

test("preparation resolves executables and rechecks junction containment before spawning", async () => {
  const parent = await createTemporaryProjectDirectory(
    "devstation-preparation-directory-"
  )
  const root = join(parent, "root")
  const directoryParent = join(root, "working")
  const workingDirectory = join(directoryParent, "child")
  const replacement = join(parent, "replacement")
  const release = join(parent, "release")
  await mkdir(workingDirectory, { recursive: true })
  await mkdir(join(replacement, "child"), { recursive: true })
  const missing = pipelineManager(root, [
    { executable: "unavailable-fixture.exe", arguments: [] },
  ])
  let enterSecond!: () => void
  const secondResolving = new Promise<void>((resolve) => {
    enterSecond = resolve
  })
  let releaseSecond!: () => void
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve
  })
  const containment = pipelineManager(
    root,
    [
      preparationCommand(holdPreparation, release),
      {
        ...preparationCommand("console.log('unexpected-second')"),
        executable: "second",
      },
    ],
    { workingDirectory },
    {
      resolveExecutable: async (requested) => {
        if (requested === "second") {
          enterSecond()
          await secondGate
        }
        return resolveExecutable(process.execPath)
      },
    }
  )
  try {
    await missing.start(projectId, serviceId)
    await eventually(() => missing.registry.get(serviceId)?.status === "FAILED")
    const unresolved = await missing.getRuntime(projectId, serviceId)
    assert.match(unresolved.lastError!, /executable could not be found/)
    assert.equal(unresolved.exitCode, null)
    assert.equal(pipelineOutput(missing), "")

    await containment.start(projectId, serviceId)
    await eventually(() =>
      pipelineOutput(containment).includes("preparation-ready")
    )
    await writeFile(release, "")
    await secondResolving
    await rename(directoryParent, join(root, "original"))
    await symlink(replacement, directoryParent, "junction")
    releaseSecond()
    await eventually(
      () => containment.registry.get(serviceId)?.status === "FAILED"
    )
    const escaped = await containment.getRuntime(projectId, serviceId)
    assert.match(escaped.lastError!, /inside the registered project directory/)
    assert.equal(escaped.preparation?.completedSteps, 1)
    assert.doesNotMatch(pipelineOutput(containment), /unexpected-second|main:/)
  } finally {
    releaseSecond()
    await missing.shutdown()
    await containment.shutdown()
    await rm(parent, { recursive: true, force: true })
  }
})

test("Windows supervisor loss during preparation blocks replacement after descendant cleanup", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-preparation-helper-"
  )
  const port = await freePort()
  const adapter = new NodeProcessAdapter()
  const processes = pipelineManager(
    root,
    [
      preparationCommand(rootSource, listenerSource, String(port)),
      preparationCommand("console.log('unexpected-second')"),
    ],
    {},
    { adapter }
  )
  try {
    await processes.start(projectId, serviceId)
    const pid = await listenerPid(port)
    const child = processes.registry.get(serviceId)?.child
    assert.ok(child)
    assert.equal(await adapter.terminateTree(child, true), true)
    await assertListenerGone(port, pid)
    await eventually(
      () => processes.registry.get(serviceId)?.status === "UNKNOWN"
    )
    await assert.rejects(processes.start(projectId, serviceId), {
      code: "SERVICE_BUSY",
    })
    await assert.rejects(processes.stop(projectId, serviceId), {
      code: "PROCESS_TERMINATION_UNVERIFIED",
    })
    assert.doesNotMatch(pipelineOutput(processes), /unexpected-second|main:/)
  } finally {
    // Loss of the job-empty acknowledgement stays unresolved even if fixture probes confirm exit.
    await assert.rejects(processes.shutdown(), { code: "PROCESS_STOP_FAILED" })
    await rm(root, { recursive: true, force: true })
  }
})

test("daemon shutdown cancels a Windows preparation descendant and blocks later steps", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-preparation-shutdown-"
  )
  const port = await freePort()
  const processes = pipelineManager(root, [
    preparationCommand(rootSource, listenerSource, String(port)),
    preparationCommand("console.log('unexpected-second')"),
  ])
  try {
    await processes.start(projectId, serviceId)
    const pid = await listenerPid(port)
    await processes.shutdown()
    await assertListenerGone(port, pid)
    const stopped = await processes.getRuntime(projectId, serviceId)
    assert.equal(stopped.status, "STOPPED")
    assert.equal(stopped.terminationReason, "DAEMON_SHUTDOWN")
    assert.equal(stopped.preparation?.completedSteps, 0)
    await assert.rejects(processes.start(projectId, serviceId), {
      code: "DAEMON_SHUTTING_DOWN",
    })
  } finally {
    await processes.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

test("expired startup admission launches nothing and a rejected request cannot cancel admitted preparation", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-preparation-admission-"
  )
  const release = join(root, "release")
  let enter!: () => void
  let resume!: () => void
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const held = new Promise<void>((resolve) => {
    resume = resolve
  })
  const processes = pipelineManager(
    root,
    [preparationCommand(holdPreparation, release)],
    {},
    {
      loadEnvironment: async () => {
        enter()
        await held
        return {}
      },
    }
  )
  try {
    const expired = new AbortController()
    const pending = processes.start(
      projectId,
      serviceId,
      "DEVELOPMENT",
      expired.signal
    )
    await entered
    expired.abort()
    resume()
    await assert.rejects(pending, { code: "START_ADMISSION_TIMEOUT" })
    assert.equal(processes.registry.get(serviceId), undefined)
    const browser = new AbortController()
    await processes.start(projectId, serviceId, "DEVELOPMENT", browser.signal)
    browser.abort()
    await eventually(() =>
      pipelineOutput(processes).includes("preparation-ready")
    )
    assert.equal(
      (await processes.getRuntime(projectId, serviceId)).status,
      "PREPARING"
    )
    await processes.stop(projectId, serviceId)
  } finally {
    resume()
    await processes.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

test("bulk preparation has four daemon-wide slots and maintains partial admission results", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-preparation-capacity-"
  )
  const release = join(root, "release")
  const services = Array.from({ length: 5 }, (_, index) => ({
    ...service(root, { id: `22222222-2222-4222-8222-22222222222${index}` }),
    preCommands: [preparationCommand(holdPreparation, release)],
  }))
  const processes = new ProcessManager({
    getProject: async () => project(root),
    getService: async (_project, id) =>
      services.find((item) => item.id === id)!,
    listServices: async () => services,
  })
  try {
    const started = await processes.operateProject(projectId, "start")
    assert.equal(started.results.filter((result) => result.ok).length, 4)
    assert.equal(started.summary.preparing, 4)
    assert.equal(started.results[4].error?.code, "PREPARATION_CAPACITY")
    assert.equal(processes.registry.get(services[4].id), undefined)
    const stopped = await processes.operateProject(projectId, "stop")
    assert.equal(stopped.summary.stopped, 5)
    const next = await processes.start(projectId, services[4].id)
    assert.equal(next.status, "PREPARING")
  } finally {
    await processes.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

test("forced daemon controller death closes preparation jobs via the control pipe", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-preparation-controller-"
  )
  const port = await freePort()
  const marker = join(root, "later-command.txt")
  const configured = {
    ...service(root),
    preCommands: [
      preparationCommand(rootSource, listenerSource, String(port)),
      preparationCommand(
        "require('node:fs').writeFileSync(process.argv[1], 'must not launch')",
        marker
      ),
    ],
  }
  const moduleUrl = new URL(
    "../../daemon/src/process/manager.ts",
    import.meta.url
  )
  const source = `
    import { ProcessManager } from ${JSON.stringify(moduleUrl.href)}
    const processes = new ProcessManager({
      getProject: async () => (${JSON.stringify(project(root))}),
      getService: async () => (${JSON.stringify(configured)}),
    })
    await processes.start(${JSON.stringify(projectId)}, ${JSON.stringify(serviceId)})
    setInterval(() => {}, 1000)
  `
  const controller = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", source],
    {
      windowsHide: true,
      stdio: "ignore",
    }
  )
  const closed = new Promise<void>((resolve) =>
    controller.once("close", () => resolve())
  )
  try {
    const descendant = await listenerPid(port)
    assert.equal(controller.kill(), true)
    await closed
    await assertListenerGone(port, descendant)
    await assert.rejects(access(marker), { code: "ENOENT" })
  } finally {
    if (controller.exitCode === null && controller.signalCode === null)
      controller.kill()
    await closed
    await rm(root, { recursive: true, force: true })
  }
})

test("the sequence deadline constrains later commands independently of the per-command limit", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-preparation-sequence-"
  )
  const release = join(root, "release")
  const processes = pipelineManager(
    root,
    [
      preparationCommand("console.log('first finished')"),
      preparationCommand(holdPreparation, release),
    ],
    {},
    { preparationStepMs: 10_000, preparationSequenceMs: 2_000 }
  )
  try {
    await processes.start(projectId, serviceId)
    await eventually(() =>
      pipelineOutput(processes).includes("preparation-ready")
    )
    await eventually(
      () => processes.registry.get(serviceId)?.status === "FAILED",
      6_000
    )
    const runtime = await processes.getRuntime(projectId, serviceId)
    assert.equal(runtime.preparation?.completedSteps, 1)
    assert.match(runtime.lastError!, /Pre-command 2 of 2 timed out/)
    assert.doesNotMatch(pipelineOutput(processes), /main:/)
  } finally {
    await processes.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

test("unverified preparation cleanup retains a slot until a later Stop verifies exit", async () => {
  const root = "C:\\devstation-fixture"
  const createChild = () =>
    Object.assign(new EventEmitter(), {
      pid: nextPid++,
      stdout: null,
      stderr: null,
      exitCode: null as number | null,
      signalCode: null,
    })
  let nextPid = 424242
  let canStop = false
  const processes = pipelineManager(
    root,
    [preparationCommand("")],
    {},
    {
      inspectDirectory: async () => ({
        displayPath: root,
        exists: true,
        accessible: true,
        supported: true,
        isDirectory: true,
        suggestedName: "fixture",
      }),
      getService: async (_project, id) => ({
        ...service(root, { id }),
        preCommands: [preparationCommand("")],
      }),
      adapter: {
        spawn: createChild,
        terminateTree: async (child) => {
          if (!canStop) return false
          Object.assign(child, { exitCode: 1 })
          child.emit("exit", 1)
          return true
        },
      },
      gracefulStopMs: 20,
      forcedStopMs: 20,
    }
  )
  const ids = Array.from(
    { length: 5 },
    (_, index) => `22222222-2222-4222-8222-22222222222${index}`
  )
  try {
    await processes.start(projectId, ids[0])
    await eventually(() => !!processes.registry.get(ids[0])?.child)
    // A real supervisor holds the event loop open during the cleanup deadline.
    const fixtureHandle = setInterval(() => {}, 1_000)
    try {
      await assert.rejects(processes.stop(projectId, ids[0]), {
        code: "PROCESS_TERMINATION_UNVERIFIED",
      })
    } finally {
      clearInterval(fixtureHandle)
    }
    assert.equal(
      (await processes.getRuntime(projectId, ids[0])).status,
      "UNKNOWN"
    )
    for (const id of ids.slice(1, 4)) await processes.start(projectId, id)
    await assert.rejects(processes.start(projectId, ids[4]), {
      code: "PREPARATION_CAPACITY",
    })
    canStop = true
    assert.equal((await processes.stop(projectId, ids[0])).status, "STOPPED")
    assert.equal((await processes.start(projectId, ids[4])).status, "PREPARING")
  } finally {
    canStop = true
    await processes.shutdown()
  }
})

test("Restart reserves its preparation slot while the old native job is stopping", async () => {
  const root = await createTemporaryProjectDirectory(
    "devstation-preparation-reservation-"
  )
  const release = join(root, "release")
  const ids = Array.from(
    { length: 5 },
    (_, index) => `22222222-2222-4222-8222-22222222222${index}`
  )
  const adapter = new NodeProcessAdapter()
  let commands: ReturnType<typeof preparationCommand>[] = []
  let oldChild: ReturnType<typeof adapter.spawn> | null | undefined
  let enterStop!: () => void
  let allowStop!: () => void
  const stopping = new Promise<void>((resolve) => {
    enterStop = resolve
  })
  const held = new Promise<void>((resolve) => {
    allowStop = resolve
  })
  const processes = pipelineManager(
    root,
    [],
    {},
    {
      getService: async (_project, id) => ({
        ...service(root, { id }),
        preCommands:
          id === ids[0]
            ? commands
            : [preparationCommand(holdPreparation, release)],
      }),
      adapter: {
        spawn: (specification) => adapter.spawn(specification),
        terminateTree: async (child, force) => {
          if (child === oldChild) {
            enterStop()
            await held
          }
          return adapter.terminateTree(child, force)
        },
      },
    }
  )
  try {
    const original = await processes.start(projectId, ids[0])
    oldChild = processes.registry.get(ids[0])?.child
    commands = [preparationCommand(holdPreparation, release)]
    for (const id of ids.slice(1, 4)) await processes.start(projectId, id)
    const restart = processes.restart(projectId, ids[0])
    await stopping
    try {
      await assert.rejects(processes.start(projectId, ids[4]), {
        code: "PREPARATION_CAPACITY",
      })
    } finally {
      allowStop()
      const replacement = await restart
      assert.equal(replacement.status, "PREPARING")
      assert.notEqual(replacement.executionId, original.executionId)
    }
  } finally {
    allowStop()
    await processes.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})
