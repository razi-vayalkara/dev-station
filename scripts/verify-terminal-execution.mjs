import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { lstat, readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import {
  hasTerminalInputReceipts,
  terminalOutputSummary,
} from "./verify-terminal-input-trace.mjs"

const powershell = join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe"
)
const focusIn = Buffer.from("\x1b[I")
export const dimensions = { columns: 101, rows: 11 }
const quote = (path) => "'" + path.replaceAll("'", "''") + "'"

export async function pollProbe(check, timeout = 5_000) {
  const deadline = Date.now() + timeout
  do {
    if (await check()) return true
    await delay(50)
  } while (Date.now() < deadline)
  return false
}

class ProbeDeadline extends Error {}

function probeWindow(deadline) {
  const end = Math.min(deadline, Date.now() + 18_000)
  const timeout = (limit = 5_000) => {
    const remaining = end - Date.now()
    if (remaining <= 0) throw new ProbeDeadline()
    return Math.min(limit, remaining)
  }
  return {
    timeout,
    poll: (check, limit) => pollProbe(check, timeout(limit)),
  }
}

async function shortPath(path) {
  const { stdout } = await promisify(execFile)(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference = 'Stop'
Add-Type -Name PathProbe -Namespace DevStation -MemberDefinition @'
[DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
public static extern uint GetShortPathName(string path, System.Text.StringBuilder result, uint size);
'@
$buffer = New-Object System.Text.StringBuilder 32768
$length = [DevStation.PathProbe]::GetShortPathName($env:DEVSTATION_FIXTURE_PATH, $buffer, $buffer.Capacity)
if (!$length -or $length -ge $buffer.Capacity) { throw 'Short alias unavailable' }
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding
$buffer.ToString()`,
    ],
    {
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        DEVSTATION_FIXTURE_PATH: path,
      },
    }
  )
  const alias = stdout.trim()
  if (alias.toLowerCase() === path.toLowerCase()) return undefined
  assert.equal(
    (await realpath(alias)).toLowerCase(),
    (await realpath(path)).toLowerCase()
  )
  return alias
}

function markerProbe(name, padding = 0) {
  const nonce = randomBytes(5).toString("hex")
  return {
    name,
    statement:
      `Write-Output ('DS_'+'${nonce}')` +
      (padding ? ` # ${"x".repeat(padding)}` : ""),
    marker: `DS_${nonce}`,
  }
}

export async function executionProbes(root) {
  const alias = await shortPath(root).catch(() => undefined)
  const pidProbe = (name, file, operand, combined = false) => {
    const nonce = randomBytes(5).toString("hex")
    const prefix = `DEL_${nonce}:`
    return {
      name,
      pidPath: join(root, file),
      statement:
        `$PID | Out-File -LiteralPath ${quote(operand)} -Encoding ascii -NoClobber -ErrorAction Stop` +
        (combined ? `; Write-Output ('DEL_'+'${nonce}:'+$PID)` : ""),
      marker: combined ? prefix : undefined,
    }
  }
  const pidFilename = "delete-pid-" + randomBytes(6).toString("hex") + ".txt"
  const metadata = markerProbe("shell-metadata")
  metadata.statement = metadata.statement.replace(
    /\)$/,
    "+':'+$PSVersionTable.PSVersion+':'+(Get-Module PSReadLine).Version+':'+[Console]::InputEncoding.CodePage+':'+[Console]::OutputEncoding.CodePage)"
  )
  metadata.metadata = true
  const mode = markerProbe("console-mode-between-reads")
  mode.statement =
    'Add-Type -Name Mode -Namespace DS -MemberDefinition \'[DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int n); [DllImport("kernel32.dll")] public static extern bool GetConsoleMode(IntPtr h, out uint m);\'; $m=[uint32]0; if ([DS.Mode]::GetConsoleMode([DS.Mode]::GetStdHandle(-10),[ref]$m)) { ' +
    mode.statement.replace(/\)$/, "+':'+$m)") +
    " }"
  mode.consoleMode = true
  return [
    {
      name: "arithmetic",
      statement: "Write-Output (12345 + 67890)",
      marker: "80235",
    },
    markerProbe("unique-output"),
    markerProbe("wrap-170", 170),
    markerProbe("wrap-380", 380),
    { ...markerProbe("wrap-380-split", 380), split: true },
    pidProbe("pid-relative-ascii", "ascii-pid.txt", "ascii-pid.txt"),
    pidProbe(
      "pid-absolute-spaces",
      "space pid.txt",
      join(root, "space pid.txt")
    ),
    alias
      ? pidProbe(
          "pid-short-alias",
          "alias-pid.txt",
          join(alias, "alias-pid.txt")
        )
      : { name: "pid-short-alias", unavailable: "short alias unavailable" },
    pidProbe(
      "pid-unicode",
      "pid installé 日本語.txt",
      join(root, "pid installé 日本語.txt")
    ),
    pidProbe("combined", pidFilename, join(root, pidFilename), true),
    metadata,
    mode,
  ]
}

