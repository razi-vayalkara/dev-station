import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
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
  await assert.rejects(stat(pidFile), { code: "ENOENT" })
  return {
    pidFile,
    commands: [
      {
        statement: [
          "if ((Get-Command Write-Output -ErrorAction Stop).Name -cne 'Write-Output') { throw 'Get-Command mismatch' }",
          `$PID | Out-File -LiteralPath ${literal} -Encoding ascii -NoClobber -ErrorAction Stop`,
          `Write-Output ('FIRST_'+'${nonce}:'+$PID) -ErrorAction Stop`,
        ].join("; "),
        marker: `FIRST_${nonce}:`,
      },
      {
        statement: `if ((Get-ChildItem -LiteralPath ${literal} -ErrorAction Stop).Name -cne 'native pid.txt') { throw 'Get-ChildItem mismatch' }; Write-Output ('SECOND_'+'${nonce}:'+$PID) -ErrorAction Stop`,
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
  for (const [label, initialization] of [
    ["raw unset reference", ""],
    ["inbox Utility startup", powershellInitialization],
  ]) {
    const directory = join(fixture, label)
    const { commands, pidFile } = await probe(directory)
    const script = [
      "$ErrorActionPreference='Stop'",
      "$ProgressPreference='SilentlyContinue'",
      initialization,
      ...commands.map(({ statement }) => statement),
      "exit 0",
    ]
      .filter(Boolean)
      .join("; ")
    const result = spawnSync(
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
        encoding: "utf8",
        timeout: 8_000,
        windowsHide: true,
      }
    )
    if (result.pid) verifyExit(result.pid)
    const stderr = (result.stderr ?? "").trim()
    try {
      assert.ifError(result.error)
      assert.equal(
        result.status,
        0,
        `Windows PowerShell exit status (${result.signal ?? "no signal"})`
      )
      assert.equal(stderr, "", "Unexpected Windows PowerShell stderr")
      assert.equal(
        result.stdout,
        commands.map(({ marker }) => `${marker}${result.pid}\r\n`).join(""),
        "Exact stdout mismatch"
      )
      await verifyPid(pidFile, result.pid)
      console.log(
        `${label}: exact output and fresh PID file verified, exit 0, process exited`
      )
    } catch (error) {
      const message = `${label}: ${error.message}${stderr ? `\n${stderr.slice(0, 2000)}` : ""}`
      if (initialization) throw new Error(message, { cause: error })
      console.log(message)
    }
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
