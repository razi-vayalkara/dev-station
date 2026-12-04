import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises"
import { homedir, release, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs, promisify } from "node:util"
import { terminalOutputSummary } from "./verify-terminal-input-trace.mjs"
import {
  controlledEnvironment,
  powershell,
  windows,
} from "./windows-package-process.mjs"
import {
  nodeRelease,
  verifyNodeExecutable,
} from "./windows-package-runtime.mjs"

const { values } = parseArgs({
  options: {
    package: { type: "string" },
    "test-helper": { type: "string" },
    "module-resolution": { type: "boolean" },
  },
})
assert.equal(process.platform, "win32")
const root = fileURLToPath(new URL("../", import.meta.url))
const helperName = "DevStation.TerminalSupervisor.exe"
const helperEntry = `dist/daemon/windows/${helperName}`
const wrapperEntry = "dist/daemon/src/terminals/native.js"
const runtime = resolve(
  values.package ?? join(root, "dist", "package", "windows-x64")
)
const workspaceHelper = resolve(
  values["test-helper"] ?? join(root, "dist", "daemon", "windows", helperName)
)
const packagedHelper = join(runtime, helperEntry)
const wrapper = join(runtime, wrapperEntry)
const compiler = join(
  windows,
  "Microsoft.NET",
  "Framework64",
  "v4.0.30319",
  "csc.exe"
)
const focused = values["module-resolution"] === true
const diagnosticDeadline = performance.now() + (focused ? 400_000 : 150_000)
const focusedWorkMs = 8_000
const focusedMetadataMs = 1_500
const terminationMs = 5_000
const caseReserveMs = 20_000
const fixture = await mkdtemp(
  join(
    process.env.DEVSTATION_NATIVE_PROBE_ROOT || tmpdir(),
    "devstation-native-execution-"
  )
)
const exec = promisify(execFile)
const utility = "Microsoft.PowerShell.Utility"
const inboxModules = join(dirname(powershell), "Modules")
const psQuote = (value) => "'" + value.replaceAll("'", "''") + "'"
const filter =
  /^(?:DEVSTATION_|DAEMON_|(?:TEST_)?DATABASE_URL$|DIRECT_URL$|PGPASSWORD$|PRISMA_)/i

async function digest(file) {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex")
}

// Use the same compiled JS wrapper for both helpers and pin the executable it
// resolves in each disposable layout.
async function loadHelper(label, binary) {
  const base = join(fixture, label)
  const fixtureModule = join(base, "src", "terminals", "native.mjs")
  const helper = join(base, "windows", helperName)
  await mkdir(dirname(fixtureModule), { recursive: true })
  await mkdir(dirname(helper), { recursive: true })
  await copyFile(wrapper, fixtureModule)
  await copyFile(binary, helper)
  assert.equal(await digest(helper), await digest(binary))
  return (await import(pathToFileURL(fixtureModule).href)).NativeTerminal
}

function inheritedEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !filter.test(key))
  )
}

function keepFrom(target, source, keys) {
  const result = { ...target }
  for (const key of keys) {
    for (const match of Object.keys(result).filter(
      (name) => name.toUpperCase() === key
    ))
      delete result[match]
    const entry = Object.entries(source).find(
      ([name]) => name.toUpperCase() === key
    )
    if (entry) result[entry[0]] = entry[1]
  }
  return result
}

async function waitFor(check, timeout) {
  const until = performance.now() + timeout
  while (!check()) {
    const remaining = until - performance.now()
    if (remaining <= 0) return false
    await delay(Math.min(25, remaining))
  }
  return true
}