export async function probePid(path) {
  if (!path) return "not requested"
  try {
    const value = (await readFile(path, "utf8")).match(/^([1-9]\d{0,9})\r?\n$/)
    if (!value || Number(value[1]) > 0xffffffff) return "malformed"
    const pid = Number(value[1])
    process.kill(pid, 0)
    return pid
  } catch (error) {
    if (error.code === "ENOENT") return "missing"
    if (error.code === "ESRCH") return "not live"
    return "unreadable"
  }
}

export function statementParts(probe) {
  return probe.split
    ? [probe.statement.slice(0, 90), probe.statement.slice(90)]
    : [probe.statement]
}

export function probeOutput(probe) {
  const output = terminalOutputSummary(probe.marker ?? "", probe.statement)
  let metadata
  return {
    ...output,
    observe(bytes) {
      output.observe(bytes)
      if (probe.metadata || probe.consoleMode) {
        const pattern = probe.metadata
          ? /^:([\d.]+):([\d.]*):(\d+):(\d+)(?=\r?\n)/
          : /^:(\d+)(?=\r?\n)/
        metadata ??= output.matchSuffix(probe.marker, pattern)
      }
    },
    diagnostics() {
      return {
        ...output.summary,
        ...(probe.metadata && {
          powershell: metadata?.[0] ?? "unavailable",
          psReadLine: metadata ? metadata[1] || "not loaded" : "unavailable",
          inputCodePage: metadata ? Number(metadata[2]) : "unavailable",
          outputCodePage: metadata ? Number(metadata[3]) : "unavailable",
        }),
        ...(probe.consoleMode && {
          consoleModeBetweenReads: metadata
            ? Number(metadata[0])
            : "unavailable",
        }),
      }
    },
  }
}

