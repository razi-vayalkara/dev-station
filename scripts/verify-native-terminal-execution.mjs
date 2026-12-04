import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import {
  powershell,
  powershellInitialization,
} from "../daemon/src/terminals/powershell.ts"
import { terminalOutputSummary } from "./verify-terminal-input-trace.mjs"
import { controlledEnvironment } from "./windows-package-process.mjs"
import {
  nodeRelease,
  verifyNodeExecutable,
} from "./windows-package-runtime.mjs"

const { values } = parseArgs({
  options: {
    early: { type: "boolean" },
    package: { type: "string" },
    "test-helper": { type: "string" },
  },
})
assert.equal(process.platform, "win32")
assert.equal(process.versions.node, nodeRelease.version)
assert.ok((await stat(powershell)).isFile(), "Windows PowerShell is missing")

const root = fileURLToPath(new URL("../", import.meta.url))
const helperName = "DevStation.TerminalSupervisor.exe"
const helperEntry = `dist/daemon/windows/${helperName}`
const wrapperEntry = "dist/daemon/src/terminals/native.js"
const launchEntry = "dist/daemon/src/terminals/powershell.js"
const psQuote = (value) => "'" + value.replaceAll("'", "''") + "'"
const digest = async (path) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex")

async function probe(directory) {
  await mkdir(directory)
  const pidFile = join(directory, "native pid.txt")
  const literal = psQuote(pidFile)
  const nonce = randomBytes(6).toString("hex")
  const discovery =
    "if ((Get-Command Write-Output -ErrorAction Stop).Name -cne 'Write-Output') { throw 'Get-Command mismatch' }"
  const writePid = `$PID | Out-File -LiteralPath ${literal} -Encoding ascii -NoClobber -ErrorAction Stop`
  const findPid = `if ((Get-ChildItem -LiteralPath ${literal} -ErrorAction Stop).Name -cne 'native pid.txt') { throw 'Get-ChildItem mismatch' }`
  const firstOutput = `Write-Output ('FIRST_'+'${nonce}:'+$PID) -ErrorAction Stop`
  const secondOutput = `Write-Output ('SECOND_'+'${nonce}:'+$PID) -ErrorAction Stop`
  await assert.rejects(stat(pidFile), { code: "ENOENT" })
  return {
    pidFile,
    operations: [
      ["Get-Command", discovery],
      ["Out-File", writePid],
      ["Write-Output", firstOutput],
      ["Get-ChildItem", findPid],
      ["repeat Write-Output", secondOutput],
    ],
    commands: [
      {
        statement: [discovery, writePid, firstOutput].join("; "),
        marker: `FIRST_${nonce}:`,
      },
      {
        statement: [findPid, secondOutput].join("; "),
        marker: `SECOND_${nonce}:`,
      },
    ],
  }
}

async function verifyPid(path, pid) {
  assert.equal(await readFile(path, "utf8"), `${pid}\r\n`, "PID file mismatch")
}

function verifyExit(pid) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
}