async function compileObserver() {
  const source = join(fixture, "ConsoleSnapshot.cs")
  const executable = join(fixture, "ConsoleSnapshot.exe")
  await writeFile(
    source,
    `
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

class ConsoleSnapshot {
    [StructLayout(LayoutKind.Explicit, Size=20)]
    struct InputRecord {
        [FieldOffset(0)] public ushort Type;
        [FieldOffset(4)] public int KeyDown;
        [FieldOffset(10)] public ushort VirtualKey;
    }
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetConsoleMode(SafeFileHandle handle, out uint mode);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetNumberOfConsoleInputEvents(SafeFileHandle handle, out uint count);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool PeekConsoleInputW(SafeFileHandle handle, [Out] InputRecord[] rows, uint length, out uint read);
    [DllImport("kernel32.dll")] static extern uint GetConsoleCP();
    [DllImport("kernel32.dll")] static extern uint GetConsoleOutputCP();
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint GetShortPathName(string path, StringBuilder result, uint size);

    static void Main(string[] args) {
        if (args.Length == 2 && args[0] == "--short-path") {
            var path = new StringBuilder(32768);
            uint length = GetShortPathName(args[1], path, (uint)path.Capacity);
            if (length != 0 && length < path.Capacity) {
                Console.OutputEncoding = new UTF8Encoding(false);
                Console.WriteLine(path);
            }
            return;
        }
        uint pid;
        if (args.Length != 1 || !uint.TryParse(args[0], out pid) || pid == 0) return;
        var output = Console.Out;
        using (var process = Process.GetProcessById((int)pid)) {
            output.WriteLine("cpuMs=" + (long)process.TotalProcessorTime.TotalMilliseconds);
            output.WriteLine("threads=" + process.Threads.Count);
        }
        FreeConsole();
        if (!AttachConsole(pid)) {
            output.WriteLine("attachError=" + Marshal.GetLastWin32Error());
            return;
        }
        try {
            output.WriteLine("inputCP=" + GetConsoleCP());
            output.WriteLine("outputCP=" + GetConsoleOutputCP());
            using (var handle = CreateFile("CONIN$", 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
                uint mode, count, read;
                if (GetConsoleMode(handle, out mode)) output.WriteLine("inputMode=" + mode);
                if (GetNumberOfConsoleInputEvents(handle, out count)) output.WriteLine("pendingEvents=" + count);
                var records = new InputRecord[32];
                if (PeekConsoleInputW(handle, records, (uint)records.Length, out read)) {
                    uint enters = 0;
                    for (int i=0; i<read; i++)
                        if (records[i].Type == 1 && records[i].KeyDown != 0 && records[i].VirtualKey == 13) enters++;
                    output.WriteLine("sampledEvents=" + read);
                    output.WriteLine("pendingEnterInSample=" + enters);
                }
            }
        } finally {
            FreeConsole();
        }
    }
}
`
  )
  try {
    await exec(
      compiler,
      [
        "/nologo",
        "/warnaserror+",
        "/optimize+",
        "/platform:x64",
        `/out:${executable}`,
        source,
      ],
      {
        timeout: 15_000,
        windowsHide: true,
        env: controlledEnvironment(fixture),
      }
    )
    return executable
  } catch {
    return undefined
  }
}

async function consoleSnapshot(observer, terminal) {
  if (!observer || !terminal.pid) return { available: false }
  try {
    const { stdout } = await exec(observer, [String(terminal.pid)], {
      timeout: 1_500,
      windowsHide: true,
      cwd: fixture,
      env: controlledEnvironment(fixture),
    })
    const fields =
      /^(cpuMs|threads|attachError|inputCP|outputCP|inputMode|pendingEvents|sampledEvents|pendingEnterInSample)=(\d+)$/m
    const entries = stdout
      .split(/\r?\n/)
      .map((line) => line.match(fields))
      .filter(Boolean)
      .map(([, key, value]) => [key, Number(value)])
    return { available: entries.length > 0, ...Object.fromEntries(entries) }
  } catch {
    return { available: false }
  }
}

async function shortPath(observer, path) {
  if (!observer) return undefined
  const result = await exec(observer, ["--short-path", path], {
    encoding: "utf8",
    timeout: 1_500,
    windowsHide: true,
    env: controlledEnvironment(fixture),
  }).catch(() => undefined)
  const alias = result?.stdout.trim()
  if (!alias || alias.toLowerCase() === path.toLowerCase()) return undefined
  assert.equal(
    (await realpath(alias)).toLowerCase(),
    (await realpath(path)).toLowerCase()
  )
  return alias
}