export async function verifyNativeProbeControls(
  probes,
  root,
  shellProfile,
  projectId,
  deadline
) {
  const [
    { NativeTerminal },
    { TerminalManager },
    { connectApplicationDatabase, disconnectApplicationDatabase },
  ] = await Promise.all([
    import("../dist/daemon/src/terminals/native.js"),
    import("../dist/daemon/src/terminals/manager.js"),
    import("../dist/lib/persistence/application-database.js"),
  ])
  const controlEnvironment = {
    NODE_ENV: "test",
    USERPROFILE: shellProfile,
    APPDATA: join(shellProfile, "AppData", "Roaming"),
    PSREADLINE_HISTORY_SAVE: "0",
  }
  const saved = Object.fromEntries(
    Object.keys(controlEnvironment).map((key) => [key, process.env[key]])
  )
  Object.assign(process.env, controlEnvironment)
  const arithmetic = probes[0]
  const combined = probes.find(({ name }) => name === "combined")
  try {
    await connectApplicationDatabase()
    for (const mode of ["helper", "manager"]) {
      for (const probe of [
        { ...arithmetic, name: "arithmetic-no-focus" },
        { ...arithmetic, name: "arithmetic-focus", focus: true },
        {
          ...combined,
          pidPath: join(root, `delete-pid-${mode}.txt`),
          statement: combined.statement.replace(
            quote(combined.pidPath),
            quote(join(root, `delete-pid-${mode}.txt`))
          ),
          focus: true,
        },
      ]) {
        if (Date.now() >= deadline) {
          console.log(
            "Terminal execution control:",
            JSON.stringify({
              mode,
              probe: probe.name,
              phase: "diagnostic budget exhausted",
            })
          )
          continue
        }
        const { poll } = probeWindow(deadline)
        const terminal =
          mode === "helper"
            ? new NativeTerminal({
                executable: powershell,
                arguments: ["-NoLogo", "-NoProfile"],
                cwd: root,
                ...dimensions,
                env: Object.fromEntries(
                  Object.entries(process.env).filter(
                    ([key]) =>
                      !/^(?:DEVSTATION_|DAEMON_|(?:TEST_)?DATABASE_URL$|DIRECT_URL$|PGPASSWORD$|PRISMA_)/i.test(
                        key
                      )
                  )
                ),
              })
            : new TerminalManager()
        const output = probeOutput(probe)
        const receipts = []
        let pid
        let session
        let attachment
        let exitVerified
        let nativeExited = false
        let pidFile
        let phase = "ready"
        try {
          if (mode === "helper") {
            terminal.on("data", (bytes) => output.observe(bytes))
            terminal.on("inputAccepted", (bytes) => receipts.push(bytes))
            terminal.once("exit", (_, verified) => {
              nativeExited = true
              exitVerified = verified
            })
            assert.ok(await poll(() => terminal.pid || nativeExited))
            pid = terminal.pid
            assert.ok(pid)
          } else {
            terminal.on("output", (id, _, bytes) => {
              if (!session || session.id === id) output.observe(bytes)
            })
            terminal.on("inputAccepted", (id, bytes) => {
              if (id === session?.id) receipts.push(bytes)
            })
            session = await terminal.create({ dimensions, projectId })
            attachment = terminal.attach(session.id).attachmentId
          }
          assert.ok(await poll(() => output.summary.prompt))
          if (probe.pidPath)
            await assert.rejects(lstat(probe.pidPath), { code: "ENOENT" })
          const send = (bytes) =>
            mode === "helper"
              ? assert.ok(terminal.write(bytes))
              : terminal.input(session.id, attachment, bytes)
          phase = "statement receipt"
          const data = Buffer.from(probe.statement)
          if (probe.focus) send(focusIn)
          send(data)
          const expected = probe.focus ? [3, data.length] : [data.length]
          assert.ok(await poll(() => receipts.length === expected.length))
          assert.deepEqual(receipts, expected)
          phase = "Enter receipt"
          output.markEnter()
          send(Buffer.from("\r"))
          assert.ok(await poll(() => receipts.length === expected.length + 1))
          assert.deepEqual(receipts, [...expected, 1])
          phase = "execution"
          assert.ok(
            await poll(async () => {
              pidFile = await probePid(probe.pidPath)
              return (
                output.summary.result &&
                (!probe.pidPath ||
                  (typeof pidFile === "number" &&
                    (!pid || pid === pidFile) &&
                    output.matchSuffix(probe.marker, /^([1-9]\d*)\b/)?.[0] ===
                      String(pidFile)))
              )
            })
          )
          phase = "passed"
        } catch (error) {
          if (error instanceof ProbeDeadline) phase += " (deadline)"
          // Keep collecting independent cases when cleanup succeeds.
        } finally {
          console.log(
            "Terminal execution control:",
            JSON.stringify({
              mode,
              probe: probe.name,
              phase,
              dimensions,
              receipts,
              output: output.diagnostics(),
              pidFile: typeof pidFile === "number" ? "valid and live" : pidFile,
            })
          )
          let cleaned = false
          try {
            if (mode === "helper") {
              terminal.terminate()
              if (!(await pollProbe(() => nativeExited))) {
                terminal.force()
                await pollProbe(() => nativeExited)
              }
            } else {
              try {
                if (session)
                  exitVerified = (await terminal.terminate(session.id)).exit
                    ?.cleanupVerified
              } finally {
                await terminal.shutdown()
              }
            }
            assert.ok(
              mode !== "helper" || (nativeExited && exitVerified === true),
              "Native control cleanup was unverified"
            )
            assert.ok(
              !session || exitVerified === true,
              "Manager control cleanup was unverified"
            )
            const observedPid =
              pid ?? (typeof pidFile === "number" ? pidFile : undefined)
            if (observedPid)
              assert.throws(() => process.kill(observedPid, 0), {
                code: "ESRCH",
              })
            cleaned = true
          } finally {
            console.log(
              "Terminal execution cleanup:",
              JSON.stringify({ mode, probe: probe.name, verified: cleaned })
            )
          }
        }
      }
    }
  } finally {
    try {
      await disconnectApplicationDatabase()
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }
}

export async function verifyBrowserExecutionProbes({
  probes,
  socket,
  app,
  projectId,
  serviceId,
  api,
  command,
  evaluate,
  navigate,
  see,
  trace,
  deadline,
}) {
  const literal = JSON.stringify
  const route = `/projects/${projectId}/services/${serviceId}`
  await navigate(route)
  await see("Log service", "main")
  const panel = "[data-terminal-panel]"
  const toggle = "footer [data-terminal-panel-toggle]"
  const outputRows = `${panel} .xterm-rows`
  for (const probe of probes) {
    if (probe.unavailable) {
      console.log(
        "Terminal execution probe:",
        JSON.stringify({ probe: probe.name, unavailable: probe.unavailable })
      )
      continue
    }
    const wire = probeOutput(probe)
    if (Date.now() >= deadline) {
      console.log(
        "Terminal execution probe:",
        JSON.stringify({
          probe: probe.name,
          phase: "diagnostic budget exhausted",
          wire: wire.diagnostics(),
        })
      )
      continue
    }
    const { poll, timeout } = probeWindow(deadline)
    const evaluateProbe = (expression) => evaluate(expression, timeout())
    const browserReady = (expression) =>
      poll(() => evaluateProbe(expression).catch(() => false))
    const rendered = (marker) =>
      /^\d+$/.test(marker)
        ? evaluateProbe(
            `[...document.querySelectorAll(${literal(outputRows + " > div")})].some(row => row.textContent.trim() === ${literal(marker)})`
          )
        : evaluateProbe(
            `document.querySelector(${literal(outputRows)})?.textContent.includes(${literal(marker)}) === true`
          )
    const expected = Buffer.from(probe.statement)
    const endpoint = `ws://${app.host}/api/terminals/connect`
    const sockets = new Set()
    let session, attachment, requestId, pidFile
    let phase = "isolate browser page"
    let commandBytes = 0,
      enterSent = false,
      unexpectedInput = false
    let submitting = false,
      disconnected = false,
      renderedResult = false
    const observe = (payload) => {
      try {
        const { method, params } = JSON.parse(payload.toString())
        if (method === "Network.webSocketCreated" && params.url === endpoint)
          sockets.add(params.requestId)
        if (method === "Network.webSocketClosed") {
          sockets.delete(params.requestId)
          if (requestId && requestId === params.requestId) disconnected = true
        }
        if (!sockets.has(params?.requestId) || params.response?.opcode !== 1)
          return
        const frame = JSON.parse(params.response.payloadData)
        if (
          frame.type === "attached" &&
          frame.session?.id === session?.id &&
          frame.session?.instanceId === session?.instanceId
        ) {
          if (
            attachment &&
            (attachment !== frame.attachmentId ||
              requestId !== params.requestId)
          )
            disconnected = true
          else {
            attachment = frame.attachmentId
            requestId = params.requestId
          }
        }
        if (
          !attachment ||
          params.requestId !== requestId ||
          frame.attachmentId !== attachment
        )
          return
        if (
          method === "Network.webSocketFrameReceived" &&
          frame.type === "output"
        )
          wire.observe(Buffer.from(frame.data, "base64"))
        if (
          method !== "Network.webSocketFrameSent" ||
          frame.type !== "input" ||
          !submitting
        )
          return
        const bytes = Buffer.from(frame.data, "base64")
        if (bytes.length === 1 && bytes[0] === 13) {
          enterSent = commandBytes === expected.length && !unexpectedInput
          wire.markEnter()
        } else if (
          bytes.equals(Buffer.from("\x1b[I")) ||
          bytes.equals(Buffer.from("\x1b[O"))
        ) {
          return
        } else if (
          !bytes.equals(
            expected.subarray(commandBytes, commandBytes + bytes.length)
          )
        ) {
          unexpectedInput = true
        } else commandBytes += bytes.length
      } catch {
        // Diagnostic observation must not interrupt the browser.
      }
    }
    socket.on("message", observe)
    try {
      await command("Page.navigate", { url: "about:blank" }, timeout())
      assert.ok(await browserReady('location.href === "about:blank"'))
      phase = "create session"
      timeout()
      const { response, body } = await api("/api/terminals", {
        method: "POST",
        body: JSON.stringify({
          name: `Probe ${probe.name}`,
          projectId,
          dimensions,
        }),
      })
      assert.equal(response.status, 201)
      session = body.data
      const target = {
        id: session.id,
        instanceId: session.instanceId,
        bytes: expected.length,
        sha256: createHash("sha256").update(expected).digest("hex"),
        marker: probe.marker,
        statement: probe.statement,
      }
      await Promise.all([
        trace("web", "arm", target),
        trace("daemon", "arm", target),
      ])
      phase = "page navigation"
      const query = `?execution-probe=${probe.name}`
      await command(
        "Page.navigate",
        { url: new URL(route + query, app).href },
        timeout()
      )
      phase = "page ready"
      assert.ok(
        await browserReady(
          `location.search === ${literal(query)} && document.readyState === "complete"`
        )
      )
      phase = "terminal workspace hydration"
      assert.ok(
        await browserReady(`(() => {
        const toggle = document.querySelector(${literal(toggle)})
        return !!toggle && Object.keys(toggle).some(key => key.startsWith('__reactProps$'))
        })()`)
      )
      await evaluateProbe(`(() => {
        const toggle = document.querySelector(${literal(toggle)})
        if (toggle?.getAttribute("aria-pressed") === "false") toggle.click()
      })()`)
      phase = "terminal selection"
      assert.ok(
        await browserReady(`[...document.querySelectorAll('[data-terminal-session-list] [role=tab][aria-selected=true]')]
        .some(tab => tab.textContent.trim() === ${literal(`Probe ${probe.name}`)})`)
      )
      phase = "attachment and prompt"
      assert.ok(await poll(() => attachment && wire.summary.prompt))
      if (probe.pidPath)
        await assert.rejects(lstat(probe.pidPath), { code: "ENOENT" })
      phase = "browser input"
      assert.ok(
        await evaluateProbe(`(() => {
          const input = document.querySelector(${literal(`${panel} .xterm-helper-textarea`)})
          input?.focus()
          return !!input && input === document.activeElement
        })()`)
      )
      submitting = true
      for (const text of statementParts(probe))
        await command("Input.insertText", { text }, timeout())
      assert.ok(
        await poll(() => commandBytes === expected.length && !unexpectedInput)
      )
      phase = "Enter"
      const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
      await command(
        "Input.dispatchKeyEvent",
        { ...key, type: "rawKeyDown" },
        timeout()
      )
      await command(
        "Input.dispatchKeyEvent",
        { ...key, type: "keyUp" },
        timeout()
      )
      assert.ok(await poll(() => enterSent))
      phase = "execution"
      assert.ok(
        await poll(async () => {
          pidFile = await probePid(probe.pidPath)
          const pid = typeof pidFile === "number" ? pidFile : undefined
          const marker =
            probe.name === "combined" && pid ? probe.marker + pid : probe.marker
          renderedResult = Boolean(marker && (await rendered(marker)))
          const evidence = wire.diagnostics()
          return (
            !disconnected &&
            (!probe.pidPath || pid) &&
            (!probe.marker || (evidence.result && renderedResult)) &&
            (!probe.metadata || evidence.powershell !== "unavailable") &&
            (!probe.consoleMode ||
              typeof evidence.consoleModeBetweenReads === "number")
          )
        })
      )
      phase = "passed"
      await Promise.resolve()
        .then(() => poll(() => wire.summary.promptAfterEnter, 500))
        .catch(() => undefined)
    } catch (error) {
      if (error instanceof ProbeDeadline) phase += " (deadline)"
      // Keep collecting independent probes after an execution failure.
    } finally {
      const [web, native] = await Promise.all([
        trace("web", "snapshot"),
        trace("daemon", "snapshot"),
      ])
      socket.off("message", observe)
      if (
        phase === "passed" &&
        (!hasTerminalInputReceipts(native, expected.length) ||
          (probe.marker && !native?.nativeOutput?.result))
      )
        phase = "native evidence incomplete"
      console.log(
        "Terminal execution probe:",
        JSON.stringify({
          probe: probe.name,
          phase,
          commandBytes,
          enterSent,
          unexpectedInput,
          disconnected,
          pidFile: typeof pidFile === "number" ? "valid and live" : pidFile,
          renderedResult,
          wire: wire.diagnostics(),
          native: native ?? null,
          web: web ?? null,
        })
      )
      let cleaned = false
      try {
        if (session) {
          const path = `/api/terminals/${session.id}`
          await api(path, { method: "DELETE" }).catch(() => undefined)
          assert.ok(
            await pollProbe(
              async () =>
                (await api(path).catch(() => undefined))?.body.data?.exit
                  ?.cleanupVerified
            ),
            "Unverified browser probe cleanup"
          )
        }
        if (typeof pidFile === "number")
          assert.throws(() => process.kill(pidFile, 0), { code: "ESRCH" })
        cleaned = true
      } finally {
        console.log(
          "Terminal execution cleanup:",
          JSON.stringify({
            mode: "browser",
            probe: probe.name,
            verified: cleaned,
          })
        )
      }
    }
  }
}