async function earlyCase(
  fixture,
  label,
  timeout,
  { cache, holdForCache, management } = {}
) {
  const directory = join(fixture, label)
  const { commands, operations, pidFile } = await probe(directory)
  const checkpoints = []
  const script = [
    [
      "script entry",
      "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'",
    ],
    ["trusted Utility import", powershellInitialization],
    ...(management
      ? [
          [
            "trusted Management import",
            String.raw`Microsoft.PowerShell.Core\Import-Module -Name ($PSHOME + '\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1') -Global -ErrorAction Stop`,
          ],
        ]
      : []),
    ...operations,
    ["successful completion", ""],
  ]
    .flatMap(([phase, command]) => {
      const before = `CHECKPOINT before ${phase}`
      const after = `CHECKPOINT after ${phase}`
      checkpoints.push(before, after)
      const emit = (message) =>
        `[Console]::WriteLine(${psQuote(message)}); [Console]::Out.Flush()`
      return [emit(before), command, emit(after)].filter(Boolean)
    })
    // Windows PowerShell writes the analysis cache on a background thread.
    .concat(holdForCache ? ["Start-Sleep -Seconds 15", "exit 0"] : ["exit 0"])
    .join("; ")
  const started = performance.now()
  const child = spawn(
    powershell,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    {
      cwd: directory,
      env: {
        ...controlledEnvironment(directory),
        ...(cache ? { PSModuleAnalysisCachePath: cache } : {}),
      },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }
  )
  const stdout = []
  const observed = []
  let pending = ""
  let stderrBytes = 0
  let spawnError
  let outputOverflow = false
  const elapsed = () => Math.round(performance.now() - started)
  child.once("error", (error) => {
    spawnError = error.code
  })
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    pending += chunk
    if (pending.length > 4096 || stdout.length > 32) {
      outputOverflow = true
      child.kill()
      return
    }
    const lines = pending.split("\r\n")
    pending = lines.pop()
    for (const line of lines) {
      if (checkpoints.includes(line)) {
        observed.push(line)
        console.log(`${label}: ${line} (${elapsed()} ms)`)
      } else stdout.push(line)
    }
  })
  child.stderr.on("data", (chunk) => {
    stderrBytes += chunk.length
  })
  const closed = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }))
  })
  let status = await Promise.race([
    closed,
    delay(timeout, null, { ref: false }),
  ])
  const timedOut = !status
  if (timedOut) {
    child.kill()
    status = await Promise.race([closed, delay(5_000, null, { ref: false })])
    if (!status) {
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
    }
  }
  if (child.pid) verifyExit(child.pid)
  assert.ok(
    status,
    `${label}: PowerShell streams did not close after termination`
  )
  const last = observed.at(-1) ?? "no script checkpoint"
  const exit = status.code ?? status.signal ?? spawnError ?? "unavailable"
  const deadline = timedOut ? `; deadline ${timeout} ms exceeded` : ""
  console.log(
    `${label}: ${last}; elapsed ${elapsed()} ms; exit ${exit}${deadline}; stderr ${stderrBytes} bytes; process cleanup verified`
  )
  try {
    assert.ok(
      !timedOut && !spawnError && !outputOverflow,
      "PowerShell execution incomplete"
    )
    assert.equal(status.code, 0, "Unexpected PowerShell exit status")
    assert.equal(stderrBytes, 0, "Unexpected PowerShell stderr")
    assert.deepEqual(
      observed,
      checkpoints,
      "PowerShell checkpoints missing or out of order"
    )
    assert.ok(
      pending === "" &&
        stdout.length === commands.length &&
        commands.every(
          ({ marker }, i) => stdout[i] === `${marker}${child.pid}`
        ),
      "Exact PowerShell stdout mismatch"
    )
    await verifyPid(pidFile, child.pid)
    console.log(`${label}: exact command output and fresh PID file verified`)
    return { passed: true, last }
  } catch (error) {
    console.log(`${label}: ${error.message}`)
    return { passed: false, last }
  }
}

async function early(fixture) {
  const current = await earlyCase(fixture, "production Utility startup", 60_000)
  const cacheDirectory = join(fixture, "private cache")
  await mkdir(cacheDirectory)
  const cache = join(cacheDirectory, "ModuleAnalysisCache")
  const cold = await earlyCase(fixture, "private cache cold", 60_000, {
    cache,
    holdForCache: true,
  })
  const populated =
    (
      await stat(cache).catch((error) => {
        if (error.code !== "ENOENT") throw error
      })
    )?.size > 0
  console.log(`Private cache populated before second launch: ${populated}`)
  const subsequent = await earlyCase(
    fixture,
    populated ? "private cache warm" : "private cache subsequent",
    25_000,
    { cache }
  )
  if (
    !current.passed &&
    !(cold.passed && subsequent.passed) &&
    current.last === "CHECKPOINT before Get-ChildItem"
  ) {
    await earlyCase(fixture, "Utility and Management startup", 45_000, {
      management: true,
    })
  }
  assert.ok(
    current.passed,
    `Production PowerShell startup failed at ${current.last}`
  )
}

async function waitFor(check, exited, deadline, message) {
  while (!check()) {
    const remaining = deadline - performance.now()
    assert.ok(!exited() && remaining > 0, message)
    await delay(Math.min(25, remaining))
  }
}