function observe(Terminal, options, statement, marker) {
  const terminal = new Terminal(options)
  const output = terminalOutputSummary(marker, statement)
  const receipts = []
  let exit
  terminal.on("data", (bytes) => output.observe(bytes))
  terminal.on("inputAccepted", (bytes) => receipts.push(bytes))
  terminal.once("exit", (code, verified) => {
    exit = { code, verified }
  })
  return { terminal, output, receipts, getExit: () => exit }
}

async function runCase(config, observer) {
  const started = performance.now()
  const workDeadline = focused ? started + focusedWorkMs : Infinity
  const waitForWork = (check, timeout) =>
    waitFor(check, Math.min(timeout, workDeadline - performance.now()))
  const { Terminal } = config
  const metadataToken = `META_${randomBytes(5).toString("hex")}`
  const metadataCommand = `[Console]::WriteLine(('META_'+'${metadataToken.slice(5)}'+':'+$PSVersionTable.PSVersion+':'+(Get-Module PSReadLine).Version+':'+[Console]::InputEncoding.CodePage+':'+[Console]::OutputEncoding.CodePage))`
  const statement =
    config.statement ??
    (config.hostOutput
      ? "[Console]::WriteLine(12345 + 67890)"
      : "Write-Output (12345 + 67890)")
  const { terminal, output, receipts, getExit } = observe(
    Terminal,
    {
      executable: powershell,
      arguments: config.noninteractive
        ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", statement]
        : ["-NoLogo", "-NoProfile"],
      cwd: config.cwd,
      env: config.env,
      columns: config.columns,
      rows: config.rows,
    },
    statement,
    config.marker ?? "80235"
  )
  let phase = "helper startup"
  let exited
  let firstSend
  let enterDelayMs
  let shellState
  let beforeInput
  let result
  let metadata
  let pidFile
  let discovery
  const caseInfo = {
    case: config.name,
    changedFrom: config.changedFrom,
    helper: config.helper,
    columns: config.columns,
    rows: config.rows,
    readiness: config.readiness,
    focus: config.focus === true,
    modulePath: config.modulePath,
    input: config.noninteractive
      ? "startup command"
      : (config.split ?? "combined"),
  }
  try {
    assert.ok(await waitForWork(() => terminal.pid || getExit(), 5_000))
    assert.ok(terminal.pid)
    if (!config.noninteractive) {
      phase = config.readiness
      if (config.readiness === "prompt")
        assert.ok(await waitForWork(() => output.summary.prompt, 5_000))
      if (config.snapshot)
        beforeInput = await consoleSnapshot(observer, terminal)
      phase = "input receipt"
      firstSend = performance.now()
      const focusReceipts = config.focus ? [3] : []
      if (config.focus) assert.ok(terminal.write(Buffer.from("\x1b[I")))
      if (config.split) {
        assert.ok(terminal.write(Buffer.from(statement)))
        if (config.split === "receipt")
          assert.ok(
            await waitForWork(
              () => receipts.length === focusReceipts.length + 1,
              3_000
            )
          )
        if (config.split === "echo")
          assert.ok(await waitForWork(() => output.summary.completeEcho, 3_000))
        enterDelayMs = Math.round(performance.now() - firstSend)
        output.markEnter()
        assert.ok(terminal.write(Buffer.from("\r")))
      } else {
        enterDelayMs = 0
        output.markEnter()
        assert.ok(terminal.write(Buffer.from(statement + "\r")))
      }
      const expectedReceipts = config.split
        ? [...focusReceipts, Buffer.byteLength(statement), 1]
        : [...focusReceipts, Buffer.byteLength(statement) + 1]
      assert.ok(
        await waitForWork(
          () => receipts.length === expectedReceipts.length,
          3_000
        )
      )
      assert.deepEqual(receipts, expectedReceipts)
    }
    phase = "execution"
    result = await waitForWork(() => output.summary.result, 5_000)
    const executionWindowMs = Math.round(
      performance.now() - (firstSend ?? started)
    )
    if (config.discovery) {
      discovery = await readDiscovery(config.discovery)
      result &&= Object.values(discovery).every(
        (value) => value !== "unavailable"
      )
    }
    if (config.pidFile) {
      const contents = await readFile(config.pidFile, "utf8").catch((error) => {
        if (error.code === "ENOENT") return undefined
        throw error
      })
      pidFile =
        contents === undefined
          ? "missing"
          : /^\d+\r?\n?$/.test(contents) &&
              Number(contents.trim()) === terminal.pid
            ? "matches live shell"
            : "invalid or mismatched"
      result &&= pidFile === "matches live shell"
      if (result) process.kill(terminal.pid, 0)
    }
    const evidence = { ...output.summary }
    const inputReceipts = [...receipts]
    if (config.snapshot || !result)
      shellState = await consoleSnapshot(observer, terminal)
    if (result && !config.noninteractive) {
      terminal.write(Buffer.from(metadataCommand + "\r"))
      await waitFor(
        () => {
          metadata = output.matchSuffix(
            metadataToken,
            /^:([\d.]+):([\d.]*):(\d+):(\d+)(?=\r?\n)/
          )
          return metadata
        },
        focused ? focusedMetadataMs : 3_000
      )
    }
    if (result) phase = "passed"
    console.log(
      "Native execution case:",
      JSON.stringify({
        ...caseInfo,
        phase,
        startupToInputMs: firstSend && Math.round(firstSend - started),
        enterDelayMs,
        executionWindowMs,
        receipts: inputReceipts,
        output: evidence,
        pidFile,
        discovery,
        consoleBeforeInput: beforeInput ?? null,
        consoleAfterExecutionWindow: shellState ?? null,
        interactive: config.noninteractive
          ? "not applicable"
          : metadata
            ? {
                powershell: metadata[0],
                psReadLine: metadata[1] || "not loaded",
                inputCP: Number(metadata[2]),
                outputCP: Number(metadata[3]),
              }
            : "unavailable",
      })
    )
  } catch (error) {
    if (error.code !== "ERR_ASSERTION" && error.code !== "ESRCH") throw error
    console.log(
      "Native execution case:",
      JSON.stringify({
        ...caseInfo,
        phase,
        receipts,
        output: output.summary,
        discovery,
        interactive: "unavailable",
      })
    )
  } finally {
    try {
      if (!getExit()) terminal.terminate()
      const exitedInTime = await waitFor(() => getExit(), terminationMs)
      if (!exitedInTime) {
        terminal.force()
        await waitFor(() => getExit(), terminationMs)
      }
      if (terminal.pid)
        assert.throws(() => process.kill(terminal.pid, 0), { code: "ESRCH" })
      assert.ok(
        getExit()?.verified,
        "Native supervisor did not verify test-owned cleanup"
      )
      exited = true
      if (focused && !exitedInTime)
        throw new Error("Native supervisor exceeded its termination deadline")
    } finally {
      console.log(
        "Native execution cleanup:",
        JSON.stringify({ case: config.name, verified: exited === true })
      )
    }
  }
  return phase === "passed"
}

