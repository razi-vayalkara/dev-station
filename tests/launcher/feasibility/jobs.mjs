import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import {
  access,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const self = fileURLToPath(import.meta.url)
const [, , mode, location, runtimeArgument] = process.argv
const node = process.execPath
const idle = () => setInterval(() => {}, 1000)
const common = { windowsHide: true }

if (mode === "idle") {
  idle()
} else if (mode === "marker") {
  await writeFile(join(location, "executed"), "unexpected")
} else if (mode === "service") {
  const descendant = spawn(node, [self, "idle"], { ...common, stdio: "ignore" })
  await once(descendant, "spawn")
  await writeFile(join(location, "service-child"), String(descendant.pid))
  idle()
} else if (mode === "worker") {
  const helpers = runtimeArgument
  const powershell = join(
    process.env.SystemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  )
  const shellArgs = Buffer.from(
    ["-NoLogo", "-NoProfile", "-NoExit"].join("\0")
  ).toString("base64")
  const options = {
    ...common,
    cwd: location,
    stdio: ["pipe", "pipe", "ignore"],
  }
  const service = spawn(
    join(helpers, "DevStation.JobSupervisor.exe"),
    [node, self, "service", location],
    options
  )
  const terminal = spawn(
    join(helpers, "DevStation.TerminalSupervisor.exe"),
    [powershell, location, "110", "24", shellArgs],
    { ...options, detached: true }
  )
  try {
    const [servicePid, terminalPid] = await Promise.all([
      ready(service),
      ready(terminal),
    ])
    const descendantPid = Number(await waitForFile(location, "service-child"))
    const pids = [
      process.pid,
      service.pid,
      servicePid,
      descendantPid,
      terminal.pid,
      terminalPid,
    ]
    await writeFile(join(location, "inventory.pending"), pids.join("\n"))
    await rename(
      join(location, "inventory.pending"),
      join(location, "inventory.txt")
    )
    idle()
  } catch (error) {
    await writeFile(join(location, "worker.error"), error.message)
    service.kill()
    terminal.kill()
    process.exitCode = 1
  }
} else {
  assert(mode === undefined || mode === "--built-helpers")
  assert.equal(process.platform, "win32")
  const root = await realpath(tmpdir())
  const work = await mkdtemp(join(root, "devstation-job-"))
  const helpers = resolve(
    mode === "--built-helpers"
      ? "dist/daemon/windows"
      : "dist/package/windows-x64/dist/daemon/windows"
  )
  const owner = join(work, "JobOwner.exe")
  const compiler = join(
    process.env.SystemRoot,
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe"
  )
  const children = []
  try {
    execFileSync(
      compiler,
      [
        "/nologo",
        "/warnaserror+",
        "/platform:x64",
        "/out:" + owner,
        join(dirname(self), "JobOwner.cs"),
      ],
      common
    )
    const start = (exe, args) => {
      const child = spawn(exe, args, { ...common, stdio: "ignore" })
      children.push(child)
      return child
    }
    const unrelated = start(node, [self, "idle"])
    await once(unrelated, "spawn")
    const suspended = start(owner, [
      work,
      "suspended",
      node,
      self,
      "marker",
      work,
    ])
    const suspendedPid = Number(await waitForFile(work, "suspended.pid"))
    await stop(suspended)
    await verifyGone([suspendedPid])
    await assert.rejects(access(join(work, "executed")), { code: "ENOENT" })
    assert.equal(isLive(unrelated.pid), true)
    console.log(
      "PASS atomic membership and forced exit before the first child instruction"
    )

    const outer = start(owner, [
      work,
      "outer",
      owner,
      work,
      "inner",
      node,
      self,
      "worker",
      work,
      helpers,
    ])
    const innerPid = Number(await waitForFile(work, "outer.pid"))
    await waitForFile(work, "members.ok")
    const pids = (await readFile(join(work, "inventory.txt"), "utf8"))
      .split("\n")
      .map(Number)
    await writeFile(
      join(work, "crash-inner"),
      "terminate held controller process"
    )
    await waitForFile(work, "crash.ok")
    await verifyGone([innerPid, ...pids])
    assert.equal(isLive(outer.pid), true)
    assert.equal(isLive(unrelated.pid), true)
    console.log(
      "PASS native service and ConPTY nesting under a synthetic outer job, controller crash cleanup, and unrelated process preservation"
    )
  } finally {
    for (const child of children.reverse()) await stop(child)
    assert.equal(dirname(await realpath(work)), root)
    await rm(work, { recursive: true, maxRetries: 5, retryDelay: 200 })
  }
}

async function stop(child) {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit")
    child.kill()
    await exited
  }
}

function isLive(pid) {
  assert(Number.isInteger(pid) && pid > 0)
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    throw error
  }
}

async function verifyGone(pids) {
  for (let tries = 0; tries < 100 && pids.some(isLive); tries++) await delay(50)
  assert.deepEqual(pids.filter(isLive), [])
}

async function waitForFile(directory, label) {
  for (let tries = 0; tries < 240; tries++) {
    for (const failure of [
      "suspended.error",
      "outer.error",
      "inner.error",
      "worker.error",
    ]) {
      const error = await readFile(join(directory, failure), "utf8").catch(
        missingFile
      )
      if (error !== undefined) throw new Error(error)
    }
    const result = await readFile(join(directory, label), "utf8").catch(
      missingFile
    )
    if (result) return result
    await delay(50)
  }
  throw new Error("Timed out waiting for " + label)
}

function missingFile(error) {
  if (error.code !== "ENOENT") throw error
}

async function ready(child) {
  const lines = createInterface({ input: child.stdout })
  for await (const line of lines) {
    const started = /^S (\d+)$/.exec(line)
    if (started) {
      child.stdout.resume()
      return Number(started[1])
    }
    if (/^[FU] /.test(line)) throw new Error("Native startup failed: " + line)
  }
  throw new Error("Native startup closed before readiness")
}