async function nativeCase(Terminal, launch, directory, modulePath) {
  const { commands, pidFile } = await probe(directory)
  const terminal = new Terminal({
    executable: launch.powershell,
    arguments: launch.powershellArguments,
    cwd: directory,
    env: { ...controlledEnvironment(directory), ...modulePath },
    columns: 101,
    rows: 11,
  })
  let output = terminalOutputSummary()
  const receipts = []
  let exited
  const closed = new Promise((resolve) =>
    terminal.once("exit", (code, verified) => {
      exited = { code, verified }
      resolve()
    })
  )
  terminal.on("data", (bytes) => output.observe(bytes))
  terminal.on("inputAccepted", (bytes) => receipts.push(bytes))
  const deadline = performance.now() + 8_000
  const wait = (check, message) =>
    waitFor(check, () => exited, deadline, message)
  try {
    await wait(
      () => terminal.pid && output.summary.prompt,
      "PowerShell prompt missing"
    )
    for (const { statement, marker } of commands) {
      output = terminalOutputSummary(marker, statement)
      const offset = receipts.length
      assert.ok(terminal.write(Buffer.from(statement)))
      await wait(() => receipts.length > offset, "Statement receipt missing")
      output.markEnter()
      assert.ok(terminal.write(Buffer.from("\r")))
      await wait(
        () => receipts.length > offset + 1,
        "Separate Enter receipt missing"
      )
      assert.deepEqual(receipts.slice(offset), [
        Buffer.byteLength(statement),
        1,
      ])
      await wait(
        () =>
          output.matchSuffix(
            marker,
            new RegExp(`^${terminal.pid}(?=\\r?\\n)`)
          ) && output.summary.prompt,
        `Independent ${marker.split("_")[0]} output or prompt missing`
      )
    }
    await verifyPid(pidFile, terminal.pid)
    process.kill(terminal.pid, 0)
    console.log(
      `${directory.split(/[\\/]/).at(-1)}: ordinary commands, exact PID markers, ordered receipts ${receipts.join(", ")}, live PID file verified`
    )
  } catch (error) {
    throw new Error(
      `${directory}: ${error.message} ${JSON.stringify(output.summary)}`,
      { cause: error }
    )
  } finally {
    if (!exited) terminal.terminate()
    const terminated = await Promise.race([
      closed.then(() => true),
      delay(5_000, false, { ref: false }),
    ])
    if (!terminated) {
      terminal.force()
      await Promise.race([closed, delay(5_000, undefined, { ref: false })])
    }
    if (terminal.pid) verifyExit(terminal.pid)
    assert.ok(
      terminated && exited?.verified,
      "Native supervisor did not verify cleanup within the deadline"
    )
    console.log("Native supervisor and shell cleanup verified")
  }
}

async function compare(fixture) {
  const runtime = resolve(
    values.package ?? join(root, "dist", "package", "windows-x64")
  )
  const tested = resolve(values["test-helper"] ?? join(root, helperEntry))
  const packaged = join(runtime, helperEntry)
  await verifyNodeExecutable(join(runtime, "node", "node.exe"))
  const manifest = JSON.parse(
    await readFile(join(runtime, "runtime-manifest.json"), "utf8")
  )
  for (const entry of [
    helperEntry,
    wrapperEntry,
    launchEntry,
    "build-info.json",
  ]) {
    assert.equal(
      await digest(join(runtime, entry)),
      manifest.files.find(({ path }) => path === entry)?.sha256,
      `Packaged hash mismatch for ${entry}`
    )
  }
  const launch = await import(pathToFileURL(join(runtime, launchEntry)).href)
  const inherited = Object.entries(process.env).find(
    ([name]) => name.toUpperCase() === "PSMODULEPATH"
  )
  assert.ok(
    inherited?.[1],
    "Inherited PSModulePath is required for the native comparison"
  )
  for (const [label, helper] of [
    ["tested", tested],
    ["packaged", packaged],
  ]) {
    const layout = join(fixture, label)
    const wrapper = join(layout, "src", "terminals", "native.mjs")
    const binary = join(layout, "windows", helperName)
    await mkdir(dirname(wrapper), { recursive: true })
    await mkdir(dirname(binary), { recursive: true })
    await copyFile(join(runtime, wrapperEntry), wrapper)
    await copyFile(helper, binary)
    const hash = await digest(binary)
    assert.equal(hash, await digest(helper))
    console.log(`${label} terminal supervisor SHA-256 ${hash}`)
    const { NativeTerminal } = await import(pathToFileURL(wrapper).href)
    await nativeCase(
      NativeTerminal,
      launch,
      join(fixture, `${label} inherited installé 日本語`),
      Object.fromEntries([inherited])
    )
    await nativeCase(
      NativeTerminal,
      launch,
      join(fixture, `${label} unset installé 日本語`),
      {}
    )
  }
}

const fixture = await mkdtemp(
  join(
    process.env.DEVSTATION_NATIVE_PROBE_ROOT || tmpdir(),
    "devstation-native-execution-"
  )
)
try {
  await (values.early ? early(fixture) : compare(fixture))
} finally {
  await rm(fixture, { recursive: true, force: true })
  await assert.rejects(stat(fixture), { code: "ENOENT" })
  console.log("Temporary PowerShell verification fixtures removed")
}