function modulePathKinds(env) {
  const value = Object.entries(env).find(
    ([key]) => key.toUpperCase() === "PSMODULEPATH"
  )?.[1]
  if (value === undefined) return { state: "unset" }
  const kinds = value
    .split(";")
    .filter(Boolean)
    .map((entry) => {
      const path = entry.toLowerCase().replaceAll("/", "\\").replace(/\\+$/, "")
      if (path === inboxModules.toLowerCase()) return "inbox"
      if (/\\windowspowershell\\modules$/.test(path))
        return "windows-powershell"
      if (/\\powershell\\(?:[^\\]+\\)?modules$/.test(path))
        return "powershell-7-style"
      return "other"
    })
  return { state: value === "" ? "empty" : "present", kinds }
}

async function discoveryProbe(kind) {
  const nonce = randomBytes(5).toString("hex")
  const script = join(fixture, `module-${nonce}.ps1`)
  const log = join(fixture, `module-${nonce}.txt`)
  const marker = `DONE_${nonce}`
  const report = (name, value) =>
    `[IO.File]::AppendAllText(${psQuote(log)}, ('${name}:'+(${value})+[Environment]::NewLine))`
  // Record sanitized partial observations before each potentially blocked lookup.
  const classify = `function modKind($p) {
    if (!$p) { return 'none' }
    if ($p -match ('^'+[regex]::Escape($PSHOME+'\\Modules')+'(?:\\\\|$)')) { return 'inbox' }
    if ($p -match '\\\\WindowsPowerShell\\\\Modules(?:\\\\|$)') { return 'windows-powershell' }
    if ($p -match '\\\\PowerShell\\\\(?:[^\\\\]+\\\\)?Modules(?:\\\\|$)') { return 'powershell-7-style' }
    return 'other'
  }`
  const initial = [
    classify,
    "$roots=foreach($p in ($env:PSModulePath -split ';')) { modKind $p }",
    report("search", "$roots -join ','"),
    "$loaded=foreach($m in (Microsoft.PowerShell.Core\\Get-Module -Name Microsoft.PowerShell.Utility,PSReadLine)) { $m.Name+'@'+$m.Version+'@'+(modKind $m.Path) }",
    report("loaded", "$loaded -join ','"),
  ]
  const observe =
    kind === "inventory"
      ? "$seen=foreach($m in (Microsoft.PowerShell.Core\\Get-Module -ListAvailable -Name Microsoft.PowerShell.Utility,PSReadLine)) { $m.Name+'@'+$m.Version+'@'+(modKind $m.Path) }"
      : "$c=Microsoft.PowerShell.Core\\Get-Command -Name Write-Output -ErrorAction Stop; $seen=$c.Name+'@'+$c.CommandType+'@'+$c.ModuleName+'@'+$c.Module.Version+'@'+(modKind $c.Module.Path)"
  await writeFile(
    script,
    [
      "$ErrorActionPreference='Stop'",
      ...initial,
      observe,
      report(kind, "$seen -join ','"),
      `[Console]::WriteLine(('DONE_'+'${nonce}'))`,
    ].join("\r\n"),
    { flag: "wx" }
  )
  return {
    statement: `& ([scriptblock]::Create([IO.File]::ReadAllText(${psQuote(script)})))`,
    marker,
    discovery: { log, kind },
  }
}

