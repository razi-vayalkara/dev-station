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
  powershellInboxImports,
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
    columns: { type: "string", default: "101" },
    rows: { type: "string", default: "11" },
    "chunk-bytes": { type: "string" },
    "trace-output": { type: "boolean" },
  },
})
assert.equal(process.platform, "win32")
assert.equal(process.versions.node, nodeRelease.version)
assert.ok((await stat(powershell)).isFile(), "Windows PowerShell is missing")
function integerOption(name, min, max) {
  const number = Number(values[name])
  assert(
    Number.isInteger(number) && number >= min && number <= max,
    `Invalid --${name}`
  )
  return number
}
const columns = integerOption("columns", 10, 500)
const rows = integerOption("rows", 4, 200)
const chunkBytes =
  values["chunk-bytes"] && integerOption("chunk-bytes", 1, 8192)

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

async function early(fixture) {
  const timeout = 12_000
  const label = "production inbox startup"
  const directory = join(fixture, label)
  const { commands, operations, pidFile } = await probe(directory)
  const checkpoints = []
  const script = [
    [
      "script entry",
      "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'",
    ],
    ...powershellInboxImports.map(([name, command]) => [
      `trusted ${name} import`,
      command,
    ]),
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
    .concat("exit 0")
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
      env: controlledEnvironment(directory),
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
  } catch (error) {
    throw new Error(
      `Production PowerShell startup failed at ${last}: ${error.message}`,
      { cause: error }
    )
  }
}

async function waitFor(check, exited, deadline, message) {
  while (!check()) {
    const remaining = deadline - performance.now()
    assert.ok(!exited() && remaining > 0, message)
    await delay(Math.min(25, remaining))
  }
}

async function nativeCase(Terminal, launch, directory, modulePath) {
  const { nativeTerminalScreen } =
    await import("./verify-native-terminal-screen.mjs")
  const { commands, pidFile } = await probe(directory)
  const screen = nativeTerminalScreen(columns, rows)
  const terminal = new Terminal({
    executable: launch.powershell,
    arguments: launch.powershellArguments,
    cwd: directory,
    env: { ...controlledEnvironment(directory), ...modulePath },
    columns,
    rows,
  })
  let output = terminalOutputSummary()
  const receipts = []
  let exited
  let startupCode
  let testFailure
  const closed = new Promise((resolve) =>
    terminal.once("exit", (code, verified) => {
      exited = { code, verified }
      resolve()
    })
  )
  const observe = (bytes) => {
    output.observe(bytes)
    const size = chunkBytes || bytes.length
    for (let i = 0; i < bytes.length; i += size)
      screen.observe(bytes.subarray(i, i + size))
  }
  terminal.on("data", observe)
  terminal.once("startupError", (error) => {
    startupCode = /^[A-Z0-9_]{1,32}$/.test(error.code ?? "")
      ? error.code
      : (/Windows error (\d+)\./.exec(error.message)?.[1] ?? "unknown")
  })
  terminal.on("inputAccepted", (bytes) => receipts.push(bytes))
  const deadline = performance.now() + 8_000
  const wait = (check, message) =>
    waitFor(check, () => exited, deadline, message)
  try {
    await wait(
      () => terminal.pid && screen.hasPrompt(),
      "PowerShell prompt missing"
    )
    for (const { statement, marker } of commands) {
      output = terminalOutputSummary(marker, statement)
      const offset = receipts.length
      assert.ok(terminal.write(Buffer.from(statement)))
      await wait(() => receipts.length > offset, "Statement receipt missing")
      await wait(
        () => screen.ready(),
        "Pre-Enter terminal output was not processed"
      )
      screen.markEnter(marker, terminal.pid)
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
        () => screen.hasResult(),
        `Independent ${marker.split("_")[0]} output or prompt missing`
      )
      if (values["trace-output"])
        console.log(JSON.stringify(screen.diagnostics()))
    }
    await verifyPid(pidFile, terminal.pid)
    process.kill(terminal.pid, 0)
    console.log(
      `${directory.split(/[\\/]/).at(-1)}: ordinary commands, exact PID markers, ordered receipts ${receipts.join(", ")}, live PID file verified`
    )
  } catch (error) {
    testFailure = new Error(
      `${directory}: ${error.message} ${JSON.stringify({ ...output.summary, startupCode, rendered: screen.diagnostics() })}`,
      { cause: error }
    )
    throw testFailure
  } finally {
    terminal.off("data", observe)
    screen.dispose()
    try {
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
    } catch (error) {
      if (testFailure)
        throw new AggregateError(
          [testFailure, error],
          "Native terminal verification and cleanup failed"
        )
      throw error
    }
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