async function readDiscovery({ log, kind }) {
  const contents = await readFile(log, "utf8").catch((error) => {
    if (error.code === "ENOENT") return ""
    throw error
  })
  const fields = new Map(
    Array.from(
      contents.matchAll(/^(\w+):([A-Za-z0-9.,@-]{0,1024})\r?$/gm),
      ([, name, value]) => [name, value || "none"]
    )
  )
  return Object.fromEntries(
    ["search", "loaded", kind].map((name) => [
      name,
      fields.get(name) ?? "unavailable",
    ])
  )
}

async function moduleResolutionCases(base, testTerminal, inherited, filtered) {
  const unset = keepFrom(base.env, filtered, ["PSMODULEPATH"])
  const restored = keepFrom(unset, inherited, ["PSMODULEPATH"])
  const environments = {
    inherited: keepFrom(base.env, inherited, ["PSMODULEPATH"]),
    unset,
    restored,
    "inbox-only": { ...unset, PSModulePath: inboxModules },
  }
  const ordinary = "Write-Output (12345 + 67890)"
  const consoleOutput = "[Console]::WriteLine(12345 + 67890)"
  const qualified = `${utility}\\${ordinary}`
  const trustedImport = `$ErrorActionPreference='Stop'; Import-Module -Name ${psQuote(join(inboxModules, utility, utility + ".psd1"))}; ${qualified}`
  const cases = []
  const append = (name, environment, statement, extra = {}) => {
    const env = environments[environment]
    cases.push({
      ...base,
      name,
      changedFrom: base.name,
      env,
      modulePath: environment,
      statement,
      ...extra,
    })
  }
  const hasInheritedPath = modulePathKinds(inherited).state !== "unset"
  const modes = Object.keys(environments)
  for (const [round, order] of [
    [1, modes],
    [2, [...modes].reverse()],
  ]) {
    for (const mode of order)
      append(
        `module-${mode}-${round}`,
        mode,
        ordinary,
        (mode === "inherited" || mode === "restored") && !hasInheritedPath
          ? { unavailable: "No inherited PSModulePath" }
          : {}
      )
  }
  append("tested-helper-inherited", "inherited", ordinary, {
    Terminal: testTerminal,
    helper: "tested",
    changedFrom: "module-inherited-1",
    unavailable: hasInheritedPath ? undefined : "No inherited PSModulePath",
  })
  append("tested-helper-unset", "unset", ordinary, {
    Terminal: testTerminal,
    helper: "tested",
    changedFrom: "module-unset-1",
  })
  for (const [name, command] of Object.entries({
    expression: "12345 + 67890",
    console: consoleOutput,
    qualified,
    "trusted-import": trustedImport,
  }))
    append(`interactive-${name}`, "unset", command)
  for (const [name, mode, kind] of [
    ["inherited-discovery", "inherited", "command"],
    ["unset-discovery", "unset", "command"],
    ["inbox-discovery", "inbox-only", "command"],
    ["unset-inventory", "unset", "inventory"],
  ]) {
    append(name, mode, undefined, await discoveryProbe(kind))
  }
  for (const method of ["out-file", "dotnet-file"]) {
    const nonce = randomBytes(6).toString("hex")
    const pidFile = join(fixture, `${method}-${nonce}.txt`)
    const write =
      method === "out-file"
        ? `$PID | Out-File -LiteralPath ${psQuote(pidFile)} -Encoding ascii -NoClobber -ErrorAction Stop`
        : `$f=[IO.File]::Open(${psQuote(pidFile)},'CreateNew','Write'); try { $b=[Text.Encoding]::ASCII.GetBytes($PID.ToString()); $f.Write($b,0,$b.Length) } finally { $f.Dispose() }`
    append(
      method,
      "unset",
      `$ErrorActionPreference='Stop'; ${write}; [Console]::WriteLine(('DONE_'+'${nonce}'))`,
      { pidFile, marker: `DONE_${nonce}` }
    )
  }
  for (const [name, command] of Object.entries({
    ordinary,
    console: consoleOutput,
    qualified,
    "trusted-import": trustedImport,
  }))
    append(`startup-${name}`, "unset", command, {
      noninteractive: true,
      split: undefined,
    })
  append("startup-inherited", "inherited", ordinary, {
    noninteractive: true,
    split: undefined,
    changedFrom: "startup-ordinary",
    unavailable: hasInheritedPath ? undefined : "No inherited PSModulePath",
  })
  return cases
}

try {
  assert.equal(process.versions.node, nodeRelease.version)
  await verifyNodeExecutable(join(runtime, "node", "node.exe"))
  const manifest = JSON.parse(
    await readFile(join(runtime, "runtime-manifest.json"), "utf8")
  )
  for (const entry of [helperEntry, wrapperEntry, "build-info.json"])
    assert.equal(
      await digest(join(runtime, entry)),
      manifest.files.find((file) => file.path === entry)?.sha256,
      `Packaged hash mismatch for ${entry}`
    )
  const test = await loadHelper("test", workspaceHelper)
  const pkg = await loadHelper("packaged", packagedHelper)
  const testSha256 = await digest(workspaceHelper)
  const packageSha256 = await digest(packagedHelper)
  const metadata = JSON.parse(
    await readFile(join(runtime, "build-info.json"), "utf8")
  )
  const appFixture = join(
    fixture,
    "DevStation installé 日本語",
    "Log Project Unicode"
  )
  const temp = join(fixture, "package profile")
  const shellHome = join(temp, "terminal-profile")
  await mkdir(appFixture, { recursive: true })
  const roaming = join(shellHome, "AppData", "Roaming")
  await mkdir(roaming, { recursive: true })
  const observer = await compileObserver()
  const projectPath = await realpath(appFixture)
  const projectAlias = focused
    ? undefined
    : await shortPath(observer, projectPath)
  const inherited = inheritedEnvironment()
  const filtered = controlledEnvironment(temp)
  const inheritedHomes = ["USERPROFILE", "APPDATA", "LOCALAPPDATA"]
  const base = {
    name: "test-helper",
    Terminal: test,
    helper: "tested",
    cwd: homedir(),
    env: inherited,
    columns: 120,
    rows: 30,
    readiness: "helper-ready",
  }
  const cases = [base]
  const add = (parent, name, change) => {
    const next = { ...parent, ...change, name, changedFrom: parent.name }
    cases.push(next)
    return next
  }
  const packaged = add(base, "packaged-helper", {
    Terminal: pkg,
    helper: "packaged",
  })
  const cwd = add(packaged, "project-cwd", { cwd: projectPath })
  const allowlist = add(cwd, "allowlisted-environment", {
    env: keepFrom(filtered, inherited, [
      ...inheritedHomes,
      "TEMP",
      "TMP",
      "PATH",
      "PSMODULEPATH",
    ]),
  })
  const path = add(allowlist, "restricted-path", {
    env: keepFrom(allowlist.env, filtered, ["PATH"]),
  })
  const modules = add(path, "default-module-search", {
    env: keepFrom(path.env, filtered, ["PSMODULEPATH"]),
  })
  const temps = add(modules, "isolated-temp", {
    env: keepFrom(modules.env, filtered, ["TEMP", "TMP"]),
  })
  const profile = add(temps, "synthetic-profile", {
    env: {
      ...keepFrom(temps.env, filtered, inheritedHomes),
      USERPROFILE: shellHome,
      APPDATA: roaming,
      PSREADLINE_HISTORY_SAVE: "0",
    },
  })
  const prompt = add(profile, "prompt-ready", { readiness: "prompt" })
  add(prompt, "100x30", { columns: 100 })
  const narrow = add(prompt, "101x11", { columns: 101, rows: 11 })
  add(narrow, "split-immediate", { split: "immediate" })
  const split = add(narrow, "split-after-receipt", { split: "receipt" })
  add(split, "split-after-echo", { split: "echo" })
  if (
    Object.keys(inherited).some((key) => key.toUpperCase() === "PSMODULEPATH")
  )
    add(split, "restore-module-search-only", {
      env: keepFrom(split.env, inherited, ["PSMODULEPATH"]),
    })
  else
    add(split, "restore-module-search-only", {
      unavailable: "No inherited PSModulePath",
    })
  add(split, "split-with-focus-report", { focus: true })
  add(
    split,
    "short-alias-cwd",
    projectAlias
      ? { cwd: projectAlias }
      : {
          unavailable:
            "No distinct short alias for the test-owned working directory",
        }
  )
  add(split, "console-observer-control", { snapshot: true })
  add(split, "host-output", { hostOutput: true })
  add(split, "startup-command-control", {
    split: undefined,
    noninteractive: true,
  })
  console.log(
    "Native execution configuration:",
    JSON.stringify({
      os: release(),
      node: process.versions.node,
      csc: metadata.toolchain?.csc,
      packageSourceCommit: metadata.sourceCommit,
      packageDirty: metadata.dirty,
      testHelperSha256: testSha256,
      packagedHelperSha256: packageSha256,
      helperHashesMatch: testSha256 === packageSha256,
      packagedWrapperSha256: await digest(wrapper),
      inheritedModulePathPresent: Object.keys(inherited).some(
        (key) => key.toUpperCase() === "PSMODULEPATH"
      ),
      inheritedModulePath: modulePathKinds(inherited),
      controlledModulePath: modulePathKinds(filtered),
      suite: focused ? "module-resolution" : "baseline",
      observerAvailable: Boolean(observer),
    })
  )
  let failures = 0
  let incomplete = false
  const selectedCases = focused
    ? await moduleResolutionCases(split, test, inherited, filtered)
    : cases
  for (const config of selectedCases) {
    if (config.unavailable) {
      console.log(
        "Native execution case:",
        JSON.stringify({
          case: config.name,
          helper: config.helper,
          changedFrom: config.changedFrom,
          phase: "unavailable",
          reason: config.unavailable,
        })
      )
      incomplete ||= focused
      continue
    }
    if (performance.now() >= diagnosticDeadline - caseReserveMs) {
      console.log(
        "Native execution case:",
        JSON.stringify({
          case: config.name,
          phase: "diagnostic budget exhausted",
        })
      )
      incomplete = true
      continue
    }
    if (!(await runCase(config, observer))) failures++
  }
  if (incomplete)
    throw new Error(
      "Native comparison has unavailable or unexecuted required cases"
    )
  // CI may continue to the full acceptance check only after verified cleanup.
  if (failures) process.exitCode = 10
} finally {
  assert.ok(basename(fixture).startsWith("devstation-native-execution-"))
  await rm(fixture, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  })
}
