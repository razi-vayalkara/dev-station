import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import Database from "better-sqlite3"
import { initializeDevelopmentSqlite } from "../dist/lib/persistence/sqlite-development.mjs"
import { nativeBinding } from "../dist/lib/persistence/sqlite-runtime.mjs"
import { WebSocket as NodeWebSocket } from "ws"
import { pressureProgram, verifyTcp } from "./verify-logs-tcp.mjs"
import {
  measureBodyDeadline,
  measureHeaderDeadlines,
  verifyKeepAlive,
} from "./verify-http-reception.mjs"

const browserPath =
  process.env.DEVSTATION_BROWSER ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
const token = randomBytes(32).toString("base64url")
if (process.env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${token}`)
const nextMode = process.env.DEVSTATION_NEXT_MODE === "dev" ? "dev" : "start"
const packaged = process.argv.includes("--packaged")
const desktopAccount = packaged
  ? JSON.parse(process.env.DEVSTATION_VERIFY_DESKTOP_ACCOUNT ?? "{}")
  : {}
delete process.env.DEVSTATION_VERIFY_DESKTOP_ACCOUNT
if (packaged) {
  assert.equal(nextMode, "start")
  assert.equal(
    process.execPath.toLowerCase(),
    resolve("node/node.exe").toLowerCase()
  )
  await readFile("runtime-manifest.json")
}
const tcpOnly = process.argv.includes("--tcp")
const terminalsOnly = process.argv.includes("--terminals")
const terminalDelete = process.argv.includes("--terminal-delete")
const discoveredRun = process.argv.includes("--discovered-run")
const terminalExecution = process.argv.includes("--terminal-execution-probes")
if (terminalExecution) assert.ok(packaged && !terminalDelete)
const terminalFinal = process.argv.includes("--terminal-final")
const discoveryOnly = process.argv.includes("--discovery")
const nativePickerOnly = process.argv.includes("--native-picker")
const nativeDesktop =
  nativePickerOnly || process.argv.includes("--native-desktop")
const headed = process.argv.includes("--headed")
const fixture = await mkdtemp(join(await realpath(tmpdir()), "devstation-logs-ui-"))
const databaseFile = initializeDevelopmentSqlite(join(fixture, "application.sqlite"), nativeBinding)
const database = new Database(databaseFile, { fileMustExist: true, timeout: 100, nativeBinding })
const terminalTrace = packaged && (terminalDelete || terminalExecution)
const traceImport = terminalTrace
  ? [
      "--import",
      new URL("./verify-terminal-input-trace.mjs", import.meta.url).href,
    ]
  : []
const projectParent = discoveryOnly ? join(fixture, "registered") : fixture
const projectRoot = join(
  projectParent,
  discoveredRun ? "npm Project 日本語" : "Log Project Unicode"
)
let daemon
let next
let browser
let socket
let app
let upstream
let projectId
let serviceId
let nextCommandId = 0
let tokenSeen = false
const pending = new Map()
const browserErrors = []
const hmrReloads = new Set()
let hmrConnected = false
let originalClipboard
let clipboardChanged = false
let isolatedNextDir
const hmrSockets = new Set()

async function waitFor(
  check,
  label,
  timeout = nextMode === "dev" ? 30_000 : 15_000,
  interval = 75
) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      if (await check()) return
    } catch {}
    await delay(interval)
  }
  throw new Error(`Timed out waiting for ${label}`)
}
async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  await new Promise((resolve) => server.close(resolve))
  return port
}

function start(
  executable,
  arguments_,
  environment,
  stdio = "ignore",
  traceRole
) {
  const child = spawn(executable, arguments_, {
    env: traceRole
      ? { ...environment, DEVSTATION_TERMINAL_TRACE_ROLE: traceRole }
      : environment,
    windowsHide: true,
    stdio: traceRole ? [stdio, stdio, stdio, "ipc"] : stdio,
  })
  child.on("error", () => {})
  return child
}

function requestTrace(child, type, data) {
  if (!child?.connected) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const finish = (value) => {
      clearTimeout(timer)
      child.off("message", reply)
      resolve(value)
    }
    const reply = (message) => {
      if (message?.terminalTraceReply === type) finish(message.value)
    }
    const timer = setTimeout(finish, 1_000)
    child.on("message", reply)
    try {
      child.send({ terminalTraceRequest: type, data }, (error) => {
        if (error) finish()
      })
    } catch {
      finish()
    }
  })
}

function startNext(environment) {
  return start(
    process.execPath,
    [
      ...traceImport,
      "--experimental-transform-types",
      packaged ? resolve("scripts/web-server.mjs") : "scripts/web-server.mjs",
      nextMode,
      "--hostname",
      "127.0.0.1",
      "--port",
      app.port,
    ],
    environment,
    nextMode === "dev" || packaged ? "inherit" : "ignore",
    terminalTrace ? "web" : undefined
  )
}

async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null)
    return
  child.kill()
  await waitFor(
    () => child.exitCode !== null || child.signalCode !== null,
    "process shutdown",
    8_000
  )
}

async function api(path, init = {}) {
  const mutation = init.method && init.method !== "GET"
  const response = await fetch(new URL(path, app), {
    ...init,
    headers: {
      Accept: "application/json",
      ...(mutation ? { "X-DevStation-CSRF": "1", Origin: app.origin } : {}),
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
    signal: AbortSignal.timeout(nextMode === "dev" ? 20_000 : 5_000),
  })
  return { response, body: await response.json() }
}

function command(method, params = {}, timeoutMs = 30_000) {
  const id = ++nextCommandId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`DevTools command timed out: ${method}`))
    }, timeoutMs)
    pending.set(id, (message) => {
      clearTimeout(timer)
      pending.delete(id)
      if (message.error) reject(new Error(`DevTools command failed: ${method}`))
      else resolve(message.result)
    })
    socket.send(JSON.stringify({ id, method, params }))
  })
}

async function evaluate(expression, timeoutMs) {
  const result = await command(
    "Runtime.evaluate",
    {
      expression,
      returnByValue: true,
      awaitPromise: true,
    },
    timeoutMs
  )
  assert.ok(
    !result.exceptionDetails,
    `Browser evaluation failed: ${expression}`
  )
  return result.result.value
}

const literal = JSON.stringify
const control = (label, scope = "body") =>
  `([...document.querySelectorAll(${literal(`${scope} :is(button,a)`)})].find(el=>{const name=el.getAttribute('aria-label')||'';return el.getClientRects().length&&(el.textContent.trim()===${literal(label)}||name===${literal(label)}||name.toLowerCase().startsWith(${literal(label.toLowerCase() + " ")})||name.toLowerCase().startsWith(${literal(label.toLowerCase().replace("view logs", "view logs for") + " ")}))}))`
async function click(expression, label) {
  let point
  await waitFor(async () => {
    point = await evaluate(`(() => {
      const element = ${expression}
      if (!element || element.disabled) return
      element.scrollIntoView({ block: 'center' })
      const bounds = element.getBoundingClientRect()
      const x = bounds.x + bounds.width / 2
      const y = bounds.y + bounds.height / 2
      if (element.contains(document.elementFromPoint(x, y))) return { x, y }
    })()`)
    return point
  }, label)
  await command("Input.dispatchMouseEvent", {
    type: "mousePressed",
    button: "left",
    clickCount: 1,
    ...point,
  })
  await command("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    button: "left",
    clickCount: 1,
    ...point,
  })
}
const press = (label, scope) => click(control(label, scope), label)
const pressLabelPrefix = (prefix, scope = "body") =>
  click(
    `([...document.querySelectorAll(${literal(`${scope} :is(button,a)`)})].find(el=>el.getClientRects().length&&el.getAttribute('aria-label')?.startsWith(${literal(prefix)})))`,
    prefix
  )
async function choose(trigger, label) {
  const option = `[...document.querySelectorAll('[data-state=open] [role=option]')].find(item => item.textContent.trim() === ${literal(label)})`
  await waitFor(async () => {
    if (await evaluate(`Boolean(${option})`)) return true
    if (
      !(await evaluate(`(() => {
      const element = ${trigger}
      if (!element || element.disabled || !element.getClientRects().length) return false
      element.focus()
      return document.activeElement === element
    })()`))
    )
      return false
    await command("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "ArrowDown",
      code: "ArrowDown",
      windowsVirtualKeyCode: 40,
    })
    await command("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "ArrowDown",
      code: "ArrowDown",
      windowsVirtualKeyCode: 40,
    })
    return evaluate(`Boolean(${option})`)
  }, `open ${label} selector`)
  await click(option, label)
}
async function see(text, scope = "body") {
  if (text === "View Logs" && scope === "main") {
    await waitFor(
      () =>
        evaluate(
          "!!document.querySelector('main button[aria-label^=\"View logs for \"]')"
        ),
      "View Logs control"
    )
    return
  }
  try {
    await waitFor(
      () =>
        evaluate(
          `document.querySelector(${literal(scope)})?.innerText.includes(${literal(text)})`
        ),
      text
    )
  } catch (error) {
    console.error(
      "Rendered text:",
      await evaluate(
        `document.querySelector(${literal(scope)})?.innerText`
      ).catch(() => "unavailable")
    )
    console.error(
      "Document:",
      await evaluate(
        "({url:location.href,state:document.readyState,html:document.documentElement.outerHTML.slice(0,500)})"
      ).catch(() => "unavailable")
    )
    console.error("Browser errors:", browserErrors)
    if (hmrReloads.size)
      console.error("Development reload reasons:", [...hmrReloads])
    throw error
  }
}
async function openBrowser(profile) {
  const browserEnvironment = { ...process.env, ...desktopAccount }
  delete browserEnvironment.DATABASE_URL
  delete browserEnvironment.TEST_DATABASE_URL
  delete browserEnvironment.DAEMON_AUTH_TOKEN
  delete browserEnvironment.DEVSTATION_ENV_ENCRYPTION_KEY
  browser = spawn(
    browserPath,
    [
      ...(terminalFinal || nativeDesktop || headed ? [] : ["--headless=new"]),
      ...(process.env.DEVSTATION_BROWSER_NO_SANDBOX === "1"
        ? ["--no-sandbox"]
        : []),
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    {
      env: browserEnvironment,
      windowsHide: !(terminalFinal || nativeDesktop || headed),
      stdio: "ignore",
    }
  )
  browser.on("error", () => {})
  let target
  await waitFor(async () => {
    const active = await readFile(
      join(profile, "DevToolsActivePort"),
      "utf8"
    ).catch(() => "")
    if (!active) return false
    target = await fetch(
      `http://127.0.0.1:${active.split(/\r?\n/)[0]}/json/list`
    )
      .then((response) => response.json())
      .then((items) => items.find((item) => item.type === "page"))
    return target
  }, "Edge DevTools")
  socket = new NodeWebSocket(target.webSocketDebuggerUrl)
  await waitFor(
    () => socket.readyState === NodeWebSocket.OPEN,
    "DevTools connection"
  )
  socket.onmessage = ({ data }) => {
    if (data.includes(token)) tokenSeen = true
    const message = JSON.parse(data)
    if (message.id) pending.get(message.id)?.(message)
    if (message.method === "Runtime.exceptionThrown")
      browserErrors.push("uncaught exception")
    if (
      message.method === "Runtime.consoleAPICalled" &&
      message.params.type === "error"
    )
      browserErrors.push("console error")
    if (message.method === "Page.javascriptDialogOpening")
      void command("Page.handleJavaScriptDialog", {
        accept: false,
      }).catch(() => {})
    if (
      message.method === "Network.webSocketCreated" &&
      new URL(message.params.url).pathname === "/_next/hmr"
    )
      hmrSockets.add(message.params.requestId)
    if (
      message.method === "Network.webSocketHandshakeResponseReceived" &&
      message.params.response.status === 101 &&
      hmrSockets.has(message.params.requestId)
    )
      hmrConnected = true
    if (
      nextMode === "dev" &&
      message.method === "Network.webSocketFrameReceived" &&
      message.params.response.opcode === 1
    ) {
      try {
        const frame = JSON.parse(message.params.response.payloadData)
        if (frame.type === "reloadPage")
          hmrReloads.add(
            frame.data === "HMR hash mismatch" ? frame.data : "reload requested"
          )
      } catch {
        /* Ignore non-JSON frames. */
      }
    }
  }
  for (const domain of ["Page", "Runtime", "Network"])
    await command(`${domain}.enable`, {}, 60_000)
  if (terminalFinal || terminalsOnly || terminalDelete || terminalExecution)
    await command("Page.bringToFront")
  await command("Browser.grantPermissions", {
    origin: app.origin,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  }).catch(() => undefined)
}

async function navigate(path) {
  await command(
    "Page.navigate",
    { url: new URL(path, app).href },
    nextMode === "dev" ? 30_000 : 5_000
  )
  await waitFor(
    () =>
      evaluate(
        `location.pathname===${literal(path)}&&!!document.querySelector('main')`
      ),
    path
  )
}

// All clipboard bytes stay in this short-lived process and are never logged.
function clipboard(commandText) {
  const encoded = Buffer.from(
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;" + commandText,
    "utf16le"
  ).toString("base64")
  try {
    return execFileSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-EncodedCommand", encoded],
      {
        encoding: "utf8",
        timeout: 5_000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      }
    ).replace(/\r?\n$/, "")
  } catch {
    throw new Error("Windows clipboard fixture access failed.")
  }
}
function getClipboard() {
  return clipboard("Get-Clipboard -Raw")
}

async function invokeNativeFolderButton(buttonId, selectOutside = false) {
  assert.ok(daemon?.pid && ["1", "2"].includes(buttonId))
  const script = `
    $ErrorActionPreference = 'Stop'
    try {
      Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
      $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${daemon.pid} AND Name = 'DevStation.FolderPicker.exe'")
      if ($children.Count -ne 1) { exit 4 }
      $scope = [Windows.Automation.TreeScope]::Children
      $process = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$children[0].ProcessId)
      $dialogClass = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ClassNameProperty, '#32770')
      $dialog = [Windows.Automation.AndCondition]::new($process, $dialogClass)
      $window = [Windows.Automation.AutomationElement]::RootElement.FindFirst($scope, $dialog)
      if (!$window) { exit 5 }
      Add-Type -Name DialogControls -Namespace DevStationVerification -MemberDefinition '
        [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr GetDlgItem(System.IntPtr dialog, int id);
        [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool IsWindowEnabled(System.IntPtr window);
        [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr window, uint message, System.IntPtr command, System.IntPtr button);
        [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr SendMessageTimeout(System.IntPtr window, uint message, System.IntPtr command, System.IntPtr detail, uint flags, uint timeout, out System.IntPtr result);
      '
      ${
        selectOutside
          ? `
      # The fixture has an initial leaf inside the expanded project. Move to its
      # parent, collapse the project's branch, and move to the adjacent sibling.
      $treeClass = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ClassNameProperty, 'SysTreeView32')
      $tree = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $treeClass)
      if (!$tree -or $tree.Current.NativeWindowHandle -eq 0) { exit 9 }
      $treeHandle = [IntPtr]$tree.Current.NativeWindowHandle
      foreach ($key in @(0x25, 0x25, 0x28)) {
        $reply = [IntPtr]::Zero
        if ([DevStationVerification.DialogControls]::SendMessageTimeout($treeHandle, 0x0100, [IntPtr]$key, [IntPtr]1, 2, 500, [ref]$reply) -eq [IntPtr]::Zero) { exit 9 }
      }
      `
          : ""
      }
      $windowHandle = [IntPtr]$window.Current.NativeWindowHandle
      $buttonHandle = [DevStationVerification.DialogControls]::GetDlgItem($windowHandle, ${buttonId})
      if ($buttonHandle -eq [IntPtr]::Zero -or ![DevStationVerification.DialogControls]::IsWindowEnabled($buttonHandle)) { exit 6 }
      if (![DevStationVerification.DialogControls]::PostMessage($windowHandle, 0x0111, [IntPtr]${buttonId}, $buttonHandle)) { exit 8 }
    } catch {
      Write-Output ($_.Exception.GetBaseException().GetType().FullName)
      exit 7
    }
  `
  const encoded = Buffer.from(script, "utf16le").toString("base64")
  let status, reason
  await waitFor(
    () => {
      try {
        execFileSync(
          "powershell.exe",
          ["-NoLogo", "-NoProfile", "-EncodedCommand", encoded],
          {
            timeout: 3_000,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
            encoding: "utf8",
          }
        )
        return true
      } catch (error) {
        status = error.status
        const detail = error.stdout?.trim()
        reason = /^[A-Za-z.]+Exception$/.test(detail) ? detail : undefined
        return false
      }
    },
    "interactive Windows folder dialog button",
    10_000
  ).catch(() => {
    throw new Error(
      `Could not automate the fixture's Windows dialog (UI Automation exit ${status}${reason ? `, ${reason}` : ""}).`
    )
  })
}

function runtimeMemory(label) {
  const ids = [next?.pid, daemon?.pid].filter(Boolean)
  const command = `[Console]::OutputEncoding=[Text.Encoding]::UTF8;Get-Process -Id ${ids.join(",")} | Select-Object Id,WorkingSet64,PrivateMemorySize64 | ConvertTo-Json -Compress`
  const encoded = Buffer.from(command, "utf16le").toString("base64")
  const output = execFileSync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-EncodedCommand", encoded],
    { encoding: "utf8", timeout: 5_000, windowsHide: true }
  )
  console.log(`runtime_memory_${label}=${output.trim()}`)
}

async function verifyCombinedTerminalAndLogs(logsPath) {
  const created = await api("/api/terminals", {
    method: "POST",
    body: JSON.stringify({
      name: "Combined pressure shell",
      dimensions: { columns: 100, rows: 24 },
    }),
  })
  assert.equal(created.response.status, 201)
  const terminalId = created.body.data.id
  const ticket = await api(`/api/terminals/${terminalId}/attach`, {
    method: "POST",
    body: "{}",
  })
  assert.equal(ticket.response.status, 200)
  const before = (await api(logsPath)).body.data.execution.latestSequence
  let markerSeen = false
  let receptionMarkerSeen = false
  let attachmentId
  let terminalTail = ""
  const terminal = new NodeWebSocket(
    `ws://${app.host}/api/terminals/connect`,
    ["devstation-terminal-v1", ticket.body.data.ticket],
    { origin: app.origin }
  )
  terminal.on("error", () => undefined)
  terminal.on("message", (raw) => {
    const message = JSON.parse(String(raw))
    if (message.type === "attached") {
      attachmentId = message.attachmentId
      terminal.send(
        JSON.stringify({
          v: 1,
          type: "input",
          attachmentId: message.attachmentId,
          data: Buffer.from(
            "Write-Output COMBINED-TRANSPORT-OK\r",
            "utf8"
          ).toString("base64"),
        })
      )
    } else if (message.type === "output") {
      const output =
        terminalTail + Buffer.from(message.data, "base64").toString("utf8")
      markerSeen ||= output.includes("COMBINED-TRANSPORT-OK")
      receptionMarkerSeen ||= output.includes("RECEPTION-SURVIVED")
      terminalTail = output.slice(-64)
      terminal.send(
        JSON.stringify({
          v: 1,
          type: "ack",
          attachmentId: message.attachmentId,
          sequence: message.sequence,
        })
      )
    }
  })
  try {
    await waitFor(
      () => markerSeen,
      "terminal output during live log streaming",
      10_000
    )
    const established = performance.now()
    await delay(16_000)
    assert.equal(terminal.readyState, NodeWebSocket.OPEN)
    terminal.send(
      JSON.stringify({
        v: 1,
        type: "input",
        attachmentId,
        data: Buffer.from(
          'Write-Output ("RECEPTION-" + "SURVIVED")\r',
          "utf8"
        ).toString("base64"),
      })
    )
    await waitFor(
      () => receptionMarkerSeen,
      "same terminal accepting input after HTTP reception deadlines",
      10_000
    )
    console.log(
      `established_terminal_idle_then_active_ms=${Math.round(performance.now() - established)}`
    )
    await waitFor(
      async () =>
        (await api(logsPath)).body.data.execution.latestSequence > before,
      "service output during terminal communication",
      5_000
    )
    const diagnostics = (await api("/api/daemon/status")).body.data.diagnostics
    assert.ok(diagnostics.activeManagedServices >= 1)
    assert.ok(diagnostics.activeTerminalSessions >= 1)
  } finally {
    terminal.close()
    await api(`/api/terminals/${terminalId}`, { method: "DELETE" }).catch(
      () => undefined
    )
  }
}

try {
  assert.equal(database.prepare('SELECT count(*) FROM "Project"').pluck().get(), 0)
  await mkdir(projectRoot, { recursive: true })
  app = new URL(`http://127.0.0.1:${await freePort()}`)
  upstream = new URL(`http://127.0.0.1:${await freePort()}`)
  isolatedNextDir =
    nextMode === "dev" ? `.next/verification-${app.port}` : undefined
  const environment = {
    ...process.env,
    DEVSTATION_SQLITE_FILE: databaseFile,
    DEVSTATION_ENV_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    DAEMON_HOST: "127.0.0.1",
    DAEMON_PORT: upstream.port,
    DAEMON_URL: upstream.origin,
    DAEMON_AUTH_TOKEN: token,
    DEVSTATION_WEB_PORT: app.port,
    ...(isolatedNextDir ? { DEVSTATION_NEXT_DIST_DIR: isolatedNextDir } : {}),
  }
  const terminalHome = join(fixture, "terminal-profile")
  const pathKey =
    Object.keys(environment).find((key) => key.toUpperCase() === "PATH") ?? "Path"
  if (terminalsOnly || terminalDelete || terminalExecution || discoveredRun)
    await mkdir(join(terminalHome, "AppData", "Roaming"), { recursive: true })
  const startFixtureDaemon = () =>
    start(
      process.execPath,
      [
        ...traceImport,
        packaged
          ? resolve("dist/daemon/src/index.js")
          : "dist/daemon/src/index.js",
      ],
      {
        ...environment,
        ...(nativePickerOnly ? desktopAccount : {}),
        NODE_ENV: "test",
        ...(discoveredRun && process.env.DEVSTATION_VERIFY_NPM_DIRECTORY
          ? {
              [pathKey]: `${process.env.DEVSTATION_VERIFY_NPM_DIRECTORY};${environment[pathKey] ?? ""}`,
            }
          : {}),
        ...(terminalsOnly ||
        terminalDelete ||
        terminalExecution ||
        discoveredRun
          ? {
              USERPROFILE: terminalHome,
              APPDATA: join(terminalHome, "AppData", "Roaming"),
              PSREADLINE_HISTORY_SAVE: "0",
            }
          : {}),
      },
      packaged ? "inherit" : "ignore",
      terminalTrace ? "daemon" : undefined
    )
  daemon = startFixtureDaemon()
  next = startNext(environment)
  await waitFor(
    async () =>
      (await api("/api/daemon/status")).body.data?.state === "connected",
    "compiled runtimes",
    20_000
  )
  const verificationStartedAt = Date.now()
  if (
    !tcpOnly &&
    !terminalsOnly &&
    !terminalDelete &&
    !terminalExecution &&
    !discoveredRun &&
    !terminalFinal &&
    !discoveryOnly
  )
    runtimeMemory("baseline")

  const project = await api("/api/projects", {
    method: "POST",
    body: JSON.stringify({ name: "Log Fixture", rootPath: projectRoot }),
  })
  assert.equal(project.response.status, 201)
  projectId = project.body.data.id
  const program =
    "let n=0;console.log('PID='+process.pid+' stdout Unicode 🧪');console.error('stderr <script>alert(1)</script>');console.log('\\u001b[31mred\\u001b[0m');setInterval(()=>console.log('tick '+(++n)),30)"
  const trigger = join(projectRoot, "start-output")
  const args = tcpOnly ? ["-e", pressureProgram(), trigger] : ["-e", program]
  const service = await api(`/api/projects/${projectId}/services`, {
    method: "POST",
    body: JSON.stringify({
      name: "Log service",
      category: "CUSTOM",
      workingDirectory: projectRoot,
      executable: discoveredRun ? "node" : process.execPath,
      arguments: discoveredRun ? [] : args,
      configuredPort: null,
      portStrategy: "MONITOR_ONLY",
      portEnvironmentVariable: null,
      portArguments: [],
    }),
  })
  assert.equal(service.response.status, 201)
  serviceId = service.body.data.id

  async function verifyTooltipInteractions() {
    const terminal = "footer [data-terminal-panel-toggle]"
    const theme = 'button[aria-label="Change theme"]'
    const tooltip = () =>
      evaluate("document.querySelector('[role=tooltip]')?.textContent ?? null")
    const move = async (expression) => {
      const point = await evaluate(
        `(() => {const r=(${expression}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`
      )
      await command("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        ...point,
      })
    }
    const away = () =>
      command("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: 400,
        y: 200,
      })
    const absent = async (duration = 700) => {
      const until = Date.now() + duration
      do {
        assert.equal(await tooltip(), null)
        await delay(70)
      } while (Date.now() < until)
    }
    await move(`document.querySelector('${terminal}')`)
    await waitFor(
      async () => (await tooltip()) === "Open terminal workspace",
      "footer hover tooltip"
    )
    await away()
    await waitFor(
      async () => (await tooltip()) === null,
      "footer tooltip exit animation"
    )
    await absent(150)
    await move(`document.querySelector('${terminal}')`)
    await delay(100)
    await click(`document.querySelector('${terminal}')`, "footer toggle")
    await waitFor(
      async () => (await tooltip()) === null,
      "footer tooltip close animation"
    )
    await absent()
    await waitFor(
      () => evaluate("!!document.querySelector('[data-terminal-panel]')"),
      "terminal panel"
    )
    await move(`document.querySelector('button[aria-label="Collapse panel"]')`)
    await waitFor(
      async () => (await tooltip()) === "Collapse panel",
      "collapse hover tooltip"
    )
    await press("Collapse panel", "[data-terminal-panel]")
    await waitFor(
      async () => (await tooltip()) === null,
      "collapse tooltip cleanup"
    )
    await absent()
    assert.equal(
      await evaluate(
        `document.activeElement === document.querySelector('${terminal}')`
      ),
      true
    )
    assert.equal(
      await evaluate("!!document.querySelector('[data-terminal-panel]')"),
      false
    )
    await away()
    await move(`document.querySelector('${terminal}')`)
    await waitFor(
      async () => (await tooltip()) === "Open terminal workspace",
      "fresh footer hover"
    )
    await away()
    await move(`document.querySelector('${theme}')`)
    try {
      await waitFor(async () => (await tooltip()) === "Theme", "theme hover")
    } catch (error) {
      console.error(
        "Theme hover diagnostic:",
        await evaluate(
          `(() => {const t=document.querySelector('${theme}');return {tooltip:document.querySelector('[role=tooltip]')?.textContent,state:t?.getAttribute('data-state'),focus:document.activeElement?.outerHTML.slice(0,180),point:(()=>{const r=t.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()}})()`
        )
      )
      throw error
    }
    await click(`document.querySelector('${theme}')`, "theme trigger")
    await waitFor(
      async () => (await tooltip()) === null,
      "theme tooltip close animation"
    )
    await absent(100)
    for (const name of ["Light", "Dark", "System"]) {
      if (!(await evaluate("!!document.querySelector('[role=menu]')")))
        await click(`document.querySelector('${theme}')`, "theme trigger")
      await click(
        `([...document.querySelectorAll('[role=menuitemradio]')].find(el=>el.textContent.trim()==='${name}'))`,
        name
      )
      await waitFor(
        async () => (await tooltip()) === null,
        `${name} theme tooltip cleanup`
      )
      await absent()
      assert.equal(
        await evaluate(
          `document.documentElement.classList.contains('${name === "Dark" ? "dark" : "light"}') || ${name === "System"}`
        ),
        true
      )
    }
    await away()
    await evaluate("document.querySelector('a[aria-label=Settings]').focus()")
    await command("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Tab",
      code: "Tab",
      windowsVirtualKeyCode: 9,
      modifiers: 8,
    })
    await command("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Tab",
      code: "Tab",
      windowsVirtualKeyCode: 9,
      modifiers: 8,
    })
    assert.equal(
      await evaluate(
        `document.activeElement === document.querySelector('${theme}')`
      ),
      true
    )
    await waitFor(
      async () => (await tooltip()) !== null,
      "keyboard focus tooltip"
    )
    await command("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    })
    await command("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    })
    await waitFor(
      async () => (await tooltip()) === null,
      "keyboard tooltip dismissal"
    )
    await absent(150)
    console.log(
      `tooltip_browser_mode=${nextMode}; footer_hover=true; click_suppression=true; collapse_focus=true; theme_pointer=true; keyboard_focus=true`
    )
  }

  if (terminalExecution) {
    const {
      executionProbes,
      verifyBrowserExecutionProbes,
      verifyNativeProbeControls,
    } = await import("./verify-terminal-execution.mjs")
    const root = await realpath(projectRoot)
    const probes = await executionProbes(root)
    const rawDeadline = process.argv.find((arg) =>
      arg.startsWith("--probe-deadline=")
    )
    const deadline = rawDeadline
      ? Number(rawDeadline.split("=")[1]) - 40_000
      : Date.now() + 150_000
    assert.ok(Number.isSafeInteger(deadline))
    await openBrowser(join(fixture, "edge-profile"))
    await command("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      mobile: false,
      deviceScaleFactor: 1,
    })
    await verifyBrowserExecutionProbes({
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
      deadline:
        deadline -
        Math.min(45_000, Math.max(0, Math.floor((deadline - Date.now()) / 3))),
      trace: (role, type, data) =>
        requestTrace(role === "web" ? next : daemon, type, data),
    })
    process.env.DEVSTATION_SQLITE_FILE = databaseFile
    await verifyNativeProbeControls(
      probes,
      root,
      terminalHome,
      projectId,
      deadline
    )
  } else if (discoveredRun) {
    const manifest = join(projectRoot, "package.json")
    const packageFor = (version) =>
      JSON.stringify({
        version,
        scripts: {
          "verify:run": "node probe.cjs",
          "verify:interrupt": "node probe.cjs hold",
        },
      })
    await writeFile(manifest, packageFor("1.0.0"))
    const record = join(projectRoot, "run-count.txt")
    await writeFile(
      join(projectRoot, "probe.cjs"),
      `
      require('node:fs').appendFileSync('run-count.txt', process.cwd() + '\\n');
      if (process.argv[2] === 'hold') {
        console.log('NPM_FIXTURE_HOLD'); setInterval(() => {}, 1000);
      } else {
        const rl = require('node:readline').createInterface({ input: process.stdin, output: process.stdout });
        rl.question('NPM_FIXTURE_INPUT? ', answer => {
          console.log('NPM_FIXTURE_ANSWER=' + answer); rl.close(); process.exitCode = 7;
        });
      }
    `
    )
    const terminal = ".xterm-rows"
    const dialog = "[role=alertdialog]"
    const selected =
      "[data-terminal-session-list] [role=tab][aria-selected=true]"
    const terminals = async () =>
      (await api("/api/terminals")).body.data.terminals
    const row = (task) =>
      `[data-discovery-command=declared]:has([aria-label=${JSON.stringify(`Copy ${task}`)}])`
    const openRun = (task) => press(`Run ${task} in PowerShell`, row(task))
    const verifySelection = (name) => see(name, selected)
    const key = (type, key, code, windowsVirtualKeyCode, extra) =>
      command("Input.dispatchKeyEvent", {
        type,
        key,
        code,
        windowsVirtualKeyCode,
        ...extra,
      })
    const typeLine = async (text) => {
      await waitFor(
        () => evaluate("!!document.querySelector('.xterm-helper-textarea')"),
        "terminal ready for input"
      )
      await evaluate("document.querySelector('.xterm-helper-textarea').focus()")
      await command("Input.insertText", { text })
      await key("keyDown", "Enter", "Enter", 13, {
        text: "\r",
        unmodifiedText: "\r",
      })
      await key("keyUp", "Enter", "Enter", 13)
    }
    const original = await api("/api/terminals", {
      method: "POST",
      body: JSON.stringify({ projectId, name: "Existing terminal" }),
    })
    assert.equal(original.response.status, 201)
    await openBrowser(join(fixture, "edge-profile"))
    await command("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      mobile: false,
      deviceScaleFactor: 1,
    })
    await navigate(`/projects/${projectId}/services/${serviceId}`)
    await see("verify:run", "main")
    await click(
      "document.querySelector('footer [data-terminal-panel-toggle]')",
      "open terminal workspace"
    )
    await verifySelection("Existing terminal")
    assert.equal(
      await evaluate(
        "!!document.querySelector('[data-discovery-command=configured] button[aria-label^=Copy]')"
      ),
      true
    )
    assert.equal(
      await evaluate(
        "!!document.querySelector('[data-discovery-command=configured] button[aria-label$=\" in PowerShell\"]')"
      ),
      false
    )
    assert.equal(
      await evaluate(`(() => {
        const button = ${control("Run verify:run in PowerShell", row("verify:run"))}
        return button?.dataset.variant === 'ghost' && button.textContent.trim() === '' && !!button.querySelector('svg.lucide-play')
      })()`),
      true
    )
    await command("Browser.grantPermissions", {
      origin: app.origin,
      permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
    })
    originalClipboard = await evaluate("navigator.clipboard.readText()")
    clipboardChanged = true
    await press("Copy Service launch", "[data-discovery-command=configured]")
    await see("Command copied.", "main")
    assert.equal(await evaluate("navigator.clipboard.readText()"), "node")

    await openRun("verify:run")
    await see(projectRoot, dialog)
    await see("package.json", dialog)
    assert.deepEqual(
      await evaluate(`Array.from(document.querySelectorAll('${dialog} button[data-variant]'), button => [button.textContent.trim(), button.dataset.variant])`),
      [
        ["Cancel", "outline"],
        ["Run in PowerShell", "outline"],
      ]
    )
    await press("Cancel", dialog)
    await waitFor(
      () => evaluate(`!document.querySelector(${literal(dialog)})`),
      "closed run confirmation"
    )
    assert.equal((await terminals()).length, 1)
    await assert.rejects(lstat(record), { code: "ENOENT" })

    await openRun("verify:run")
    await writeFile(manifest, packageFor("1.0.1"))
    await press("Run in PowerShell", dialog)
    await see("The command changed.", "main")
    await verifySelection("Existing terminal")
    assert.equal((await terminals()).length, 1)

    await openRun("verify:run")
    await press("Run in PowerShell", dialog)
    await verifySelection("npm run verify:run")
    await see("NPM_FIXTURE_INPUT?", terminal)
    const run = (await terminals()).find(
      ({ name }) => name === "npm run verify:run"
    )
    assert.equal(run.startingDirectory, projectRoot)
    await typeLine("answer")
    await see("NPM_FIXTURE_ANSWER=answer", terminal)
    await see("npm exited with code 7.", terminal)
    await typeLine("Write-Output ('AFTER_'+'NPM')")
    await see("AFTER_NPM", terminal)
    await command("Page.reload")
    await see("AFTER_NPM", terminal)
    assert.equal(await readFile(record, "utf8"), `${projectRoot}\n`)

    await openRun("verify:interrupt")
    await press("Run in PowerShell", dialog)
    await verifySelection("npm run verify:interrupt")
    await see("NPM_FIXTURE_HOLD", terminal)
    await evaluate("document.querySelector('.xterm-helper-textarea').focus()")
    await key("keyDown", "c", "KeyC", 67, { modifiers: 2 })
    await key("keyUp", "c", "KeyC", 67, { modifiers: 2 })
    await see("PS ", terminal)
    await typeLine("Write-Output ('NPM_'+'INTERRUPTED')")
    await see("NPM_INTERRUPTED", terminal)
    for (const { id } of await terminals()) {
      await api(`/api/terminals/${id}`, { method: "DELETE" })
      await waitFor(
        async () =>
          (await api(`/api/terminals/${id}`)).body.data?.exit?.cleanupVerified,
        "verified terminal cleanup"
      )
    }
    assert.equal((await terminals()).length, 0)
    assert.deepEqual(browserErrors, [])
    console.log(
      "Discovered npm launch passed confirmation, stale review, interactive input, exit status, reconnect, Ctrl+C and cleanup."
    )
  } else if (discoveryOnly) {
    const longName = "check-" + "a".repeat(220)
    const manifest = join(projectRoot, "package.json")
    await writeFile(
      manifest,
      JSON.stringify({
        name: "discovery-next",
        packageManager: "npm@11.1.0",
        dependencies: { next: "^16.4.6" },
        scripts: {
          dev: "node -e \"require('fs').writeFileSync('discovery-sentinel','ran')\"",
          [longName]: "unused",
        },
      })
    )
    await writeFile(join(projectRoot, "package-lock.json"), "{}")
    const list = "/api/projects/" + projectId + "/services"
    const projectPath = "/projects/" + projectId
    const pathOf = (id) => projectPath + "/services/" + id
    async function add(name, relative, files) {
      const workingDirectory = join(projectRoot, relative)
      await mkdir(workingDirectory, { recursive: true })
      for (const [file, content] of Object.entries(files))
        await writeFile(join(workingDirectory, file), content)
      const created = await api(list, {
        method: "POST",
        body: JSON.stringify({
          name,
          category: "CUSTOM",
          workingDirectory,
          executable: "node",
          arguments: [],
          configuredPort: null,
          portStrategy: "MONITOR_ONLY",
          portEnvironmentVariable: null,
          portArguments: [],
        }),
      })
      assert.equal(created.response.status, 201)
      return created.body.data.id
    }
    const flutter = await add("Flutter fixture", "mobile", {
      "pubspec.yaml":
        "name: mobile\nversion: 1.0.0\nenvironment:\n  sdk: '>=3.4.0 <4.0.0'\ndependencies:\n  flutter:\n    sdk: flutter\n",
    })
    const bun = await add("Bun fixture", "bun-api", {
      "package.json": JSON.stringify({
        packageManager: "bun@1.2.3",
        dependencies: { hono: "^4.0.0" },
        scripts: { api: "unused" },
      }),
      "bun.lock": "{}",
    })
    await add("Workspace fixture", "workspace", {
      "package.json": '{"scripts":{"check":"unused"}}',
      "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n",
      "pnpm-lock.yaml": "",
    })
    const nest = await add("Nest fixture", "workspace/apps/backend", {
      "package.json":
        '{"dependencies":{"@nestjs/core":"^11.0.0"},"scripts":{"start":"unused"}}',
    })
    const boundaryVersion = "1.0.0-preview.".padEnd(120, "a")
    const rawBoundaryScript = "RAW_BOUNDARY_SCRIPT_FIXTURE"
    const pythonPackage = (version) =>
      JSON.stringify({
        packageManager: "npm@" + version,
        scripts: { "boundary-build": rawBoundaryScript },
      })
    const pythonPackagePath = join(projectRoot, "python", "package.json")
    const python = await add("Python fixture", "python", {
      "package.json": pythonPackage(boundaryVersion),
      "package-lock.json": "{}",
      "pyproject.toml":
        '[project]\nname = "worker"\ndependencies = ["FastAPI>=0.110"]\n',
      "requirements.txt":
        "Django[fixture-extra] >=5.1 ; python_version >= '3.10'\n",
    })
    const unknown = await add("Unknown fixture", "unknown", {})
    const partial = await add("Partial fixture", "partial", {
      "package.json": '{"scripts":{"build":"unused"}}',
      "package-lock.json": "{}",
      "yarn.lock": "",
      "composer.json": "{",
    })
    const paths = [serviceId, flutter, bun, nest, python, unknown, partial]
    const { discoveryResponseSchema } =
      await import("../dist/lib/contracts/discovery.js")
    const boundaryRoute = pathOf(python) + "/discovery"
    assert.equal((await fetch(new URL(boundaryRoute, upstream))).status, 401)
    async function verifyManagerBoundary(version, supported) {
      const direct = await fetch(new URL(boundaryRoute, upstream), {
        headers: { Authorization: "Bearer " + token },
        signal: AbortSignal.timeout(5_000),
      })
      const gateway = await api("/api" + boundaryRoute)
      for (const [response, body] of [
        [direct, await direct.json()],
        [gateway.response, gateway.body],
      ]) {
        assert.equal(response.status, 200)
        assert.equal(response.headers.get("cache-control"), "no-store")
        assert.ok(!JSON.stringify(body).includes(rawBoundaryScript))
        const { data } = discoveryResponseSchema.parse(body)
        assert.equal(data.serviceId, python)
        assert.equal(data.status, supported ? "complete" : "partial")
        assert.ok(
          data.technologies.some(
            (item) => item.name === "FastAPI" && item.version === ">=0.110"
          )
        )
        assert.ok(
          data.files.some(
            (item) =>
              item.path === "python/pyproject.toml" && item.status === "parsed"
          )
        )
        assert.equal(data.packageManagers[0].manager, supported ? "npm" : null)
        assert.equal(
          data.packageManagers[0].version,
          supported ? version : null
        )
        assert.equal(
          data.warnings.some(
            (item) => item.code === "PACKAGE_MANAGER_CONFLICT"
          ),
          !supported
        )
        const build = data.commands.find(
          (item) => item.task === "boundary-build"
        )
        assert.ok(build)
        assert.equal(build.preview, supported ? "npm run boundary-build" : null)
        assert.deepEqual(
          build.invocation,
          supported
            ? { executable: "npm", args: ["run", "boundary-build"] }
            : null
        )
      }
      console.log(
        `manager boundary mode=${nextMode} length=${version.length} daemon=${direct.status} gateway=${gateway.response.status} manager=${supported ? "npm" : "ambiguous"} FastAPI=true preview=${supported}`
      )
    }
    const scans = await Promise.all(
      paths.slice(0, 3).map((id) => api("/api" + pathOf(id) + "/discovery"))
    )
    for (const id of paths.slice(3))
      scans.push(await api("/api" + pathOf(id) + "/discovery"))
    for (const [index, { response, body }] of scans.entries()) {
      assert.equal(response.status, 200, JSON.stringify(body))
      assert.equal(body.data.serviceId, paths[index])
    }
    assert.equal(
      scans[2].body.data.commands.find((item) => item.task === "api").preview,
      "bun run api"
    )
    assert.deepEqual(
      scans[3].body.data.commands
        .filter((item) => item.category === "declared")
        .map((item) => [item.scope, item.preview]),
      [
        ["service", "pnpm run start"],
        ["workspace", "pnpm run check"],
      ]
    )
    assert.ok(
      scans[4].body.data.technologies.some((item) => item.name === "FastAPI")
    )
    const project2 = await api("/api/projects", {
      method: "POST",
      body: JSON.stringify({
        name: "Other discovery registration",
        rootPath: join(projectRoot, "unknown"),
      }),
    })
    assert.equal(project2.response.status, 201)
    try {
      const wrong = await api(
        "/api/projects/" +
          project2.body.data.id +
          "/services/" +
          serviceId +
          "/discovery"
      )
      assert.equal(wrong.response.status, 404)
      assert.equal(wrong.body.error.code, "SERVICE_NOT_FOUND")
    } finally {
      assert.equal(
        (
          await api("/api/projects/" + project2.body.data.id, {
            method: "DELETE",
          })
        ).response.status,
        200
      )
    }
    const missingDirectory = join(projectRoot, "missing")
    const missing = await add("Missing fixture", "missing", {})
    await rmdir(missingDirectory)
    assert.equal(
      (await api("/api" + pathOf(missing) + "/discovery")).body.error.code,
      "DIRECTORY_NOT_FOUND"
    )
    await openBrowser(join(fixture, "edge-profile"))
    await command("Page.bringToFront")
    async function activate(expression, label, keyboard = false) {
      await waitFor(
        () =>
          evaluate(
            "(() => { const element = " +
              expression +
              "; return !!element && !element.disabled && Object.keys(element).some(key => key.startsWith('__reactProps$')) })()"
          ),
        label
      )
      if (!keyboard) {
        const result = await command("Runtime.evaluate", {
          expression: expression + ".click()",
          userGesture: true,
        })
        assert.ok(!result.exceptionDetails, label)
        return
      }
      await evaluate(expression + ".focus()")
      await command("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      })
      await command("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      })
    }
    const activateControl = (label, scope) =>
      activate(control(label, scope), label)
    async function openService(id, name) {
      await activateControl(
        "View details for " + name,
        '[data-service-id="' + id + '"]'
      )
      await waitFor(
        () => evaluate("location.pathname === " + literal(pathOf(id))),
        "service details route"
      )
    }
    await navigate(projectPath)
    await see("Log service", "main")
    assert.equal(
      await evaluate("!!document.querySelector('#discovery-stack')"),
      false
    )
    await openService(serviceId, "Log service")
    await see("Next.js ^16.4.6", "main")
    await see("npm run dev", "main")
    await see("package-lock.json", "main")
    assert.ok(
      await evaluate(
        "!![...document.querySelectorAll('main button')].find(button => /environment/i.test(button.getAttribute('aria-label') || button.textContent))"
      )
    )
    const measurements = []
    for (const [width, height] of [
      [320, 500],
      [375, 667],
      [768, 600],
      [1023, 768],
      [1024, 768],
      [1440, 900],
      [1920, 1080],
    ]) {
      await command("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      })
      const measured = await evaluate(
        "({ viewport: innerWidth, height: innerHeight, document: document.documentElement.scrollWidth, rail: document.querySelector('[data-primary-navigation-rail]').getBoundingClientRect().width, sidebar: document.querySelector('[data-inline-projects-sidebar]')?.getBoundingClientRect().width ?? 0, workspace: document.querySelector('[data-main-workspace]').getBoundingClientRect().width })"
      )
      assert.equal(measured.viewport, width)
      assert.equal(measured.height, height)
      assert.equal(measured.document, width)
      assert.ok(Math.abs(measured.rail - 56) <= 1)
      assert.ok(Math.abs(measured.sidebar - (width >= 1024 ? 256 : 0)) <= 1)
      assert.ok(
        Math.abs(
          measured.workspace - (width - measured.rail - measured.sidebar)
        ) <= 1
      )
      assert.ok(
        await evaluate(
          "document.querySelector('[data-discovery-command=declared]').clientWidth > 0"
        )
      )
      measurements.push(measured)
    }
    const modalWidths = []
    for (const [width, height] of [
      [375, 667],
      [1280, 800],
    ]) {
      await command("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      })
      for (const [action, label, desktopWidth] of [
        ["Environment variables", "Environment Variables", 820],
        ["Edit service", "Edit service", 672],
      ]) {
        await activateControl(action, "main")
        await see(label, '[role="dialog"]')
        let actual
        await waitFor(async () => {
          actual = await evaluate(
            "document.querySelector('[role=dialog]').getBoundingClientRect().width"
          )
          return (
            Math.abs(actual - (width < 640 ? width - 32 : desktopWidth)) <= 1
          )
        }, label + " modal width")
        modalWidths.push({ viewport: width, label, width: actual })
        await activateControl("Cancel", '[role="dialog"]')
        await waitFor(
          () => evaluate("!document.querySelector('[role=dialog]')"),
          label + " modal closed"
        )
      }
    }
    for (const theme of ["Light", "Dark", "System"]) {
      await activate(control("Change theme"), "Change theme", true)
      const options = "[...document.querySelectorAll('[role=menuitemradio]')]"
      const option =
        "(" +
        options +
        ".find(el => el.textContent.trim() === " +
        literal(theme) +
        "))"
      await waitFor(() => evaluate("!!" + option), theme + " theme option")
      await activate(option, theme + " theme option")
      await waitFor(
        () =>
          evaluate(
            "localStorage.getItem('theme') === " + literal(theme.toLowerCase())
          ),
        theme + " theme persisted"
      )
      assert.ok(
        await evaluate(
          "document.querySelector('#discovery-stack').getClientRects().length > 0"
        )
      )
    }
    const commandSection = "section[aria-labelledby=discovery-commands]"
    await activateControl("Declared", commandSection)
    const search =
      "document.querySelector('input[aria-label=\"Search commands\"]')"
    await evaluate(search + ".focus()")
    await command("Input.insertText", { text: longName })
    await see(longName, commandSection)
    assert.equal(
      await evaluate(
        "document.querySelectorAll('[data-discovery-command]').length"
      ),
      1
    )
    originalClipboard = await evaluate("navigator.clipboard.readText()")
    clipboardChanged = true
    await activateControl("Copy " + longName, commandSection)
    await see("Command copied.", commandSection)
    assert.equal(
      await evaluate("navigator.clipboard.readText()"),
      "npm run " + longName
    )
    await activateControl("Configured", commandSection)
    await see("No matching commands.", commandSection)
    await writeFile(
      manifest,
      '{"dependencies":{"react":"^19.3.1"},"scripts":{"updated":"unused"}}'
    )
    await activateControl("Rescan", "main")
    await see("React ^19.3.1", "main")
    assert.equal(
      await evaluate(
        "document.querySelector('main').innerText.includes('Next.js ^16.4.6')"
      ),
      false
    )
    await evaluate(search + ".focus(); " + search + ".select()")
    await command("Input.insertText", { text: "updated" })
    await activateControl("All", commandSection)
    await see("npm run updated", commandSection)
    const replacement = join(fixture, "replacement")
    const replacementRoot = join(replacement, "Log Project Unicode")
    const parked = join(fixture, "parked")
    const rootChangedMessage =
      "The saved project directory resolves to a different location."
    await mkdir(replacementRoot, { recursive: true })
    await writeFile(
      join(replacementRoot, "package.json"),
      '{"name":"redirected-fixture","dependencies":{"vue":"3.0.0"},"scripts":{"redirected-task":"unused"}}'
    )
    await rename(projectParent, parked)
    try {
      await symlink(replacement, projectParent, "junction")
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          await activateControl("Rescan", "main")
          await see(rootChangedMessage, "main")
          await waitFor(
            () =>
              evaluate(
                "document.querySelector('[aria-labelledby=discovery-stack]').getAttribute('aria-busy') === 'false'"
              ),
            "rejected rescan completed"
          )
        }
        await see("Configuration", "main")
        assert.equal(
          await evaluate(
            "!document.querySelector('#discovery-commands, #discovery-files') && !/redirected-fixture|redirected-task|Vue 3\\.0\\.0|React \\^19\\.3\\.1/.test(document.querySelector('main').innerText)"
          ),
          true
        )
        const rejected = await api("/api" + pathOf(serviceId) + "/discovery")
        assert.equal(rejected.response.status, 409)
        assert.deepEqual(rejected.body, {
          ok: false,
          error: { code: "PROJECT_ROOT_CHANGED", message: rootChangedMessage },
        })
      } finally {
        await unlink(projectParent)
      }
    } finally {
      await rename(parked, projectParent)
    }
    await activateControl("Rescan", "main")
    await see("React ^19.3.1", "main")
    await see("npm run updated", commandSection)
    await assert.rejects(readFile(join(projectRoot, "discovery-sentinel")), {
      code: "ENOENT",
    })
    const diagnostics = (await api("/api/daemon/status")).body.data.diagnostics
    assert.equal(diagnostics.activeManagedServices, 0)
    assert.equal(diagnostics.activeTerminalSessions, 0)
    await rm(manifest)
    await activateControl("Rescan", "main")
    await waitFor(
      () =>
        evaluate(
          "!document.querySelector('main').innerText.includes('React ^19.3.1')"
        ),
      "deleted manifest reflected"
    )
    await activateControl("Back to project services", "main")
    await openService(flutter, "Flutter fixture")
    await see("flutter analyze", commandSection)
    assert.equal(
      await evaluate(
        "document.querySelector('main').innerText.includes('npm run updated')"
      ),
      false
    )
    await activateControl("Back to project services", "main")
    await openService(python, "Python fixture")
    await see("Django >=5.1", "main")
    await see("FastAPI >=0.110", "main")
    await see(boundaryVersion, "main")
    await see("npm run boundary-build", commandSection)
    await verifyManagerBoundary(boundaryVersion, true)
    const unsupportedVersion = boundaryVersion + "a"
    await writeFile(pythonPackagePath, pythonPackage(unsupportedVersion))
    await verifyManagerBoundary(unsupportedVersion, false)
    await activateControl("Rescan", "main")
    await see("Package-manager evidence is conflicting or unsupported.", "main")
    await see("FastAPI >=0.110", "main")
    await see("Package-manager evidence is ambiguous.", commandSection)
    assert.equal(
      await evaluate(
        "!!document.querySelector('[aria-label=\"Copy boundary-build\"]')"
      ),
      false
    )
    await writeFile(pythonPackagePath, pythonPackage(boundaryVersion))
    await activateControl("Rescan", "main")
    await see("npm run boundary-build", commandSection)
    await see(boundaryVersion, "main")
    const requirements = join(projectRoot, "python", "requirements.txt")
    await writeFile(requirements, "Django" + " ".repeat(64_000) + "?")
    const pythonRescan = performance.now()
    await activateControl("Rescan", "main")
    assert.equal((await api("/api/daemon/status")).body.data.state, "connected")
    await waitFor(
      () =>
        evaluate(
          "document.querySelector('[aria-labelledby=discovery-stack]').getAttribute('aria-busy') === 'false' && !document.querySelector('main').innerText.includes('Django')"
        ),
      "near-limit requirements were ignored"
    )
    const malformedRescanMs = Math.round(performance.now() - pythonRescan)
    assert.ok(malformedRescanMs < 3_500)
    await see("FastAPI >=0.110", "main")
    await writeFile(requirements, "Flask==3.1 # restored valid requirements\n")
    await activateControl("Rescan", "main")
    await see("Flask ==3.1", "main")
    console.log("Python requirements rescan milliseconds=" + malformedRescanMs)
    await activateControl("Back to project services", "main")
    await openService(unknown, "Unknown fixture")
    const unknownStack = 'section[aria-labelledby="discovery-stack"]'
    const busyMessage = "Discovery is busy. Try again shortly."
    let discoveryBusy = false
    await waitFor(async () => {
      const text = await evaluate(
        `document.querySelector(${literal(unknownStack)})?.innerText ?? ''`
      )
      discoveryBusy = text.includes(busyMessage)
      return discoveryBusy || text.includes("No supported stack was found")
    }, "unknown stack response")
    if (discoveryBusy) {
      console.log("Discovery manually rescanned after a capacity response")
      await activateControl("Rescan", unknownStack)
    }
    await see("No supported stack was found", "main")
    await activateControl("Back to project services", "main")
    await openService(partial, "Partial fixture")
    await see("Ambiguous", "main")
    await see("Malformed", "main")
    assert.equal(
      await evaluate("!!document.querySelector('[aria-label=\"Copy build\"]')"),
      false
    )
    await stop(daemon)
    await activateControl("Rescan", "main")
    await see("The daemon is unavailable.", "main")
    daemon = startFixtureDaemon()
    await waitFor(
      async () =>
        (await api("/api/daemon/status")).body.data?.state === "connected",
      "discovery daemon recovery"
    )
    await activateControl("Rescan", "main")
    await waitFor(
      () =>
        evaluate(
          "!document.querySelector('[aria-labelledby=discovery-stack] [role=alert]')"
        ),
      "recovered scan"
    )
    assert.equal(tokenSeen, false)
    assert.deepEqual(browserErrors, [])
    console.log(
      "discovery mode=" +
        nextMode +
        "; fixtures=7; actual rescan/delete=true; copy=true; search and filters=true; ownership and missing directory=true; junction rejection and restoration=true; recovery=true; no terminal or managed process opened=true"
    )
    console.log(
      "discovery measurements=" +
        JSON.stringify(measurements) +
        "; themes=Light,Dark,System"
    )
    console.log("discovery modal widths=" + JSON.stringify(modalWidths))
  } else if (terminalDelete) {
    const panel = "[data-terminal-panel]"
    const selected =
      "[data-terminal-session-list] [role=tab][aria-selected=true]"
    const deleteButton = (name) =>
      `([...document.querySelectorAll('[data-terminal-session-list] [role=tab]')].find(el => el.innerText.trim() === ${literal(name)})?.parentElement.querySelector('[aria-label="Delete terminal"]'))`
    const selection = (name) =>
      waitFor(
        () =>
          evaluate(
            `document.querySelector(${literal(selected)})?.innerText.trim() === ${literal(name)}`
          ),
        `selected terminal ${name}`
      )
    const key = async (key, code, windowsVirtualKeyCode) => {
      const text = key === "Enter" ? "\r" : key === " " ? " " : undefined
      for (const type of ["keyDown", "keyUp"])
        await command("Input.dispatchKeyEvent", {
          type,
          key,
          code,
          windowsVirtualKeyCode,
          ...(type === "keyDown" && text ? { text, unmodifiedText: text } : {}),
        })
    }
    const focusDelete = async (name) =>
      assert.ok(
        await evaluate(`(() => {
        const button = ${deleteButton(name)}
        button.focus()
        return document.activeElement === button && !button.disabled &&
          !button.hasAttribute('aria-disabled')
      })()`),
        `focus enabled Delete terminal for ${name}`
      )
    const size = (width, height) =>
      command("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        mobile: false,
        deviceScaleFactor: 1,
      })
    const tooltip = () =>
      evaluate(
        "document.querySelector('[data-slot=tooltip-content]')?.innerText ?? null"
      )
    const noConfirmation = () =>
      evaluate("!document.querySelector('[role=dialog],[role=alertdialog]')")
    const terminals = async () =>
      (await api("/api/terminals")).body.data.terminals
    const holdDelete = (session) =>
      evaluate(`(() => {
        const original = window.fetch
        window.releaseTerminalDelete = undefined
        window.fetch = (url, options) => {
          if (url !== ${literal(`/api/terminals/${session.id}`)} || options?.method !== 'DELETE')
            return original(url, options)
          return new Promise(resolve => {
            window.releaseTerminalDelete = () => {
              window.fetch = original
              resolve(original(url, options))
            }
          })
        }
      })()`)
    const waitForHeldDelete = () =>
      waitFor(
        () => evaluate("typeof window.releaseTerminalDelete === 'function'"),
        "held terminal deletion"
      )
    const verifyDeletion = async (session) => {
      await waitFor(
        async () =>
          (await api(`/api/terminals/${session.id}`)).body.data?.exit
            ?.cleanupVerified,
        `verified native exit for ${session.name}`,
        10_000,
        250
      )
      assert.ok(!(await terminals()).some(({ id }) => id === session.id))
      assert.ok(await noConfirmation())
      await waitFor(
        () =>
          evaluate(
            `!${deleteButton(session.name)} && !document.querySelector('[data-terminal-session-list] [aria-disabled=true]')`
          ),
        `settled deletion for ${session.name}`
      )
    }

    await openBrowser(join(fixture, "edge-profile"))
    await size(1440, 900)
    if (nextMode === "dev") {
      await navigate("/projects")
      await waitFor(
        () =>
          evaluate(`(() => {
            const toggle = document.querySelector('footer [data-terminal-panel-toggle]')
            return !!toggle && Object.keys(toggle).some(key => key.startsWith('__reactProps$'))
          })()`),
        "hydrated development shell"
      )
    }
    await navigate(`/projects/${projectId}/services/${serviceId}`)
    const overview = "[aria-labelledby=service-overview-heading]"
    const startService = control("Start", overview)
    await waitFor(
      () =>
        evaluate(`(() => {
          const button = ${startService}
          return !!button && !button.disabled &&
            Object.keys(button).some(key => key.startsWith('__reactProps$'))
        })()`),
      "hydrated managed-service Start",
      60_000
    )
    await evaluate(`${startService}.click()`)
    await waitFor(
      async () =>
        (await api(`/api/projects/${projectId}/services/${serviceId}/runtime`))
          .body.data?.status === "RUNNING",
      "managed-service fixture running"
    )
    await waitFor(
      () =>
        evaluate(
          `!!${control("Stop", overview)}?.querySelector('svg.lucide-square')`
        ),
      "managed-service Square Stop"
    )
    await evaluate(`${control("View logs", overview)}.click()`)
    await see("stdout Unicode", "[data-service-logs-workspace]")
    await evaluate(`${control("Stop", overview)}.click()`)
    await see("Runtime stopped", "[data-service-logs-workspace]")
    await press("Collapse panel", panel)
    await press("Open terminal workspace", "footer")
    await see("No terminal sessions", panel)
    await press("New terminal", panel)
    await waitFor(
      async () => (await terminals()).length === 1,
      "native terminal creation"
    )
    await see("PS ", ".xterm-rows")
    await pressLabelPrefix("Rename ", panel)
    await evaluate(
      "document.querySelector('[aria-label=\"Terminal name\"]').select()"
    )
    await command("Input.insertText", { text: "Oldest" })
    await press("Save", panel)
    await selection("Oldest")
    const [oldest] = await terminals()
    const createNamed = async (name) => {
      const { response, body } = await api("/api/terminals", {
        method: "POST",
        body: JSON.stringify({ name, projectId }),
      })
      assert.equal(response.status, 201)
      return body.data
    }
    const nextSession = await createNamed("Next")
    const neighbor = await createNamed("Neighbor")
    const active = await createNamed("Active")
    const newest = await createNamed("Newest")
    await press("Refresh terminals", panel)
    await press("Active", "[data-terminal-session-list]")
    await selection("Active")

    const deleteOldest = deleteButton("Oldest")
    const point = await evaluate(`(() => {
      const rect = ${deleteOldest}.getBoundingClientRect()
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    })()`)
    assert.ok(
      await evaluate(`!!${deleteOldest}.querySelector('svg.lucide-trash-2')`)
    )
    await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...point })
    await waitFor(
      async () => (await tooltip()) === "Delete terminal",
      "delete hover tooltip"
    )

    // Hold one request before it reaches the daemon, then return a retryable failure.
    await evaluate(`(() => {
      const original = window.fetch
      window.deleteRequests = []
      window.fetch = (url, options) => {
        if (options?.method !== 'DELETE') return original(url, options)
        window.deleteRequests.push(url)
        return new Promise(resolve => {
          window.failTerminalDelete = () => {
            window.fetch = original
            resolve(new Response(JSON.stringify({
              ok: false, error: { code: 'DAEMON_UNAVAILABLE', message: 'Fixture termination failed.' }
            }), { status: 503 }))
          }
        })
      }
    })()`)
    await click(deleteOldest, "delete inactive terminal")
    await waitFor(
      () =>
        evaluate(
          `document.querySelector(${literal("[data-terminal-session-list] [aria-disabled=true]")}) !== null`
        ),
      "pending deletion"
    )
    await waitFor(
      async () => (await tooltip()) === null,
      "delete tooltip dismissal"
    )
    await evaluate(`${deleteOldest}.click()`)
    assert.deepEqual(await evaluate("window.deleteRequests"), [
      `/api/terminals/${oldest.id}`,
    ])
    assert.ok(await noConfirmation())
    assert.ok(await evaluate(`!!${deleteOldest}`))
    await selection("Active")
    await evaluate("window.failTerminalDelete()")
    await see("Fixture termination failed.", `${panel} [role=alert]`)
    await waitFor(
      () => evaluate(`!${deleteOldest}.hasAttribute('aria-disabled')`),
      "retry delete"
    )
    await holdDelete(oldest)
    await click(deleteOldest, "retry inactive deletion")
    await waitForHeldDelete()
    await press("Next", "[data-terminal-session-list]")
    await selection("Next")
    await evaluate("window.releaseTerminalDelete()")
    await verifyDeletion(oldest)
    await selection("Next")
    await press("Active", "[data-terminal-session-list]")
    await selection("Active")

    await holdDelete(active)
    await focusDelete("Active")
    await key("Enter", "Enter", 13)
    await waitForHeldDelete()
    assert.equal(
      (await api(`/api/terminals/${neighbor.id}`, { method: "DELETE" }))
        .response.status,
      200
    )
    await waitFor(
      () => evaluate(`!${deleteButton("Neighbor")}`),
      "concurrent deletion reflected in the workspace"
    )
    await evaluate("window.releaseTerminalDelete()")
    await verifyDeletion(active)
    await selection("Next")
    await waitFor(
      () =>
        evaluate(
          `document.activeElement === document.querySelector(${literal(selected)})`
        ),
      "focus after keyboard deletion"
    )
    assert.equal(await tooltip(), null)

    const nonce = randomBytes(6).toString("hex")
    const pidFile = `delete-pid-${nonce}.txt`
    const pidPath = join(projectRoot, pidFile)
    const quotedPidPath = pidPath.replaceAll("'", "''")
    const statement = `$PID | Out-File -LiteralPath '${quotedPidPath}' -Encoding ascii -NoClobber -ErrorAction Stop; Write-Output ('DEL_'+'${nonce}:'+$PID)`
    const expectedInput = Buffer.from(statement)
    const resultPrefix = `DEL_${nonce}:`
    let browserWire
    let nativeReceipts
    if (terminalTrace) {
      const { hasTerminalInputReceipts, terminalOutputSummary } =
        await import("./verify-terminal-input-trace.mjs")
      browserWire = terminalOutputSummary(resultPrefix, statement)
      nativeReceipts = async () =>
        hasTerminalInputReceipts(
          await requestTrace(daemon, "snapshot"),
          expectedInput.length
        )
      const target = {
        id: newest.id,
        instanceId: newest.instanceId,
        bytes: expectedInput.length,
        sha256: createHash("sha256").update(expectedInput).digest("hex"),
        marker: resultPrefix,
        statement,
      }
      await Promise.all([
        requestTrace(next, "arm", target),
        requestTrace(daemon, "arm", target),
      ])
    }
    const reportTrace = async () => {
      if (!terminalTrace) return
      const [web, daemonTrace] = await Promise.all([
        requestTrace(next, "snapshot"),
        requestTrace(daemon, "snapshot"),
      ])
      console.log(
        "Terminal input trace:",
        JSON.stringify({
          web: web ?? "trace unavailable",
          daemon: daemonTrace ?? "trace unavailable",
          browserWire: browserWire.summary,
        })
      )
    }
    const terminalStatus = async () => {
      const { body } = await api(`/api/terminals/${newest.id}`)
      return { status: body.data?.status, attached: body.data?.attached }
    }
    const rendered = (text) =>
      evaluate(
        `document.querySelector('.xterm-rows')?.textContent.includes(${literal(text)})`
      )
    let phase = "select PowerShell terminal after keyboard deletion"
    let pid
    let outputMarker
    let pidFileState = "not read"
    const terminalEndpoint = `ws://${app.host}/api/terminals/connect`
    const pendingSockets = new Set()
    let attachment
    let connectionFailure
    let inputPhase = "idle"
    let inputBytes = 0
    let enterSent = false
    // Bind to the server's attachment acknowledgment before observing input.
    const observeInput = (data) => {
      const { method, params } = JSON.parse(data.toString())
      if (!method?.startsWith("Network.webSocket")) return
      const { requestId, response, url } = params
      if (method === "Network.webSocketCreated" && url === terminalEndpoint) {
        pendingSockets.add(requestId)
        return
      }
      if (
        method === "Network.webSocketClosed" ||
        method === "Network.webSocketFrameError"
      ) {
        pendingSockets.delete(requestId)
        if (requestId === attachment?.requestId) {
          connectionFailure ??=
            "Terminal WebSocket disconnected during the probe"
        }
        return
      }
      const awaitingAttachment =
        method === "Network.webSocketFrameReceived" &&
        pendingSockets.has(requestId)
      const observingInput =
        method === "Network.webSocketFrameSent" &&
        requestId === attachment?.requestId &&
        inputPhase !== "idle"
      const observingOutput =
        browserWire &&
        method === "Network.webSocketFrameReceived" &&
        requestId === attachment?.requestId &&
        inputPhase !== "idle"
      if (
        (!awaitingAttachment && !observingInput && !observingOutput) ||
        response?.opcode !== 1
      )
        return
      let frame
      try {
        frame = JSON.parse(response.payloadData)
      } catch {
        return
      }
      if (frame?.v !== 1) return
      if (
        observingOutput &&
        frame.type === "output" &&
        frame.attachmentId === attachment.id &&
        typeof frame.data === "string"
      ) {
        browserWire.observe(Buffer.from(frame.data, "base64"))
        return
      }
      if (awaitingAttachment && frame.type === "attached") {
        pendingSockets.delete(requestId)
        if (
          frame.session?.id !== newest.id ||
          frame.session.instanceId !== newest.instanceId ||
          typeof frame.attachmentId !== "string" ||
          !frame.attachmentId
        )
          return
        if (attachment) {
          connectionFailure ??= "Terminal WebSocket attachment was replaced"
          return
        }
        attachment = { requestId, id: frame.attachmentId }
        return
      }
      if (
        !observingInput ||
        frame.type !== "input" ||
        frame.attachmentId !== attachment.id ||
        typeof frame.data !== "string"
      )
        return
      const input = Buffer.from(frame.data, "base64")
      if (inputPhase === "command" && input.length) {
        // xterm may send one paste as several consecutive input messages.
        const nextByte = inputBytes + input.length
        if (!input.equals(expectedInput.subarray(inputBytes, nextByte))) {
          inputPhase = "unexpected command bytes"
          return
        }
        inputBytes = nextByte
      }
      if (inputPhase === "enter" && input.length) {
        if (enterSent || input.length !== 1 || input[0] !== 13) {
          inputPhase = "unexpected Enter bytes"
          enterSent = false
          return
        }
        enterSent = true
        browserWire?.markEnter()
      }
    }
    const waitForProbe = async (check) => {
      await waitFor(async () => connectionFailure || (await check()), phase)
      assert.ok(!connectionFailure, connectionFailure)
    }
    socket.on("message", observeInput)
    try {
      await focusDelete("Next")
      await key(" ", "Space", 32)
      await verifyDeletion(nextSession)
      await selection("Newest")
      phase = "PowerShell attachment and prompt"
      await waitForProbe(async () => {
        if (!attachment) return false
        const { status, attached } = await terminalStatus()
        return status === "RUNNING" && attached && (await rendered("PS "))
      })
      phase = "fresh PowerShell PID fixture"
      await assert.rejects(lstat(pidPath), { code: "ENOENT" })
      phase = "PowerShell terminal textarea focus"
      assert.ok(
        await evaluate(`(() => {
        const input = document.querySelector('[data-terminal-panel] .xterm-helper-textarea')
        input?.focus()
        return !!input && document.activeElement === input
      })()`)
      )
      phase = "PowerShell command sent over terminal WebSocket"
      inputPhase = "command"
      await command("Input.insertText", { text: statement })
      await waitForProbe(
        () => inputPhase === "command" && inputBytes === expectedInput.length
      )
      phase = "PowerShell input echo"
      await waitForProbe(() => rendered(pidFile))
      phase = "PowerShell Enter sent over terminal WebSocket"
      assert.equal(inputPhase, "command")
      const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
      inputPhase = "enter"
      await command("Input.dispatchKeyEvent", { ...enter, type: "rawKeyDown" })
      await command("Input.dispatchKeyEvent", { ...enter, type: "keyUp" })
      await waitForProbe(() => enterSent)
      phase = "native PowerShell PID file"
      await waitForProbe(async () => {
        let contents
        try {
          contents = await readFile(pidPath, "utf8")
        } catch (error) {
          pidFileState = error.code === "ENOENT" ? "missing" : "unreadable"
          return false
        }
        const value = contents.match(/^([1-9]\d{0,9})\r?\n$/)
        const candidate = value ? Number(value[1]) : 0
        pidFileState =
          candidate && candidate <= 0xffffffff ? "valid" : "malformed"
        if (pidFileState !== "valid") return false
        pid = candidate
        return true
      })
      outputMarker = `DEL_${nonce}:${pid}`
      phase = "native PowerShell result in the browser"
      await waitForProbe(() => rendered(outputMarker))
      assert.ok(enterSent, "Unexpected terminal input after Enter")
      if (nativeReceipts) {
        phase = "native PowerShell statement and Enter write receipts"
        await waitForProbe(nativeReceipts)
      }
      if (process.argv.includes("--terminal-input-diagnostics"))
        await reportTrace()
    } catch (error) {
      console.error("Terminal deletion fixture:", {
        phase,
        ...(await terminalStatus().catch(() => ({}))),
        attachmentObserved: attachment !== undefined,
        connectionFailure,
        inputPhase,
        commandSent: inputBytes === expectedInput.length,
        enterSent,
        pidFileState,
        outputMarkerSeen: await rendered(resultPrefix).catch(() => false),
        pidReported: outputMarker !== undefined,
        textareaFocused: await evaluate(
          "document.activeElement?.classList.contains('xterm-helper-textarea')"
        ).catch(() => undefined),
      })
      await reportTrace().catch(() => undefined)
      throw error
    } finally {
      socket.off("message", observeInput)
    }
    assert.doesNotThrow(() => process.kill(pid, 0))
    for (const [label, arrow, code] of [
      ["Resize bottom workspace", "ArrowUp", 38],
      ["Resize terminal session list", "ArrowLeft", 37],
    ]) {
      const separator = `document.querySelector('[role=separator][aria-label="${label}"]')`
      const initial = await evaluate(
        `Number(${separator}.getAttribute('aria-valuenow'))`
      )
      await evaluate(`${separator}.focus()`)
      await key(arrow, arrow, code)
      await waitFor(
        () =>
          evaluate(
            `Number(${separator}.getAttribute('aria-valuenow')) === ${initial + 10}`
          ),
        label
      )
    }
    if (packaged) {
      const columns = async () =>
        (await api(`/api/terminals/${newest.id}`)).body.data.dimensions.columns
      const wide = await columns()
      await size(1080, 900)
      await waitFor(
        async () => (await columns()) < wide,
        "native resize acknowledgement"
      )
      const narrow = await columns()
      await size(1440, 900)
      await waitFor(
        async () => (await columns()) > narrow,
        "restored native terminal width"
      )
    }
    await press("Maximize workspace", panel)
    await waitFor(
      () => evaluate(`!!${control("Restore workspace", panel)}`),
      "maximized terminal workspace"
    )
    await press("Restore workspace", panel)
    await press("Collapse panel", panel)
    await waitFor(
      async () =>
        (await api(`/api/terminals/${newest.id}`)).body.data.status ===
        "DETACHED",
      "detach on collapse"
    )
    await press("Open terminal workspace", "footer")
    await selection("Newest")
    await waitFor(
      () => rendered(outputMarker),
      "PowerShell output after reattachment"
    )
    assert.equal(
      (await api(`/api/terminals/${newest.id}`)).body.data.instanceId,
      newest.instanceId
    )

    const compactFixture = await createNamed("Compact")
    await press("Refresh terminals", panel)
    await see("Compact", "[data-terminal-session-list]")
    for (const [width, height] of [
      [1440, 900],
      [375, 667],
    ]) {
      await size(width, height)
      for (const theme of ["Light", "Dark", "System"]) {
        await press("Change theme")
        await click(
          `[...document.querySelectorAll('[role=menuitemradio]')].find(item => item.textContent.trim() === ${literal(theme)})`,
          theme
        )
        await waitFor(
          () =>
            evaluate(
              `innerWidth === ${width} && !document.querySelector('[role=menu]') &&
                localStorage.getItem('theme') === ${literal(theme.toLowerCase())}`
            ),
          `${width} ${theme} layout`
        )
        assert.ok(
          await evaluate("document.documentElement.scrollWidth <= innerWidth")
        )
        const controlLabel = width < 640 ? "Select terminal" : "Delete terminal"
        assert.ok(await evaluate(`!!${control(controlLabel, panel)}`))
      }
    }
    const compactGroup = (name) =>
      `document.querySelector('[role=group][aria-label="${name}"]')`
    const openCompact = async (name) => {
      await waitFor(
        () => evaluate("!document.querySelector('[role=menu]')"),
        "closed selector"
      )
      await press("Select terminal", panel)
      await waitFor(
        () => evaluate(`!!${compactGroup(name)}`),
        `compact row ${name}`
      )
    }
    await openCompact("Compact")
    await click(
      `${compactGroup("Compact")}.querySelector('[role=menuitem]')`,
      "select compact terminal"
    )
    await waitFor(
      async () =>
        (await api(`/api/terminals/${compactFixture.id}`)).body.data.attached,
      "compact selection attached"
    )
    await openCompact("Newest")
    await click(
      `${compactGroup("Newest")}.querySelector('[role=menuitem]')`,
      "restore selected terminal"
    )
    await waitFor(
      () => rendered(outputMarker),
      "PowerShell output after restoring the selected terminal"
    )
    await openCompact("Compact")
    const compactDelete = `${compactGroup("Compact")}.querySelector('[aria-label="Delete terminal"]')`
    try {
      await click(compactDelete, "compact inactive deletion")
    } catch (error) {
      console.error(
        "Compact delete state",
        await evaluate(`(() => {
        const button = ${compactDelete}
        const rect = button?.getBoundingClientRect()
        return {
          state: button?.outerHTML,
          point: rect && document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.outerHTML.slice(0, 300),
          menu: !!document.querySelector('[role=menu]'),
        }
      })()`)
      )
      throw error
    }
    await verifyDeletion(compactFixture)
    await waitFor(
      () => rendered(outputMarker),
      "PowerShell output after deleting the inactive terminal"
    )
    await openCompact("Newest")
    const compact = `document.querySelector('[role=group][aria-label="Newest"] [aria-label="Delete terminal"]')`
    assert.ok(
      await evaluate(`!!${compact}?.querySelector('svg.lucide-trash-2')`)
    )
    await click(compact, "compact final deletion")
    await verifyDeletion(newest)
    await see("No terminal sessions", panel)
    await waitFor(
      () =>
        evaluate(
          `document.activeElement === ${control("Select terminal", panel)}`
        ),
      "compact selector focus restoration"
    )
    assert.equal(await tooltip(), null)
    assert.ok(await evaluate(`!${control("New terminal", panel)}?.disabled`))
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
    await command("Page.reload")
    await see("No terminal sessions", panel)
    assert.deepEqual(await terminals(), [])
    assert.deepEqual(browserErrors, [])
    console.log(
      `terminal deletion verified in ${nextMode} at 1440x900 and 375x667 in Light, Dark, and System`
    )
  } else if (terminalFinal) {
    originalClipboard = getClipboard()
    clipboardChanged = true
    const typeCommand = async (text) => {
      await evaluate("document.querySelector('.xterm-helper-textarea').focus()")
      await command("Input.insertText", { text })
      await command("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      })
      await command("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      })
    }
    await openBrowser(join(fixture, "edge-profile"))
    assert.equal((await fetch(new URL("/terminal", app))).status, 404)
    await navigate("/terminal")
    await see("This page could not be found.", "main")
    const removedTerminalAccess = await evaluate(`(() => ({
      navbarTerminalControls: [...document.querySelectorAll('header a, header button')].filter((item) => item.textContent.trim() === 'Terminal' || /terminal panel/i.test(item.getAttribute('aria-label') || '')).length,
      statusTerminalControls: document.querySelectorAll('footer [data-terminal-panel-toggle]').length,
      pressed: document.querySelector('footer [data-terminal-panel-toggle]')?.getAttribute('aria-pressed'),
      current: document.querySelector('footer [data-terminal-panel-toggle]')?.getAttribute('aria-current'),
      disabled: document.querySelector('footer [data-terminal-panel-toggle]')?.getAttribute('aria-disabled'),
      integratedPanel: !!document.querySelector('[data-terminal-panel]'),
    }))()`)
    assert.deepEqual(removedTerminalAccess, {
      navbarTerminalControls: 0,
      statusTerminalControls: 1,
      pressed: "false",
      current: null,
      disabled: null,
      integratedPanel: false,
    })
    await navigate("/projects")
    await waitFor(
      () =>
        evaluate(
          "Object.keys(document.querySelector('footer [data-terminal-panel-toggle]')).some((key) => key.startsWith('__reactProps$'))"
        ),
      "hydrated terminal workspace toggle"
    )
    await evaluate(
      "document.querySelector('footer [data-terminal-panel-toggle]').click()"
    )
    await see("No terminal sessions", "[data-terminal-panel]")
    await evaluate(
      `${control("New Terminal", "[data-terminal-panel]")}.click()`
    )
    await waitFor(
      async () =>
        (await api("/api/terminals")).body.data.terminals[0]?.status ===
          "DETACHED" ||
        (await api("/api/terminals")).body.data.terminals[0]?.status ===
          "RUNNING",
      "native terminal startup",
      10_000
    )
    if (!(await evaluate("!!document.querySelector('.xterm-rows')")))
      await press("Refresh terminals", "[data-terminal-panel]")
    try {
      await see("PS ", ".xterm-rows")
    } catch (error) {
      console.error(
        "Terminal state diagnostic:",
        await evaluate(
          "document.querySelector('main')?.innerText.slice(0,700)"
        ),
        (await api("/api/terminals")).body.data.terminals.map(
          ({ status, attached }) => ({ status, attached })
        )
      )
      throw error
    }
    const terminal = (await api("/api/terminals")).body.data.terminals[0]
    const marker = "CLIP_FIXTURE_λ_42"
    await typeCommand(`Write-Output ('CLIP_FIXTURE_' + [char]0x03BB + '_42')`)
    await see(marker, ".xterm-rows")
    const points = await evaluate(`(() => {
      const row = [...document.querySelectorAll('.xterm-rows > div')].find(e => e.textContent.includes(${literal(marker)}))
      if (!row) return null
      const range = document.createRange(); range.selectNodeContents(row)
      const width = document.createElement('canvas').getContext('2d')
      width.font = getComputedStyle(row).font
      const cell = width.measureText('W').width
      const rect = row.getBoundingClientRect(), start = row.textContent.indexOf(${literal(marker)})
      return { x1: rect.x + start * cell + 1, x2: rect.x + (start + ${marker.length}) * cell - 1, y: rect.y + rect.height / 2 }
    })()`)
    assert.ok(points, "clipboard selection row was absent")
    await command("Input.dispatchMouseEvent", {
      type: "mousePressed",
      button: "left",
      clickCount: 1,
      x: points.x1,
      y: points.y,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      button: "left",
      x: points.x2,
      y: points.y,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button: "left",
      clickCount: 1,
      x: points.x2,
      y: points.y,
    })
    await press("Copy", "[data-terminal-panel]")
    await waitFor(
      () => getClipboard() === marker,
      "actual Windows clipboard selected text"
    )
    await evaluate("navigator.clipboard.writeText('SHORTCUT_SENTINEL')")
    await evaluate("document.querySelector('.xterm-helper-textarea').focus()")
    await command("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "c",
      code: "KeyC",
      windowsVirtualKeyCode: 67,
      modifiers: 10,
    })
    await command("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "c",
      code: "KeyC",
      windowsVirtualKeyCode: 67,
      modifiers: 10,
    })
    assert.ok(
      getClipboard() === marker,
      "selected text copy shortcut changed the expected clipboard value"
    )
    const plainPaste = "Write-Output ('PASTE_'+'ONCE')"
    await evaluate(`navigator.clipboard.writeText(${literal(plainPaste)})`)
    assert.ok(
      getClipboard() === plainPaste,
      "plain paste fixture did not reach the Windows clipboard"
    )
    await press("Paste", "[data-terminal-panel]")
    await see("Write-Output ('PASTE_'+'ONCE')", ".xterm-rows")
    await typeCommand("")
    await see("PASTE_ONCE", ".xterm-rows")
    assert.equal(
      await evaluate(
        "[...document.querySelectorAll('.xterm-rows > div')].filter(e=>e.textContent.trim()==='PASTE_ONCE').length"
      ),
      1
    )
    const unicodePaste = "Write-Output ('UNICODE_' + [char]0x03BB)"
    await evaluate(`navigator.clipboard.writeText(${literal(unicodePaste)})`)
    assert.ok(
      getClipboard() === unicodePaste,
      "Unicode paste fixture did not reach the Windows clipboard"
    )
    await press("Paste", "[data-terminal-panel]")
    await see("Write-Output ('UNICODE_' + [char]0x03BB)", ".xterm-rows")
    await typeCommand("")
    await see("UNICODE_λ", ".xterm-rows")
    assert.equal(
      await evaluate(
        "[...document.querySelectorAll('.xterm-rows > div')].filter(e=>e.textContent.trim()==='UNICODE_λ').length"
      ),
      1
    )
    await evaluate(
      `navigator.clipboard.writeText(${literal("Write-Output ('MULTILINE_'+'CANCEL')\r\nWrite-Output ('MULTILINE_'+'SECOND')")})`
    )
    await press("Paste", "[data-terminal-panel]")
    await see("Paste multiple lines into PowerShell?", "[role=alertdialog]")
    await press("Cancel", "[role=alertdialog]")
    await delay(200)
    assert.equal(
      await evaluate(
        "document.querySelector('.xterm-rows').textContent.includes('MULTILINE_CANCEL')"
      ),
      false
    )
    await press("Paste", "[data-terminal-panel]")
    await see("Paste multiple lines into PowerShell?", "[role=alertdialog]")
    await press("Paste", "[role=alertdialog]")
    await see("Write-Output ('MULTILINE_'+'SECOND')", ".xterm-rows")
    await typeCommand("")
    await see("MULTILINE_SECOND", ".xterm-rows")
    assert.equal(
      await evaluate(
        "[...document.querySelectorAll('.xterm-rows > div')].filter(e=>e.textContent.trim()==='MULTILINE_SECOND').length"
      ),
      1
    )
    await command("Browser.setPermission", {
      origin: app.origin,
      permission: { name: "clipboard-read" },
      setting: "denied",
    })
    await press("Paste", "[data-terminal-panel]")
    await see("Clipboard access was denied.", "[data-terminal-panel]")
    await command("Browser.grantPermissions", {
      origin: app.origin,
      permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
    })
    const sentinel = "SAFE_CLIPBOARD_SENTINEL"
    await evaluate(`navigator.clipboard.writeText(${literal(sentinel)})`)
    await typeCommand(
      "[Console]::Write([char]27 + ']52;c;Rk9SR0VE' + [char]7); [Console]::Write([char]27 + ']52;c;?' + [char]7); [Console]::Write([char]27 + ']0;FORGED_TITLE' + [char]7); [Console]::Write([char]27 + ']8;;https://example.invalid/' + [char]7 + 'UNSAFE_LINK' + [char]27 + ']8;;' + [char]7); Write-Output ('OSC_'+'DONE')"
    )
    await see("OSC_DONE", ".xterm-rows")
    assert.ok(
      getClipboard() === sentinel,
      "terminal output changed the Windows clipboard"
    )
    assert.equal(
      await evaluate("document.title.includes('FORGED_TITLE')"),
      false
    )
    assert.equal(
      await evaluate(
        "document.querySelector('.xterm-rows').textContent.includes('SAFE_CLIPBOARD_SENTINEL')"
      ),
      false
    )
    const linkPoint = await evaluate(
      `(() => { const row=[...document.querySelectorAll('.xterm-rows > div')].find(e=>e.textContent.includes('UNSAFE_LINK')); if(!row)return null; const ctx=document.createElement('canvas').getContext('2d');ctx.font=getComputedStyle(row).font;const r=row.getBoundingClientRect();return {x:r.x+(row.textContent.indexOf('UNSAFE_LINK')+3)*ctx.measureText('W').width,y:r.y+r.height/2} })()`
    )
    assert.ok(linkPoint, "synthetic terminal link was not rendered")
    await command("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      ...linkPoint,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mousePressed",
      button: "left",
      clickCount: 1,
      ...linkPoint,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button: "left",
      clickCount: 1,
      ...linkPoint,
    })
    assert.equal(await evaluate("location.pathname"), "/projects")
    await typeCommand("Write-Output ('NORMAL_'+'BUFFER_SENTINEL')")
    await see("NORMAL_BUFFER_SENTINEL", ".xterm-rows")
    const pasteConsumer = join(fixture, "paste-consumer.cjs")
    await writeFile(
      pasteConsumer,
      `process.stdin.setRawMode?.(true);let n=0;console.log('PASTE_CONSUMER_READY');process.stdin.on('data',b=>{n+=b.length;if(n>=60000){console.log('LARGE_PASTE_OK:'+n);process.exit(0)}});process.stdin.resume();`,
      "utf8"
    )
    await typeCommand(
      `& '${process.execPath.replaceAll("'", "''")}' '${pasteConsumer.replaceAll("'", "''")}'`
    )
    await see("PASTE_CONSUMER_READY", ".xterm-rows")
    await evaluate("navigator.clipboard.writeText('x'.repeat(60000))")
    assert.ok(
      getClipboard() === "x".repeat(60_000),
      "large paste fixture did not reach the Windows clipboard"
    )
    await press("Paste", "[data-terminal-panel]")
    await see("LARGE_PASTE_OK:60000", ".xterm-rows")
    const altFixture = join(fixture, "alternate-screen.cjs")
    await writeFile(
      altFixture,
      `const esc='\\x1b[';let n=0;const draw=()=>process.stdout.write(esc+'2J'+esc+'H'+esc+'2;4H'+esc+'31mALT_SCREEN_'+(++n)+esc+'0m'+esc+'4;8HRESIZE_READY');process.stdout.write(esc+'?1049h'+esc+'?25l');draw();process.stdout.on('resize',draw);process.stdin.on('data',b=>{if(b.includes(113)){process.stdout.write(esc+'?25h'+esc+'?1049l');process.exit(0)}else draw()});process.stdin.resume();`,
      "utf8"
    )
    await typeCommand(
      `& '${process.execPath.replaceAll("'", "''")}' '${altFixture.replaceAll("'", "''")}'`
    )
    await see("ALT_SCREEN_1", ".xterm-rows")
    assert.equal(
      await evaluate("document.querySelectorAll('.xterm-cursor').length"),
      0
    )
    assert.equal(
      await evaluate(
        "document.querySelector('.xterm-rows').textContent.includes('NORMAL_BUFFER_SENTINEL')"
      ),
      false
    )
    await typeCommand("r")
    await see("ALT_SCREEN_2", ".xterm-rows")
    const beforeResize = (await api(`/api/terminals/${terminal.id}`)).body.data
      .dimensions
    await command("Emulation.setDeviceMetricsOverride", {
      width: 768,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await waitFor(
      async () =>
        (await api(`/api/terminals/${terminal.id}`)).body.data.dimensions
          .columns !== beforeResize.columns,
      "native resize acknowledgment"
    )
    await typeCommand("r")
    await see("ALT_SCREEN_3", ".xterm-rows")
    await command("Page.reload")
    await see("ALT_SCREEN_", ".xterm-rows")
    assert.equal(
      (await api(`/api/terminals/${terminal.id}`)).body.data.instanceId,
      terminal.instanceId
    )
    await stop(next)
    next = startNext(environment)
    await waitFor(
      async () =>
        (await api("/api/daemon/status")).body.data?.state === "connected",
      "restarted terminal gateway",
      20_000
    )
    await navigate("/projects")
    await see("ALT_SCREEN_", ".xterm-rows")
    await waitFor(
      async () =>
        (await api(`/api/terminals/${terminal.id}`)).body.data.status ===
        "RUNNING",
      "alternate viewer reattachment"
    )
    await delay(500)
    await typeCommand("q")
    await see("NORMAL_BUFFER_SENTINEL", ".xterm-rows")
    await waitFor(
      () => evaluate("document.querySelectorAll('.xterm-cursor').length > 0"),
      "restored visible terminal cursor"
    )
    await typeCommand("Write-Output ('AFTER_'+'ALT_OK')")
    await see("AFTER_ALT_OK", ".xterm-rows")
    await press("Delete terminal", "[data-terminal-panel]")
    await waitFor(
      async () =>
        (await api(`/api/terminals/${terminal.id}`)).body.data.exit
          ?.cleanupVerified,
      "alternate terminal cleanup"
    )
    await navigate(`/projects/${projectId}`)
    await press("Open Terminal", "main")
    await press("New Terminal", "[data-terminal-panel]")
    await see("PS ", ".xterm-rows")
    const projectTerminal = (
      await api("/api/terminals")
    ).body.data.terminals.find((item) => item.projectId === projectId)
    assert.ok(projectTerminal)
    await typeCommand(
      `& '${process.execPath.replaceAll("'", "''")}' '${altFixture.replaceAll("'", "''")}'`
    )
    await see("ALT_SCREEN_1", ".xterm-rows")
    await press("Collapse panel", "[data-terminal-panel]")
    await waitFor(
      () => evaluate("!document.querySelector('[data-terminal-panel]')"),
      "project workspace closure"
    )
    await waitFor(
      async () =>
        (await api(`/api/terminals/${projectTerminal.id}`)).body.data.status ===
        "DETACHED",
      "alternate drawer detach"
    )
    await press("Open Terminal", "main")
    await waitFor(
      () => evaluate("!!document.querySelector('[data-terminal-panel]')"),
      "project workspace reopening"
    )
    await see("ALT_SCREEN_1", ".xterm-rows")
    assert.equal(
      (await api(`/api/terminals/${projectTerminal.id}`)).body.data.instanceId,
      projectTerminal.instanceId
    )
    await typeCommand("q")
    await see("PS ", ".xterm-rows")
    await press("Delete terminal", "[data-terminal-panel]")
    await waitFor(
      async () =>
        (await api(`/api/terminals/${projectTerminal.id}`)).body.data.exit
          ?.cleanupVerified,
      "alternate drawer cleanup"
    )
    assert.equal(tokenSeen, false)
    assert.deepEqual(browserErrors, [])
    console.log(
      `terminal final browser mode=${nextMode}; clipboard OS copy/paste/Unicode/multiline/failure/OSC=true; alternate screen/refresh/web restart=true`
    )
  } else if (terminalsOnly) {
    // This branch reuses the same Edge target and CDP connection for tooltip
    // verification and the existing native terminal and service-log workflow.
    const alternateService = await api(`/api/projects/${projectId}/services`, {
      method: "POST",
      body: JSON.stringify({
        name: "Alternate log service",
        category: "CUSTOM",
        workingDirectory: projectRoot,
        executable: process.execPath,
        arguments: [
          "-e",
          "console.log('ALTERNATE_LOG_OK');setInterval(()=>console.log('alternate tick'),250)",
        ],
        configuredPort: null,
        portStrategy: "MONITOR_ONLY",
        portEnvironmentVariable: null,
        portArguments: [],
      }),
    })
    assert.equal(alternateService.response.status, 201)
    const alternateServiceId = alternateService.body.data.id
    const primaryServiceScope = `[data-service-id="${serviceId}"]`
    assert.equal(
      (
        await api(
          `/api/projects/${projectId}/services/${alternateServiceId}/start`,
          { method: "POST" }
        )
      ).response.status,
      200
    )
    const typeCommand = async (text) => {
      await evaluate("document.querySelector('.xterm-helper-textarea').focus()")
      await command("Input.insertText", { text })
      await command("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      })
      await command("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      })
    }
    await openBrowser(join(fixture, "edge-profile"))
    await navigate("/settings")
    await waitFor(
      () =>
        evaluate(
          "Object.keys(document.querySelector('footer [data-terminal-panel-toggle]')).some((key) => key.startsWith('__reactProps$'))"
        ),
      "hydrated tooltip verification shell",
      nextMode === "dev" ? 90_000 : 15_000
    )
    await verifyTooltipInteractions()
    assert.equal((await fetch(new URL("/terminal", app))).status, 404)
    await navigate("/terminal")
    await see("This page could not be found.", "main")
    assert.equal(
      await evaluate("!!document.querySelector('[data-terminal-panel]')"),
      false
    )
    await navigate("/projects")
    await waitFor(
      () =>
        evaluate(
          "Object.keys(document.querySelector('footer [data-terminal-panel-toggle]')).some((key) => key.startsWith('__reactProps$'))"
        ),
      "hydrated terminal workspace toggle"
    )
    await evaluate(
      "document.querySelector('footer [data-terminal-panel-toggle]').click()"
    )
    await see("No terminal sessions", "[data-terminal-panel]")
    await delay(300)
    if (nextMode === "dev") assert.equal(hmrConnected, true)
    await waitFor(
      () =>
        evaluate(
          "Object.keys(document.querySelector('button[aria-label=\"Change theme\"]')).some((key) => key.startsWith('__reactProps$'))"
        ),
      "hydrated theme selector"
    )
    await command("Page.bringToFront")
    for (const theme of ["Light", "Dark", "System"]) {
      if (nextMode === "dev") {
        await evaluate(
          "document.querySelector('button[aria-label=\"Change theme\"]').focus()"
        )
        await command("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: "Enter",
          code: "Enter",
          text: "\r",
          unmodifiedText: "\r",
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        })
        await command("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
        })
      } else await press("Change theme")
      const option = `([...document.querySelectorAll('[role=menuitemradio]')].find(el => el.textContent.trim() === ${literal(theme)}))`
      await waitFor(() => evaluate(`!!${option}`), `${theme} theme option`)
      await evaluate(`${option}.click()`)
      await waitFor(
        () =>
          evaluate(
            `localStorage.getItem('theme') === ${literal(theme.toLowerCase())}`
          ),
        `${theme} terminal theme`
      )
      await waitFor(
        () => evaluate("!document.querySelector('[role=menuitemradio]')"),
        "closed theme menu"
      )
      const connectedPresentation = await evaluate(
        `(() => { const item=document.querySelector('[data-daemon-state="connected"]'); return item ? { color:getComputedStyle(item).color, className:item.className } : null })()`
      )
      assert.ok(
        connectedPresentation?.className.includes("text-emerald-600"),
        `${theme} connected daemon class`
      )
      assert.match(connectedPresentation.color, /^(lab|oklch|rgb)/)
      const surfaces = await evaluate(`(() => {
        const color = (selector) => getComputedStyle(document.querySelector(selector)).backgroundColor
        return { dark: document.documentElement.classList.contains('dark'), systemDark: matchMedia('(prefers-color-scheme: dark)').matches,
          body: color('body'), rail: color('[data-primary-navigation-rail]'), sidebar: color('[data-projects-contextual-sidebar]'),
          header: color('[data-main-workspace] header'), footer: color('footer'), panel: color('[data-terminal-panel]'),
          card: getComputedStyle(document.documentElement).getPropertyValue('--card').trim() }
      })()`)
      assert.equal(
        surfaces.dark,
        theme === "Dark" || (theme === "System" && surfaces.systemDark)
      )
      if (surfaces.dark) {
        for (const region of ["rail", "sidebar", "header", "footer", "panel"])
          assert.equal(
            surfaces[region],
            surfaces.body,
            `${theme} ${region} background`
          )
        assert.notEqual(surfaces.card, surfaces.body)
      } else if (theme === "Light") {
        assert.match(
          surfaces.body,
          /^(rgb\(255, 255, 255\)|oklch\(1 0 0\)|lab\(100 0 0\))$/
        )
      }
      console.log(`theme_surfaces=${JSON.stringify({ theme, ...surfaces })}`)
    }
    await command("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: "light" }],
    })
    await waitFor(
      () => evaluate("!document.documentElement.classList.contains('dark')"),
      "System theme resolving to Light"
    )
    assert.match(
      await evaluate("getComputedStyle(document.body).backgroundColor"),
      /^(rgb\(255, 255, 255\)|oklch\(1 0 0\)|lab\(100 0 0\))$/
    )
    await command("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: "dark" }],
    })
    await waitFor(
      () => evaluate("document.documentElement.classList.contains('dark')"),
      "System theme resolving to Dark"
    )
    await command("Emulation.setEmulatedMedia", { features: [] })
    await press("New Terminal", "[data-terminal-panel]")
    await see("PS ", ".xterm-rows")
    await typeCommand("Write-Output ('DEVSTATION_'+'BROWSER_OK')")
    await see("DEVSTATION_BROWSER_OK", ".xterm-rows")
    await typeCommand("Write-Output ('UNICODE_' + [char]0x03BB)")
    await see("UNICODE_λ", ".xterm-rows")
    await typeCommand("Write-Host ('ANSI_'+'RED') -ForegroundColor Red")
    await waitFor(
      () =>
        evaluate(
          "Array.from(document.querySelectorAll('.xterm-rows > div')).some(row => Array.from(row.querySelectorAll('.xterm-fg-9')).map(el => el.textContent).join('').includes('ANSI_RED'))"
        ),
      "rendered ANSI colour"
    )
    await typeCommand("Start-Sleep -Seconds 15")
    await delay(750)
    await command("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "c",
      code: "KeyC",
      windowsVirtualKeyCode: 67,
      modifiers: 2,
    })
    await command("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "c",
      code: "KeyC",
      windowsVirtualKeyCode: 67,
      modifiers: 2,
    })
    await delay(300)
    await typeCommand("Write-Output ('AFTER_'+'INTERRUPT')")
    await waitFor(
      () =>
        evaluate(
          "document.querySelector('.xterm-rows').innerText.includes('AFTER_INTERRUPT')"
        ),
      "Ctrl+C interrupted foreground work",
      5_000
    )
    await pressLabelPrefix("Rename ", "[data-terminal-panel]")
    await evaluate(
      "document.querySelector('input[aria-label=\"Terminal name\"]').select()"
    )
    await command("Input.insertText", { text: "Global fixture" })
    await press("Save", "[data-terminal-panel]")
    await see("Global fixture", "[data-terminal-panel]")
    // Add a device-status query to the first replayed frame after reload.
    const { identifier: replayProbe } = await command(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: `(() => {
          const NativeWebSocket = window.WebSocket
          window.replayQueryInjected = false
          window.WebSocket = class extends NativeWebSocket {
            constructor(url, protocols) {
              super(url, protocols)
              if (new URL(url, location.href).pathname !== "/api/terminals/connect") return
              window.WebSocket = NativeWebSocket
              this.addEventListener("message", (event) => {
                const frame = JSON.parse(event.data)
                if (window.replayQueryInjected || frame.type !== "output" || frame.sequence !== 1) return
                window.replayQueryInjected = true
                event.stopImmediatePropagation()
                frame.data = btoa(String.fromCharCode(27) + "[5n" + atob(frame.data))
                this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }))
              })
            }
          }
        })()`,
      }
    )
    await command("Page.reload")
    await see("AFTER_INTERRUPT", ".xterm-rows")
    await command("Page.removeScriptToEvaluateOnNewDocument", { identifier: replayProbe })
    await typeCommand("Write-Output ('AFTER_'+'REPLAY_OK')")
    await see("AFTER_REPLAY_OK", ".xterm-rows")
    assert.equal(await evaluate("window.replayQueryInjected"), true)
    assert.equal(
      await evaluate(
        'document.querySelector("[data-terminal-panel]").textContent.includes("Terminal display is restoring.")'
      ),
      false
    )
    console.log("Terminal replay cleared the restoring message and accepted input.")
    const current = (await api("/api/terminals")).body.data.terminals[0]
    await press("Delete terminal", "[data-terminal-panel]")
    await waitFor(
      async () =>
        (await api(`/api/terminals/${current.id}`)).body.data.exit
          ?.cleanupVerified,
      "terminal cleanup"
    )
    await press("Collapse panel", "[data-terminal-panel]")
    await navigate(`/projects/${projectId}`)
    assert.equal(
      await evaluate(
        "document.querySelector('footer [data-terminal-panel-toggle]').getAttribute('aria-pressed')"
      ),
      "false"
    )
    await waitFor(
      () =>
        evaluate(
          "Object.keys(document.querySelector('footer [data-terminal-panel-toggle]')).some((key) => key.startsWith('__reactProps$'))"
        ),
      "hydrated terminal panel toggle"
    )
    await delay(500)
    await command("Page.bringToFront")
    await evaluate(
      "document.querySelector('footer [data-terminal-panel-toggle]').focus()"
    )
    assert.equal(
      await evaluate(
        "document.activeElement === document.querySelector('footer [data-terminal-panel-toggle]')"
      ),
      true
    )
    await command("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Enter",
      code: "Enter",
      text: "\r",
      unmodifiedText: "\r",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    })
    await command("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
    })
    await waitFor(
      () => evaluate("!!document.querySelector('[data-terminal-panel]')"),
      "keyboard terminal panel opening"
    )
    assert.equal(
      await evaluate(
        "document.querySelector('footer [data-terminal-panel-toggle]').getAttribute('aria-pressed')"
      ),
      "true"
    )
    await evaluate(
      "document.querySelector('footer [data-terminal-panel-toggle]').focus()"
    )
    await command("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Enter",
      code: "Enter",
      text: "\r",
      unmodifiedText: "\r",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    })
    await command("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
    })
    await waitFor(
      () => evaluate("!document.querySelector('[data-terminal-panel]')"),
      "keyboard terminal panel hiding"
    )
    await press("Open Terminal", "main")
    await command("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    })
    assert.equal(
      await evaluate(
        "document.querySelector('footer [data-terminal-panel-toggle]').getAttribute('aria-pressed')"
      ),
      "true"
    )
    assert.equal(
      await evaluate(
        "document.querySelectorAll('footer [data-terminal-panel-toggle]').length"
      ),
      1
    )
    assert.equal(
      await evaluate(
        "document.querySelectorAll('footer [data-service-logs-toggle]').length"
      ),
      0
    )
    assert.equal(
      await evaluate("!!document.querySelector('[data-terminal-only-header]')"),
      true
    )
    assert.equal(
      await evaluate(
        "document.querySelectorAll('[data-bottom-workspace] [role=tablist][aria-label=\"Bottom workspace\"]').length"
      ),
      0
    )
    await press("New Terminal", "[data-terminal-panel]")
    await see("PS ", ".xterm-rows")
    await typeCommand("Write-Output ('CWD_' + (Get-Location).Path)")
    await waitFor(
      () =>
        evaluate(
          `document.querySelector('.xterm-rows').textContent.toLowerCase().includes(${literal(("CWD_" + projectRoot).toLowerCase())})`
        ),
      "actual PowerShell project working directory"
    )
    const projectTerminal = (
      await api("/api/terminals")
    ).body.data.terminals.find((item) => item.projectId === projectId)
    assert.equal(
      projectTerminal.startingDirectory.toLowerCase(),
      projectRoot.toLowerCase()
    )
    const verifyProjectModalContinuity = async (kind) => {
      await command("Emulation.setDeviceMetricsOverride", {
        width: 1440,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      })
      const before = await api(`/api/terminals/${projectTerminal.id}`)
      const height = await evaluate(
        "document.querySelector('[data-bottom-workspace]').getBoundingClientRect().height"
      )
      const route = await evaluate("location.pathname")
      const logsActive = await evaluate(
        "document.querySelector('[data-service-logs-workspace]') !== null"
      )
      if (kind === "create")
        await press("Add Project", "[data-projects-contextual-sidebar]")
      else await press("Edit Project", "main")
      await see(
        kind === "create" ? "Create project" : "Edit project",
        "[data-project-management-dialog]"
      )
      assert.equal(await evaluate("location.pathname"), route)
      assert.equal(
        await evaluate(
          "document.querySelector('[data-project-management-dialog]').contains(document.activeElement)"
        ),
        true
      )
      assert.equal(
        await evaluate(
          "document.activeElement?.classList.contains('xterm-helper-textarea')"
        ),
        false
      )
      await press("Cancel", "[data-project-management-dialog]")
      await waitFor(
        () =>
          evaluate(
            "!document.querySelector('[data-project-management-dialog]')"
          ),
        "project management closed"
      )
      const after = await api(`/api/terminals/${projectTerminal.id}`)
      assert.equal(after.body.data.instanceId, before.body.data.instanceId)
      assert.ok(["RUNNING", "DETACHED"].includes(after.body.data.status))
      assert.ok(
        Math.abs(
          (await evaluate(
            "document.querySelector('[data-bottom-workspace]').getBoundingClientRect().height"
          )) - height
        ) <= 1
      )
      assert.equal(await evaluate("location.pathname"), route)
      if (logsActive) await press("Terminal", "[data-bottom-workspace]")
      await see("PS ", ".xterm-rows")
      await waitFor(
        async () =>
          (await api(`/api/terminals/${projectTerminal.id}`)).body.data
            .attached === true,
        "terminal viewer reattached after modal"
      )
      await delay(250)
      await typeCommand(`Write-Output 'MODAL_${kind.toUpperCase()}_CONTINUITY'`)
      await see(`MODAL_${kind.toUpperCase()}_CONTINUITY`, ".xterm-rows")
      if (logsActive) await press("Service Logs", "[data-bottom-workspace]")
    }
    await verifyProjectModalContinuity("create")
    const homeContinuityHeight = await evaluate(
      "document.querySelector('[data-bottom-workspace]').getBoundingClientRect().height"
    )
    const homeContinuityInstance = (
      await api(`/api/terminals/${projectTerminal.id}`)
    ).body.data.instanceId
    await click(control("Home", "[data-primary-navigation-rail]"), "Home rail")
    await see("Your local development workspace.", "main")
    assert.equal(
      await evaluate(
        "document.querySelector('[data-projects-contextual-sidebar] [aria-current=page]') === null"
      ),
      true
    )
    assert.equal(
      (await api(`/api/terminals/${projectTerminal.id}`)).body.data.instanceId,
      homeContinuityInstance
    )
    assert.ok(
      Math.abs(
        (await evaluate(
          "document.querySelector('[data-bottom-workspace]').getBoundingClientRect().height"
        )) - homeContinuityHeight
      ) <= 1
    )
    await typeCommand("Write-Output 'HOME_ROUTE_CONTINUITY'")
    await see("HOME_ROUTE_CONTINUITY", ".xterm-rows")
    await click(
      `document.querySelector('[data-projects-contextual-sidebar] a[href="/projects/${projectId}"]')`,
      "project sidebar navigation"
    )
    await waitFor(
      () => evaluate(`location.pathname === "/projects/${projectId}"`),
      "project route restored"
    )
    const beforeServiceNavigation = await api(
      `/api/terminals/${projectTerminal.id}`
    )
    const serviceNavigationHeight = await evaluate(
      "document.querySelector('[data-bottom-workspace]').getBoundingClientRect().height"
    )
    await press(`View details for Log service`, primaryServiceScope)
    await waitFor(
      () =>
        evaluate(
          `location.pathname === "/projects/${projectId}/services/${serviceId}"`
        ),
      "service details route"
    )
    await see("Command preview", "main")
    assert.equal(
      (await api(`/api/terminals/${projectTerminal.id}`)).body.data.instanceId,
      beforeServiceNavigation.body.data.instanceId
    )
    assert.ok(
      Math.abs(
        (await evaluate(
          "document.querySelector('[data-bottom-workspace]').getBoundingClientRect().height"
        )) - serviceNavigationHeight
      ) <= 1
    )
    const overview = "[aria-labelledby=service-overview-heading]"
    const serviceRuntime = async () =>
      (await api(`/api/projects/${projectId}/services/${serviceId}/runtime`))
        .body.data
    await press("Start", overview)
    await waitFor(
      async () => (await serviceRuntime())?.status === "RUNNING",
      "overview service running"
    )
    const overviewExecution = await serviceRuntime()
    await press("View logs", overview)
    await see(
      `Execution ${overviewExecution.executionId.slice(0, 8)}`,
      "[data-service-logs-workspace]"
    )
    await see(
      `PID=${overviewExecution.pid}`,
      '[aria-label="Service log output"]'
    )
    await press("Stop", overview)
    await waitFor(
      async () => (await serviceRuntime())?.status === "STOPPED",
      "overview service stopped"
    )
    await see("Runtime stopped", "[data-service-logs-workspace]")
    await see(
      `PID=${overviewExecution.pid}`,
      '[aria-label="Service log output"]'
    )
    await press("Terminal", "[data-bottom-workspace]")
    await see("PS ", ".xterm-rows")
    await waitFor(
      async () =>
        (await api(`/api/terminals/${projectTerminal.id}`)).body.data
          .attached === true,
      "service details terminal reattachment"
    )
    await delay(250)
    await typeCommand("Write-Output 'SERVICE_DETAILS_CONTINUITY'")
    await see("SERVICE_DETAILS_CONTINUITY", ".xterm-rows")
    await press("Back to project services", "main")
    await waitFor(
      () => evaluate(`location.pathname === "/projects/${projectId}"`),
      "project route after service details"
    )
    await press("Start All", "main")
    await waitFor(
      async () =>
        (await api(`/api/projects/${projectId}/services/runtime`)).body.data
          .summary.running === 2,
      "bulk start running services"
    )
    await press("Stop All", "main")
    await waitFor(
      async () =>
        (await api(`/api/projects/${projectId}/services/runtime`)).body.data
          .summary.running === 0,
      "bulk stop services"
    )
    await press("Start", primaryServiceScope)
    await see("Running", primaryServiceScope)
    await press("View Logs", primaryServiceScope)
    await see("PID=", "[data-service-logs-workspace]")
    await verifyProjectModalContinuity("edit")
    await command("Emulation.setDeviceMetricsOverride", {
      width: 800,
      height: 600,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await see("PID=", "[data-service-logs-workspace]")
    assert.equal(
      (
        await api(`/api/projects/${projectId}/services/runtime`)
      ).body.data.services.find((item) => item.serviceId === serviceId).status,
      "RUNNING"
    )
    assert.equal(
      await evaluate("!!document.querySelector('[role=dialog]')"),
      false
    )
    assert.equal(
      await evaluate(
        "document.querySelectorAll('[data-bottom-workspace] [role=tablist][aria-label=\"Bottom workspace\"] [role=tab]').length"
      ),
      2
    )
    await choose(
      "document.querySelector('[aria-label=\"Output source\"]')",
      "stderr"
    )
    await see("stderr <script>", "[data-service-logs-workspace]")
    await choose(
      "document.querySelector('[aria-label=\"Output source\"]')",
      "All output"
    )
    await evaluate(
      `(()=>{const input=document.querySelector('[data-service-logs-workspace] input[aria-label="Search log output"]');input.focus();input.select()})()`
    )
    await command("Input.insertText", { text: "NO MATCH" })
    await see("No visible output matches", "[data-service-logs-workspace]")
    await evaluate(
      `(()=>{const input=document.querySelector('[data-service-logs-workspace] input[aria-label="Search log output"]');input.focus();input.select()})()`
    )
    await command("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
    })
    await command("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
    })
    await press("Pause", "[data-service-logs-workspace]")
    await press("Resume", "[data-service-logs-workspace]")
    await press("Copy visible", "[data-service-logs-workspace]")
    await see("Copied", "[data-service-logs-workspace]")
    for (const label of ["Wrap", "Time"]) {
      const before = await evaluate(
        `${control(label, "[data-service-logs-workspace]")}.getAttribute('aria-pressed')`
      )
      await press(label, "[data-service-logs-workspace]")
      assert.notEqual(
        await evaluate(
          `${control(label, "[data-service-logs-workspace]")}.getAttribute('aria-pressed')`
        ),
        before
      )
    }
    const logOutputOverflows = await evaluate(
      `(()=>{const output=document.querySelector('[aria-label="Service log output"]');return output.scrollHeight-output.clientHeight>32})()`
    )
    if (logOutputOverflows) {
      await evaluate(
        `(()=>{const output=document.querySelector('[aria-label="Service log output"]');output.scrollTop=0;output.dispatchEvent(new Event('scroll',{bubbles:true}))})()`
      )
      await see("Jump to Latest", "[data-service-logs-workspace]")
      await press("Jump to Latest", "[data-service-logs-workspace]")
    }
    await press("Pause", "[data-service-logs-workspace]")
    await see("Resume", "[data-service-logs-workspace]")
    await press("Clear View", "[data-service-logs-workspace]")
    await see("No visible output matches", "[data-service-logs-workspace]")
    await press("Resume", "[data-service-logs-workspace]")
    await see("tick", "[data-service-logs-workspace]")
    const logsHeight = await evaluate(
      "document.querySelector('[data-bottom-workspace]').getBoundingClientRect().height"
    )
    const serviceListHandle = await evaluate(
      `(()=>{const r=document.querySelector('[aria-label="Resize service log list"]').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`
    )
    await command("Input.dispatchMouseEvent", {
      type: "mousePressed",
      button: "left",
      clickCount: 1,
      ...serviceListHandle,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      button: "left",
      x: serviceListHandle.x - 40,
      y: serviceListHandle.y,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button: "left",
      clickCount: 1,
      x: serviceListHandle.x - 40,
      y: serviceListHandle.y,
    })
    const serviceListWidth = await evaluate(
      "document.querySelector('[data-service-log-list]').getBoundingClientRect().width"
    )
    await press("Alternate log service", "[data-service-log-list]")
    await see("ALTERNATE_LOG_OK", "[data-service-logs-workspace]")
    assert.ok(
      Math.abs(
        (await evaluate(
          "document.querySelector('[data-bottom-workspace]').getBoundingClientRect().height"
        )) - logsHeight
      ) <= 1
    )
    await press("Log service", "[data-service-log-list]")
    await see("PID=", "[data-service-logs-workspace]")
    const beforeRestart = (
      await api(`/api/projects/${projectId}/services/runtime`)
    ).body.data.services.find((item) => item.serviceId === serviceId)
    const restartedPrimary = await api(
      `/api/projects/${projectId}/services/${serviceId}/restart`,
      { method: "POST" }
    )
    assert.equal(restartedPrimary.response.status, 200)
    assert.notEqual(
      restartedPrimary.body.data.executionId,
      beforeRestart.executionId
    )
    await see(
      `PID=${restartedPrimary.body.data.pid}`,
      "[data-service-logs-workspace]"
    )
    const contextualHeight = await evaluate(
      "document.querySelector('[data-bottom-workspace]').getBoundingClientRect().height"
    )
    await press("Maximize workspace", "[data-bottom-workspace]")
    const logMaximizedBounds = await evaluate(`(() => {
      const panel = document.querySelector('[data-bottom-workspace]').getBoundingClientRect()
      const nav = document.querySelector('[data-main-workspace] header').getBoundingClientRect()
      const status = document.querySelector('footer').getBoundingClientRect()
      const main = document.querySelector('main')
      return { panel: [panel.top, panel.bottom, panel.height], navBottom: nav.bottom, statusTop: status.top,
        main: [main.getBoundingClientRect().height, getComputedStyle(main).display], scroll: [scrollX, scrollY] }
    })()`)
    assert.ok(
      Math.abs(logMaximizedBounds.panel[0] - logMaximizedBounds.navBottom) <= 1,
      JSON.stringify(logMaximizedBounds)
    )
    assert.ok(
      Math.abs(logMaximizedBounds.panel[1] - logMaximizedBounds.statusTop) <= 1,
      JSON.stringify(logMaximizedBounds)
    )
    assert.equal(logMaximizedBounds.main[0], 0)
    assert.equal(logMaximizedBounds.main[1], "none")
    assert.deepEqual(logMaximizedBounds.scroll, [0, 0])
    await press("Restore workspace", "[data-bottom-workspace]")
    await waitFor(
      () =>
        evaluate(
          `Math.abs(document.querySelector('[data-bottom-workspace]').getBoundingClientRect().height-${contextualHeight})<=1`
        ),
      "service logs custom height after restore"
    )
    await press("Collapse panel", "[data-bottom-workspace]")
    await waitFor(
      () => evaluate("!document.querySelector('[data-bottom-workspace]')"),
      "contextual workspace collapse"
    )
    assert.equal(
      (
        await api(`/api/projects/${projectId}/services/runtime`)
      ).body.data.services.find((item) => item.serviceId === serviceId).status,
      "RUNNING"
    )
    await press("Open terminal workspace")
    assert.equal(
      await evaluate("!!document.querySelector('[data-terminal-only-header]')"),
      true
    )
    assert.equal(
      await evaluate(
        "document.querySelectorAll('[data-bottom-workspace] [role=tablist][aria-label=\"Bottom workspace\"]').length"
      ),
      0
    )
    await press("View Logs", primaryServiceScope)
    await see(
      `PID=${restartedPrimary.body.data.pid}`,
      "[data-service-logs-workspace]"
    )
    assert.equal(
      await evaluate(
        "document.querySelectorAll('[data-service-logs-workspace] [aria-label=\"Service log output\"]').length"
      ),
      1
    )
    await press("Stop", primaryServiceScope)
    await see("Stopped", primaryServiceScope)
    await press("Terminal", "[data-bottom-workspace]")
    await see("PS ", ".xterm-rows")
    assert.ok(
      Math.abs(
        (await evaluate(
          "document.querySelector('[data-bottom-workspace]').getBoundingClientRect().height"
        )) - 320
      ) <= 1
    )
    assert.equal(
      (
        await api(
          `/api/projects/${projectId}/services/${alternateServiceId}/stop`,
          { method: "POST" }
        )
      ).response.status,
      200
    )
    const defaultPanelHeight = await evaluate(
      "document.querySelector('[data-terminal-panel]').getBoundingClientRect().height"
    )
    assert.ok(
      Math.abs(defaultPanelHeight - 320) <= 1,
      `default panel height was ${defaultPanelHeight}`
    )
    const initialDimensions = (
      await api(`/api/terminals/${projectTerminal.id}`)
    ).body.data.dimensions
    const panelHandle = await evaluate(
      `(()=>{const r=document.querySelector('[aria-label="Resize bottom workspace"]').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`
    )
    await command("Input.dispatchMouseEvent", {
      type: "mousePressed",
      button: "left",
      clickCount: 1,
      ...panelHandle,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      button: "left",
      x: panelHandle.x,
      y: panelHandle.y - 80,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button: "left",
      clickCount: 1,
      x: panelHandle.x,
      y: panelHandle.y - 80,
    })
    await waitFor(
      async () =>
        (await api(`/api/terminals/${projectTerminal.id}`)).body.data.dimensions
          .rows !== initialDimensions.rows,
      "native pointer panel resize"
    )
    const customPanelHeight = await evaluate(
      "document.querySelector('[data-terminal-panel]').getBoundingClientRect().height"
    )
    assert.ok(customPanelHeight > defaultPanelHeight + 50)
    await press("Collapse panel", "[data-terminal-panel]")
    await waitFor(
      () => evaluate("!document.querySelector('[data-terminal-panel]')"),
      "first panel hiding"
    )
    assert.equal(
      await evaluate(
        "document.querySelector('footer [data-terminal-panel-toggle]').getAttribute('aria-pressed')"
      ),
      "false"
    )
    await waitFor(
      async () =>
        (await api(`/api/terminals/${projectTerminal.id}`)).body.data.status ===
        "DETACHED",
      "first panel detach"
    )
    await press("Open terminal workspace")
    await see("PS ", ".xterm-rows")
    assert.equal(
      await evaluate(
        "document.querySelector('footer [data-terminal-panel-toggle]').getAttribute('aria-pressed')"
      ),
      "true"
    )
    const reopenedPanelHeight = await evaluate(
      "document.querySelector('[data-terminal-panel]').getBoundingClientRect().height"
    )
    assert.ok(
      Math.abs(reopenedPanelHeight - defaultPanelHeight) <= 1,
      `reopened panel height ${reopenedPanelHeight}, default ${defaultPanelHeight}`
    )
    assert.equal(
      (await api(`/api/terminals/${projectTerminal.id}`)).body.data.instanceId,
      projectTerminal.instanceId
    )

    const beforeDoubleClickDimensions = (
      await api(`/api/terminals/${projectTerminal.id}`)
    ).body.data.dimensions
    const resetDragHandle = await evaluate(
      `(()=>{const r=document.querySelector('[aria-label="Resize bottom workspace"]').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`
    )
    await command("Input.dispatchMouseEvent", {
      type: "mousePressed",
      button: "left",
      clickCount: 1,
      ...resetDragHandle,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      button: "left",
      x: resetDragHandle.x,
      y: resetDragHandle.y - 100,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button: "left",
      clickCount: 1,
      x: resetDragHandle.x,
      y: resetDragHandle.y - 100,
    })
    await waitFor(
      async () =>
        (await api(`/api/terminals/${projectTerminal.id}`)).body.data.dimensions
          .rows !== beforeDoubleClickDimensions.rows,
      "pre-reset native panel resize"
    )
    const doubleClickHandle = await evaluate(
      `(()=>{const r=document.querySelector('[aria-label="Resize bottom workspace"]').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`
    )
    await command("Input.dispatchMouseEvent", {
      type: "mousePressed",
      button: "left",
      clickCount: 1,
      ...doubleClickHandle,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button: "left",
      clickCount: 1,
      ...doubleClickHandle,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mousePressed",
      button: "left",
      clickCount: 2,
      ...doubleClickHandle,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button: "left",
      clickCount: 2,
      ...doubleClickHandle,
    })
    await waitFor(
      () =>
        evaluate(
          `Math.abs(document.querySelector('[data-terminal-panel]').getBoundingClientRect().height-${defaultPanelHeight})<=1`
        ),
      "double-click default height reset"
    )
    await waitFor(
      async () =>
        (await api(`/api/terminals/${projectTerminal.id}`)).body.data.dimensions
          .rows === beforeDoubleClickDimensions.rows,
      "native dimensions after default reset"
    )

    const maximizeDragHandle = await evaluate(
      `(()=>{const r=document.querySelector('[aria-label="Resize bottom workspace"]').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`
    )
    await command("Input.dispatchMouseEvent", {
      type: "mousePressed",
      button: "left",
      clickCount: 1,
      ...maximizeDragHandle,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      button: "left",
      x: maximizeDragHandle.x,
      y: maximizeDragHandle.y - 90,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button: "left",
      clickCount: 1,
      x: maximizeDragHandle.x,
      y: maximizeDragHandle.y - 90,
    })
    const preMaximizeHeight = await evaluate(
      "document.querySelector('[data-terminal-panel]').getBoundingClientRect().height"
    )
    await press("Maximize workspace", "[data-terminal-panel]")
    const terminalMaximizedBounds = await evaluate(`(() => {
      const panel = document.querySelector('[data-bottom-workspace]').getBoundingClientRect()
      const nav = document.querySelector('[data-main-workspace] header').getBoundingClientRect()
      const status = document.querySelector('footer').getBoundingClientRect()
      const main = document.querySelector('main')
      return { top: panel.top, bottom: panel.bottom, navBottom: nav.bottom, statusTop: status.top,
        mainHeight: main.getBoundingClientRect().height, mainDisplay: getComputedStyle(main).display }
    })()`)
    assert.ok(
      Math.abs(
        terminalMaximizedBounds.top - terminalMaximizedBounds.navBottom
      ) <= 1,
      JSON.stringify(terminalMaximizedBounds)
    )
    assert.ok(
      Math.abs(
        terminalMaximizedBounds.bottom - terminalMaximizedBounds.statusTop
      ) <= 1,
      JSON.stringify(terminalMaximizedBounds)
    )
    assert.equal(terminalMaximizedBounds.mainHeight, 0)
    assert.equal(terminalMaximizedBounds.mainDisplay, "none")
    await press("Restore workspace", "[data-terminal-panel]")
    await waitFor(
      () =>
        evaluate(
          `Math.abs(document.querySelector('[data-terminal-panel]').getBoundingClientRect().height-${preMaximizeHeight})<=1`
        ),
      "custom height after maximize restore"
    )

    const beforeListResize = (await api(`/api/terminals/${projectTerminal.id}`))
      .body.data.dimensions
    const listHandle = await evaluate(
      `(()=>{const r=document.querySelector('[aria-label="Resize terminal session list"]').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`
    )
    await command("Input.dispatchMouseEvent", {
      type: "mousePressed",
      button: "left",
      clickCount: 1,
      ...listHandle,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      button: "left",
      x: listHandle.x - 60,
      y: listHandle.y,
    })
    await command("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button: "left",
      clickCount: 1,
      x: listHandle.x - 60,
      y: listHandle.y,
    })
    await waitFor(
      async () =>
        (await api(`/api/terminals/${projectTerminal.id}`)).body.data.dimensions
          .columns !== beforeListResize.columns,
      "native pointer session list resize"
    )
    const afterListDrag = (await api(`/api/terminals/${projectTerminal.id}`))
      .body.data.dimensions
    await evaluate(
      "document.querySelector('[aria-label=\"Resize terminal session list\"]').focus()"
    )
    await command("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Home",
      code: "Home",
      windowsVirtualKeyCode: 36,
    })
    await command("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Home",
      code: "Home",
      windowsVirtualKeyCode: 36,
    })
    await waitFor(
      async () =>
        (await api(`/api/terminals/${projectTerminal.id}`)).body.data.dimensions
          .columns !== afterListDrag.columns,
      "native keyboard session list resize"
    )
    const resizedListWidth = await evaluate(
      "document.querySelector('[data-terminal-session-list]').getBoundingClientRect().width"
    )
    const heightBeforeSelection = await evaluate(
      "document.querySelector('[data-terminal-panel]').getBoundingClientRect().height"
    )
    await press("Global fixture", "[data-terminal-panel]")
    await press(projectTerminal.name, "[data-terminal-panel]")
    await waitFor(
      () =>
        evaluate(
          `Math.abs(document.querySelector('[data-terminal-panel]').getBoundingClientRect().height-${heightBeforeSelection})<=1`
        ),
      "height after session switching"
    )
    await see("PS ", ".xterm-rows")

    await press("Maximize workspace", "[data-terminal-panel]")
    await press("Collapse panel", "[data-terminal-panel]")
    await waitFor(
      () => evaluate("!document.querySelector('[data-terminal-panel]')"),
      "maximized panel hiding"
    )
    await press("Open terminal workspace")
    await see("PS ", ".xterm-rows")
    await waitFor(
      async () =>
        (await api(`/api/terminals/${projectTerminal.id}`)).body.data.attached,
      "post-collapse terminal reattachment"
    )
    await waitFor(
      () =>
        evaluate(
          "document.querySelector('.xterm-helper-textarea')?.isConnected"
        ),
      "post-collapse terminal input"
    )
    await delay(500)
    await waitFor(
      () =>
        evaluate(
          `Math.abs(document.querySelector('[data-terminal-panel]').getBoundingClientRect().height-${defaultPanelHeight})<=1`
        ),
      "normal default height after maximized hide"
    )
    assert.ok(
      Math.abs(
        (await evaluate(
          "document.querySelector('[data-terminal-session-list]').getBoundingClientRect().width"
        )) - resizedListWidth
      ) <= 1
    )
    await typeCommand("Write-Output ('HEIGHT_'+'RESET_OK')")
    await see("HEIGHT_RESET_OK", ".xterm-rows")
    assert.equal(
      (await api("/api/terminals")).body.data.terminals.filter(
        (item) => item.id === projectTerminal.id
      ).length,
      1
    )
    console.log(
      `terminal_panel_height_reset=${JSON.stringify({ defaultPanelHeight, customPanelHeight, reopenedPanelHeight, preMaximizeHeight, resizedListWidth, serviceListWidth, logMaximizedBounds, terminalMaximizedBounds })}`
    )
    await command("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await press("Collapse projects sidebar")
    await waitFor(
      () =>
        evaluate("!document.querySelector('[data-inline-projects-sidebar]')"),
      "desktop projects sidebar collapse"
    )
    await press("Open projects navigation")
    await waitFor(
      () =>
        evaluate("!!document.querySelector('[data-inline-projects-sidebar]')"),
      "desktop projects sidebar expansion"
    )
    assert.equal(
      await evaluate(
        "document.querySelector('[data-inline-projects-sidebar]').getBoundingClientRect().width"
      ),
      256
    )
    assert.equal(
      await evaluate(
        "!!document.querySelector('[aria-label=\"Resize projects sidebar\"]')"
      ),
      false
    )
    for (const [width, height] of [
      [320, 500],
      [375, 667],
      [768, 600],
      [1023, 768],
      [1024, 768],
      [1440, 900],
      [1920, 1080],
    ]) {
      await command("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      })
      await delay(200)
      const layout = await evaluate(`(() => {
        const panel = document.querySelector('[data-terminal-panel]').getBoundingClientRect()
        const main = document.querySelector('main').getBoundingClientRect()
        const nav = document.querySelector('[data-main-workspace] header').getBoundingClientRect()
        const status = document.querySelector('footer').getBoundingClientRect()
        const rail = document.querySelector('[data-primary-navigation-rail]').getBoundingClientRect()
        const inlineSidebar = document.querySelector('[data-inline-projects-sidebar]')
        return { viewport: [innerWidth, innerHeight], document: [document.documentElement.scrollWidth, document.documentElement.scrollHeight, scrollX, scrollY],
          panel: [panel.left, panel.top, panel.right, panel.bottom], main: [main.top, main.bottom], nav: [nav.left, nav.top, nav.right, nav.bottom], status: [status.top, status.bottom], rail: [rail.left, rail.right], inlineSidebarVisible: !!inlineSidebar?.getClientRects().length, inlineSidebarWidth: inlineSidebar?.getBoundingClientRect().width, inlineSidebarBorder: inlineSidebar ? getComputedStyle(inlineSidebar.firstElementChild).borderRightWidth : null, sessionListVisible: !!document.querySelector('[data-terminal-session-list]')?.getClientRects().length, overflow: [...document.querySelectorAll('body *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 8).map(e => [e.tagName, typeof e.className === 'string' ? e.className : '', Math.round(e.getBoundingClientRect().right)]) }
      })()`)
      console.log(`terminal_panel_layout=${JSON.stringify(layout)}`)
      const statusLayout = await evaluate(`(() => {
        const footer=document.querySelector('footer').getBoundingClientRect()
        const terminal=document.querySelector('footer [data-terminal-panel-toggle]').getBoundingClientRect()
        const daemon=document.querySelector('footer [data-daemon-state]').getBoundingClientRect()
        return { footer:[footer.left,footer.right], terminal:[terminal.left,terminal.right], daemon:[daemon.left,daemon.right], text:document.querySelector('footer').innerText, logs:document.querySelectorAll('footer [data-service-logs-toggle]').length }
      })()`)
      assert.ok(
        layout.document[0] <= width + 1 &&
          layout.document[1] <= height + 1 &&
          layout.document[2] === 0 &&
          layout.document[3] === 0 &&
          layout.panel[0] >= -1 &&
          layout.panel[2] <= width + 1 &&
          layout.main[1] <= layout.panel[1] + 1 &&
          layout.nav[0] >= layout.rail[1] - 1 &&
          layout.status[1] <= height + 1 &&
          Math.abs(layout.rail[1] - layout.rail[0] - 56) <= 1 &&
          layout.inlineSidebarVisible === width >= 1024 &&
          (width < 1024 || Math.abs(layout.inlineSidebarWidth - 256) <= 1) &&
          (width < 1024 ||
            (parseFloat(layout.inlineSidebarBorder) > 0 &&
              parseFloat(layout.inlineSidebarBorder) <= 1.5)) &&
          (width < 1024 ||
            Math.abs(
              layout.nav[0] - layout.rail[1] - layout.inlineSidebarWidth
            ) <= 1) &&
          layout.sessionListVisible === width >= 640,
        `terminal panel at ${width}x${height}: ${JSON.stringify(layout)}`
      )
      assert.ok(
        statusLayout.daemon[0] < statusLayout.terminal[0] &&
          statusLayout.footer[1] - statusLayout.terminal[1] <= 20,
        `status alignment at ${width}x${height}: ${JSON.stringify(statusLayout)}`
      )
      assert.equal(statusLayout.text.includes("Local control plane"), false)
      assert.equal(statusLayout.logs, 0)
      if (width === 768) {
        await press("Open projects navigation")
        assert.equal(
          await evaluate(
            "!!document.querySelector('[data-projects-navigation-drawer]')"
          ),
          true
        )
        await command("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
        })
        await command("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
        })
        await waitFor(
          () =>
            evaluate(
              "!document.querySelector('[data-projects-navigation-drawer]')"
            ),
          "responsive projects drawer dismissal"
        )
      }
      await press("Maximize workspace", "[data-terminal-panel]")
      const responsiveMaximized = await evaluate(`(() => {
        const panel=document.querySelector('[data-bottom-workspace]').getBoundingClientRect()
        const nav=document.querySelector('header').getBoundingClientRect()
        const status=document.querySelector('footer').getBoundingClientRect()
        const main=document.querySelector('main')
        return { panel:[panel.top,panel.bottom], available:[nav.bottom,status.top], main:[main.getBoundingClientRect().height,getComputedStyle(main).display], document:[document.documentElement.scrollWidth,document.documentElement.scrollHeight,scrollX,scrollY] }
      })()`)
      console.log(
        `terminal_panel_maximized=${JSON.stringify({ width, height, ...responsiveMaximized })}`
      )
      assert.ok(
        Math.abs(
          responsiveMaximized.panel[0] - responsiveMaximized.available[0]
        ) <= 1 &&
          Math.abs(
            responsiveMaximized.panel[1] - responsiveMaximized.available[1]
          ) <= 1 &&
          responsiveMaximized.main[0] === 0 &&
          responsiveMaximized.main[1] === "none" &&
          responsiveMaximized.document[0] <= width + 1 &&
          responsiveMaximized.document[1] <= height + 1 &&
          responsiveMaximized.document[2] === 0 &&
          responsiveMaximized.document[3] === 0,
        `maximized terminal panel at ${width}x${height}: ${JSON.stringify(responsiveMaximized)}`
      )
      await press("Restore workspace", "[data-terminal-panel]")
    }
    await press("Collapse panel", "[data-terminal-panel]")
    await waitFor(
      () => evaluate("!document.querySelector('[data-terminal-panel]')"),
      "panel hiding"
    )
    await waitFor(
      async () =>
        (await api(`/api/terminals/${projectTerminal.id}`)).body.data.status ===
        "DETACHED",
      "panel detach"
    )
    await press("Open terminal workspace")
    await see("PS ", ".xterm-rows")
    assert.equal(
      (await api(`/api/terminals/${projectTerminal.id}`)).body.data.instanceId,
      projectTerminal.instanceId
    )
    assert.equal(
      (await api(`/api/projects/${projectId}`, { method: "DELETE" })).body.error
        .code,
      "PROJECT_HAS_TERMINALS"
    )
    const attachPath = `/api/terminals/${projectTerminal.id}/attach`
    const ticket = (await api(attachPath, { method: "POST", body: "{}" })).body
      .data.ticket
    const endpoint = `ws://${app.host}/api/terminals/connect`
    const protocols = ["devstation-terminal-v1", ticket]
    for (const options of [
      {},
      { origin: "http://invalid.test" },
      { origin: app.origin, headers: { Host: "localhost:12345" } },
    ]) {
      const denied = new NodeWebSocket(endpoint, protocols, {
        ...options,
        handshakeTimeout: 2_000,
      })
      denied.on("error", () => undefined)
      assert.equal(
        await new Promise((resolve) => denied.once("close", resolve)),
        1006
      )
    }
    const paused = new NodeWebSocket(endpoint, protocols, {
      origin: app.origin,
      handshakeTimeout: 2_000,
    })
    paused.on("error", () => undefined)
    try {
      await new Promise((resolve, reject) => {
        paused.once("open", resolve)
        paused.once("error", reject)
      })
      paused.pause()
      await press("Collapse panel", "[data-terminal-panel]")
      await press("Open terminal workspace")
      await see(projectTerminal.name, "[role=tablist]")
      await press("Terminal creation options", "[data-terminal-panel]")
      await click(
        `([...document.querySelectorAll('[role=menuitem]')].find((item) => item.textContent.trim() === 'New global PowerShell'))`,
        "New global PowerShell"
      )
      let healthy
      await waitFor(async () => {
        healthy = (await api("/api/terminals")).body.data.terminals.find(
          (item) => item.id !== current.id && !item.projectId
        )
        return healthy
      }, "independent terminal creation")
      assert.ok(healthy)
      await waitFor(
        async () =>
          (await api(`/api/terminals/${healthy.id}`)).body.data.attached,
        "independent terminal attachment"
      )
      await waitFor(
        () =>
          evaluate(
            `document.querySelector('[role=tab][aria-selected=true]')?.textContent.includes(${literal(healthy.name)})`
          ),
        "independent terminal selection"
      )
      await see("PS ", ".xterm-rows")
      await typeCommand("Write-Output ('INDEPENDENT_'+'VIEWER_OK')")
      await see("INDEPENDENT_VIEWER_OK", ".xterm-rows")
      await waitFor(
        async () =>
          (await api(`/api/terminals/${projectTerminal.id}`)).body.data
            .status === "DETACHED",
        "paused terminal socket reclamation",
        37_000,
        500
      )
      const closed = new Promise((resolve) => paused.once("close", resolve))
      paused.resume()
      assert.ok(
        [1006, 1008].includes(
          await Promise.race([closed, delay(2_000, "still open")])
        )
      )
      const replay = new NodeWebSocket(endpoint, protocols, {
        origin: app.origin,
        handshakeTimeout: 2_000,
      })
      replay.on("error", () => undefined)
      assert.ok(
        [1006, 1008].includes(
          await new Promise((resolve) => replay.once("close", resolve))
        )
      )
      assert.equal(
        (await api(`/api/terminals/${healthy.id}`, { method: "DELETE" }))
          .response.status,
        200
      )
    } finally {
      paused.terminate()
      paused.resume()
    }
    await stop(next)
    next = startNext(environment)
    await waitFor(
      async () =>
        (await api("/api/daemon/status")).body.data?.state === "connected",
      "restarted terminal gateway",
      20_000
    )
    await navigate(`/projects/${projectId}`)
    await waitFor(
      () => evaluate("!!document.querySelector('[data-terminal-panel]')"),
      "restored integrated terminal workspace"
    )
    await press("Project PowerShell", "[data-terminal-panel]")
    await see("PS ", ".xterm-rows")
    assert.equal(
      (await api(`/api/terminals/${projectTerminal.id}`)).body.data.instanceId,
      projectTerminal.instanceId
    )
    assert.equal(
      (await api(`/api/terminals/${projectTerminal.id}`, { method: "DELETE" }))
        .response.status,
      200
    )
    await waitFor(
      async () =>
        (await api(`/api/terminals/${projectTerminal.id}`)).body.data.exit
          ?.cleanupVerified,
      "project terminal cleanup"
    )
    await stop(daemon)
    daemon = undefined
    await waitFor(
      () =>
        evaluate(
          "document.querySelector('[data-daemon-state=\"disconnected\"]')?.classList.contains('text-destructive')"
        ),
      "rendered disconnected daemon status",
      20_000,
      500
    )
    const disconnectedColor = await evaluate(
      "getComputedStyle(document.querySelector('[data-daemon-state=\"disconnected\"]')).color"
    )
    assert.match(disconnectedColor, /^(lab|oklch|rgb)/)
    daemon = startFixtureDaemon()
    await waitFor(
      async () =>
        (await api("/api/daemon/status")).body.data?.state === "connected",
      "reconnected daemon fixture",
      20_000
    )
    assert.equal(tokenSeen, false)
    assert.deepEqual(browserErrors, [])
    console.log(
      `terminal browser mode=${nextMode}, executed command, refreshed, terminated, and detached the project viewer`
    )
  } else if (nativePickerOnly) {
    await openBrowser(join(fixture, "edge-profile"))
    await navigate("/settings")
    await choose("document.querySelector('#file-picker')", "System Default")
    const dialog = '[role="dialog"]'
    const registration = "[data-project-management-dialog]"
    const invalidHint = () =>
      api("/api/filesystem/select-folder", {
        method: "POST",
        body: JSON.stringify({
          initialDirectory: join(fixture, "missing-folder"),
        }),
      })
    const admission = (status) =>
      waitFor(
        async () => (await invalidHint()).body.data?.status === status,
        "native picker admission " + status
      )
    const beginPick = async (scope) => {
      await press("Browse", scope)
      await see("Waiting for Windows", scope)
      await admission("busy")
    }
    const inside = join(projectRoot, "Service picker fixture")
    await mkdir(inside)
    await mkdir(join(fixture, "Outside picker fixture"))
    await writeFile(
      join(inside, "package.json"),
      '{"name":"picker-fixture","scripts":{"dev":"fixture"}}'
    )
    await navigate(`/projects/${projectId}`)
    await press("Add Service", "main")
    await see("Add service", dialog)
    const draftPath = inside.replaceAll("\\", "/")
    await evaluate("document.querySelector('#service-directory').select()")
    await command("Input.insertText", { text: draftPath })
    await beginPick(dialog)
    await invokeNativeFolderButton("1")
    await waitFor(
      () =>
        evaluate(
          `document.querySelector('#service-directory').value === ${literal(inside)}`
        ),
      "native service selection"
    )
    await see("Technology detected.", dialog)
    await admission("invalid_hint")
    await beginPick(dialog)
    await invokeNativeFolderButton("1", true)
    await see(
      "The selected folder is inaccessible or outside the allowed project directory.",
      dialog
    )
    assert.equal(
      await evaluate("document.querySelector('#service-directory').value"),
      inside
    )
    await admission("invalid_hint")
    await beginPick(dialog)
    await invokeNativeFolderButton("2")
    await admission("invalid_hint")
    await waitFor(
      () =>
        evaluate(
          "!document.querySelector('[role=dialog]').innerText.includes('Waiting for Windows')"
        ),
      "native cancellation"
    )
    await beginPick(dialog)
    await press("Cancel", dialog)
    await waitFor(
      () => evaluate("!document.querySelector('[role=dialog]')"),
      "service dialog dismissed during picking"
    )
    await admission("invalid_hint")
    console.log(
      "Native service picker reopened after selection, containment rejection, cancellation and dialog dismissal."
    )
    await navigate("/projects/new")
    await command("Page.bringToFront")
    const createProject = control("Create Project...", "main")
    await waitFor(
      () => evaluate(`Boolean(${createProject})`),
      "registration action"
    )
    await evaluate(`${createProject}.focus()`)
    await command("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
    })
    await command("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
    })
    await see("Create project", registration)
    assert.equal(
      await evaluate("document.querySelector('#project-path').value"),
      ""
    )
    await beginPick(registration)
    await invokeNativeFolderButton("2")
    await admission("invalid_hint")
    assert.equal(
      await evaluate("document.querySelector('#project-path').value"),
      ""
    )
    assert.equal(tokenSeen, false)
    assert.deepEqual(browserErrors, [])
    console.log(
      "Blank registration reopened the native picker and cancellation released admission."
    )
  } else if (tcpOnly) {
    const liveness = await fetch(new URL("/health/live", upstream), {
      signal: AbortSignal.timeout(5_000),
    })
    assert.equal(liveness.status, 401, "Unauthenticated daemon liveness")
    const readiness = await fetch(new URL("/health/ready", upstream), {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    })
    assert.equal(readiness.status, 200, "Authenticated daemon readiness")
    assert.equal((await readiness.json()).data.database.status, "available")
    console.log(
      "Daemon requires authentication and reports database readiness."
    )

    await verifyTcp({
      app,
      upstream,
      token,
      base: `/api/projects/${projectId}/services/${serviceId}`,
      trigger,
      api,
      waitFor,
    })
  } else {
    const statusPath = "/api/daemon/status"
    const validationPath = "/api/filesystem/validate"
    const validBody = JSON.stringify({ path: projectRoot })
    assert.equal(
      (await api(validationPath, { method: "POST", body: validBody })).response
        .status,
      200
    )
    const [headers, bodyMs] = await Promise.all([
      measureHeaderDeadlines(app, statusPath),
      measureBodyDeadline(app, validationPath, validBody),
    ])
    await verifyKeepAlive(app, statusPath)
    assert.equal(
      (await api(validationPath, { method: "POST", body: validBody })).response
        .status,
      200
    )
    assert.equal(
      (
        await api(validationPath, {
          method: "POST",
          body: JSON.stringify({ path: "x".repeat(16 * 1024) }),
        })
      ).response.status,
      400
    )
    console.log(
      `http_reception_mode=${nextMode}; headers_ms=${JSON.stringify(headers)}; body_ms=${bodyMs}; keep_alive=true; body_limit_preserved=true`
    )

    await openBrowser(join(fixture, "edge-profile"))
    await navigate("/settings")
    await see("Runtime diagnostics", "main")
    await see("Daemon and database are ready.", "main")
    await see("Environment managed; credentials are never shown", "main")
    if (nextMode === "dev")
      await waitFor(() => hmrConnected, "development HMR upgrade")
    await choose("document.querySelector('#terminal-font-size')", "16px")
    await evaluate(
      `[...document.querySelectorAll('label')].find(node=>node.textContent.includes('Wrap log output')).querySelector('[role=switch]').click()`
    )
    await waitFor(
      () =>
        evaluate(
          "document.querySelector('#file-picker')?.textContent.includes('Local Station Explorer')"
        ),
      "default picker"
    )
    await choose("document.querySelector('#file-picker')", "System Default")
    await waitFor(
      () =>
        evaluate(
          `(()=>{const value=JSON.parse(localStorage.getItem('devstation.preferences.v1'));return value.terminalFontSize===16&&value.logWordWrap===true})()`
        ),
      "persisted settings"
    )
    await command("Page.reload")
    await see("Runtime diagnostics", "main")
    await waitFor(
      () =>
        evaluate(
          "document.querySelector('#terminal-font-size')?.textContent.includes('16px') && document.querySelector('#file-picker')?.textContent.includes('System Default')"
        ),
      "restored settings"
    )
    for (const width of [320, 768, 1440]) {
      await command("Emulation.setDeviceMetricsOverride", {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      })
      assert.equal(
        await evaluate("document.documentElement.scrollWidth <= innerWidth"),
        true,
        `settings overflow at ${width}px`
      )
    }
    const registrationDialog = "[data-project-management-dialog]"
    const openRegistration = async () => {
      await navigate("/projects/new")
      await press("Create Project...", "main")
      await see("Create project", registrationDialog)
    }
    const registrationText = `document.querySelector(${literal(registrationDialog)})?.innerText`
    await openRegistration()
    if (nativeDesktop) {
      await waitFor(
        () =>
          evaluate(
            `Boolean(${control("Browse", registrationDialog)} && !${control("Browse", registrationDialog)}.disabled)`
          ),
        "hydrated registration form"
      )
      await evaluate("document.querySelector('#project-path').focus()")
      await command("Input.insertText", {
        text: projectRoot.replaceAll("\\", "/"),
      })
      await waitFor(
        () =>
          evaluate(
            `document.querySelector('#project-path').value === ${literal(projectRoot.replaceAll("\\", "/"))}`
          ),
        "native initial directory"
      )
      await press("Browse", registrationDialog)
      await waitFor(
        async () =>
          (
            await api("/api/filesystem/select-folder", {
              method: "POST",
              body: JSON.stringify({
                initialDirectory: join(fixture, "missing-folder"),
              }),
            })
          ).body.data?.status === "busy",
        "Windows folder picker admission"
      )
      const pickerOpened = performance.now()
      await delay(11_000)
      await invokeNativeFolderButton("1")
      await waitFor(
        () =>
          evaluate(
            `document.querySelector('#project-path').value === ${literal(projectRoot)}`
          ),
        "native canonical folder selection"
      )
      console.log(
        `native_picker_canonical_selection_ms=${Math.round(performance.now() - pickerOpened)}`
      )
      await press("Browse", registrationDialog)
      await invokeNativeFolderButton("2")
      await waitFor(
        () => evaluate(`!${registrationText}.includes('Waiting for Windows')`),
        "native dialog cancellation"
      )
      assert.equal(
        await evaluate("document.querySelector('#project-path').value"),
        projectRoot
      )
      console.log("visible_windows_folder_selection_and_cancellation=true")
      const inside = join(projectRoot, "Service picker fixture")
      await mkdir(inside)
      await mkdir(join(fixture, "Outside picker fixture"))
      await navigate(`/projects/${projectId}`)
      await waitFor(
        () => evaluate(`Boolean(${control("View Logs", "main")})`),
        "service row log action"
      )
      await press("Add Service", "main")
      await see("Add service", "[role=dialog]")
      await evaluate("document.querySelector('#service-directory').select()")
      const draftPath = inside.replaceAll("\\", "/")
      await command("Input.insertText", { text: draftPath })
      await waitFor(
        () =>
          evaluate(
            `document.querySelector('#service-directory').value === ${literal(draftPath)}`
          ),
        "native service hint"
      )
      await press("Browse", "[role=dialog]")
      await invokeNativeFolderButton("1")
      await waitFor(
        () =>
          evaluate(
            `document.querySelector('#service-directory').value === ${literal(inside)}`
          ),
        "native contained service directory"
      )
      console.log("visible_windows_service_folder_selected=true")
      await press("Browse", "[role=dialog]")
      await invokeNativeFolderButton("1", true)
      await see(
        "The selected folder is inaccessible or outside the allowed project directory.",
        "[role=dialog]"
      )
      assert.equal(
        await evaluate("document.querySelector('#service-directory').value"),
        inside
      )
      console.log("visible_windows_outside_service_folder_rejected=true")
      await openRegistration()
    }
    await press("Browse", registrationDialog)
    await waitFor(
      () =>
        evaluate(
          `${registrationText}.includes('Waiting for Windows') || ${registrationText}.includes('Use Local Station Explorer')`
        ),
      "native picker request"
    )
    if (await evaluate(`${registrationText}.includes('Waiting for Windows')`)) {
      const pending = await api("/api/filesystem/select-folder", {
        method: "POST",
        body: JSON.stringify({
          initialDirectory: join(fixture, "missing-folder"),
        }),
      })
      if (pending.body.data?.status === "busy") {
        await press("Cancel selection", registrationDialog)
        await waitFor(
          async () =>
            (
              await api("/api/filesystem/select-folder", {
                method: "POST",
                body: JSON.stringify({
                  initialDirectory: join(fixture, "missing-folder"),
                }),
              })
            ).body.data?.status === "invalid_hint",
          "native picker admission recovery"
        )
        console.log("native_picker_busy_and_browser_cancellation=true")
      } else {
        await waitFor(
          () =>
            evaluate(`${registrationText}.includes('Use Local Station Explorer')`),
          "native picker fallback"
        )
      }
    }
    assert.equal(
      await evaluate("document.querySelector('#project-path').value"),
      ""
    )
    await navigate("/settings")
    await choose(
      "document.querySelector('#file-picker')",
      "Local Station Explorer"
    )
    await openRegistration()
    await press("Browse", registrationDialog)
    await see("Select project folder", "[role=dialog]")
    const fixturePath = JSON.stringify(projectRoot)
    await evaluate(
      `(() => { const input=document.querySelector('[aria-label="Absolute directory path"]'); input.focus(); input.select() })()`
    )
    await command("Input.insertText", { text: projectRoot })
    await command("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
    })
    await command("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
    })
    await press("Select Folder", "[role=dialog]")
    await waitFor(
      () =>
        evaluate(
          `document.querySelector('#project-path')?.value === ${fixturePath}`
        ),
      "Explorer selected path"
    )
    await waitFor(
      () => evaluate("document.activeElement?.textContent.trim() === 'Browse'"),
      "Browse focus restoration"
    )
    assert.match(await evaluate("location.pathname"), /projects\/new$/)
    await navigate(`/projects/${projectId}`)
    await waitFor(
      () => evaluate(`Boolean(${control("View Logs", "main")})`),
      "service row log action"
    )
    await press("Edit Project", "main")
    await see("Edit project", "[role=dialog]")
    await press("Browse", "[role=dialog]")
    await see("Select project folder")
    await press("Select Folder", "[role=dialog]")
    await waitFor(
      () => evaluate("document.querySelectorAll('[role=dialog]').length === 1"),
      "return to project edit"
    )
    await press("Cancel", "[role=dialog]")
    await waitFor(
      () =>
        evaluate(
          "!document.querySelector('[role=dialog]') && getComputedStyle(document.body).pointerEvents !== 'none'"
        ),
      "project edit closed"
    )
    await press("Add Service", "main")
    await see("Add service", "[role=dialog]")
    await choose("document.querySelector('#service-category')", "Frontend")
    await waitFor(
      () =>
        evaluate(
          "document.querySelector('#service-category').textContent.trim() === 'Frontend' && !document.querySelector('[data-slot=select-content]')"
        ),
      "Service category applied"
    )
    await press("Browse", "[role=dialog]")
    await see("Select project folder")
    await press("Select Folder", "[role=dialog]")
    await waitFor(
      () =>
        evaluate(
          "document.querySelectorAll('[role=dialog]').length === 1 && Boolean(document.querySelector('#service-category'))"
        ),
      "return to service configuration"
    ).catch(async (error) => {
      console.error(
        "Service dialog state:",
        await evaluate(
          "[...document.querySelectorAll('[role=dialog]')].map(dialog => dialog.querySelector('[data-slot=dialog-title]')?.textContent)"
        )
      )
      throw error
    })
    assert.equal(
      await evaluate(
        "document.querySelector('#service-category').textContent.trim()"
      ),
      "Frontend"
    )
    await press("Cancel", "[role=dialog]")
    await waitFor(
      () =>
        evaluate(
          "!document.querySelector('[role=dialog]') && getComputedStyle(document.body).pointerEvents !== 'none'"
        ),
      "service form closed"
    )
    console.log(
      `picker_rendering_mode=${nextMode}; settings_persistence=true; explorer_registration_edit_service=true`
    )
    await evaluate(`(() => {
    const original = window.fetch.bind(window)
    window.restoreFixtureFetch = () => { window.fetch = original }
    window.fixtureEstablishment = { attempts: 0, cancelled: 0 }
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (!url.pathname.endsWith('/logs/stream')) return original(input, init)
      window.fixtureEstablishment.attempts++
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          window.fixtureEstablishment.cancelled++
          reject(init.signal.reason)
        }, {once: true})
      })
    }
  })()`)
    await press("View Logs", "main")
    await waitFor(
      () => evaluate("window.fixtureEstablishment.attempts === 1"),
      "pending viewer establishment"
    )
    await press("Collapse panel", "[data-bottom-workspace]")
    await waitFor(
      () => evaluate("window.fixtureEstablishment.cancelled === 1"),
      "aborted viewer establishment"
    )
    assert.equal(await evaluate("window.fixtureEstablishment.attempts"), 1)
    await evaluate("window.restoreFixtureFetch()")
    // Control only this test page's stream reads. Requests still use the real gateway.
    await evaluate(`(() => {
    const fetchOriginal = window.fetch.bind(window)
    const requests = window.logReplayRequests = []
    const firstConnection = new Promise(resolve => { window.releaseLogStream = resolve })
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (!url.pathname.endsWith('/logs/stream')) return fetchOriginal(input, init)
      const attempt = requests.push(url.searchParams.get('cursor'))
      if (attempt === 1) await firstConnection
      if (attempt === 3) return new Response(JSON.stringify({
        ok: false, error: {code: 'LOG_ESTABLISHMENT_TIMEOUT', message: 'Fixture establishment timed out.'}
      }), {status: 504, headers: {'Content-Type': 'application/json'}})
      const response = await fetchOriginal(input, init)
      if (!response.ok || attempt > 2) return response
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      const encoder = new TextEncoder()
      let pending = ''
      let records = 0
      return new Response(new ReadableStream({
        async pull(controller) {
          while (!pending.includes('\\n\\n')) {
            const next = await reader.read()
            if (next.done) { controller.close(); return }
            pending += decoder.decode(next.value, {stream: true})
          }
          const end = pending.indexOf('\\n\\n') + 2
          const frame = pending.slice(0, end)
          pending = pending.slice(end)
          controller.enqueue(encoder.encode(frame))
          if (frame.includes('event: record')) records++
          if (attempt === 1 ? frame.includes('event: metadata') : records === 2) {
            controller.close()
            await reader.cancel()
          }
        },
        cancel() { return reader.cancel() }
      }), { status: response.status, headers: response.headers })
    }
  })()`)
    await press("View Logs", "main")
    await see(
      "Start the service to capture its first execution output.",
      "[data-service-logs-workspace]"
    )
    await waitFor(
      () => evaluate("window.logReplayRequests.length === 1"),
      "held stream after empty snapshot"
    )
    const started = await api(
      `/api/projects/${projectId}/services/${serviceId}/start`,
      { method: "POST" }
    )
    assert.equal(started.response.status, 200)
    const firstPid = started.body.data.pid
    const logsPath = `/api/projects/${projectId}/services/${serviceId}/logs`
    await waitFor(async () => {
      const { body } = await api(logsPath)
      return body.data.execution?.records.some((record) =>
        record.text.startsWith("tick 5")
      )
    }, "numbered startup output retained before subscribing")
    await evaluate("window.releaseLogStream()")
    await see(
      `PID=${firstPid} stdout Unicode 🧪`,
      "[data-service-logs-workspace]"
    )
    await see(
      "stderr <script>alert(1)</script>",
      "[data-service-logs-workspace]"
    )
    await see("red", "[data-service-logs-workspace]")
    await see("tick 5", "[data-service-logs-workspace]")
    await verifyCombinedTerminalAndLogs(logsPath)
    runtimeMemory("warm_combined")
    const reconnectCursors = await evaluate(
      "window.logReplayRequests.slice(0, 4)"
    )
    assert.equal(
      reconnectCursors[1].split(".").at(-1),
      "0",
      "metadata must not acknowledge replay"
    )
    assert.equal(
      reconnectCursors[2].split(".").at(-1),
      "2",
      "partial replay must acknowledge exactly two records"
    )
    assert.equal(
      reconnectCursors[3],
      reconnectCursors[2],
      "a failed establishment must preserve the accepted cursor"
    )
    const startupTicks = await evaluate(
      `Array.from(document.querySelector('[aria-label="Service log output"]').innerText.matchAll(/\\btick ([1-5])\\b/g), match => Number(match[1]))`
    )
    assert.deepEqual(startupTicks, [1, 2, 3, 4, 5])
    assert.equal(
      await evaluate(
        "document.querySelector('[data-service-logs-workspace]')?.innerHTML.includes('<script>alert(1)</script>')"
      ),
      false
    )
    assert.equal(
      await evaluate(
        "document.querySelector('[data-service-logs-workspace]')?.innerText.includes('\\u001b[31m')"
      ),
      false
    )
    assert.equal(
      await evaluate("!!document.querySelector('[role=dialog]')"),
      false
    )
    await press("Copy Path", "main")

    await choose(
      "document.querySelector('[aria-label=\"Output source\"]')",
      "stderr"
    )
    await see("stderr <script>", "[data-service-logs-workspace]")
    assert.equal(
      await evaluate(
        "document.querySelector('[data-service-logs-workspace]')?.innerText.includes('stdout Unicode')"
      ),
      false
    )
    await choose(
      "document.querySelector('[aria-label=\"Output source\"]')",
      "All output"
    )
    await evaluate(
      `(()=>{const input=document.querySelector('[data-service-logs-workspace] input[aria-label="Search log output"]');input.focus();input.select()})()`
    )
    await command("Input.insertText", { text: "NO MATCH" })
    await see("No visible output matches", "[data-service-logs-workspace]")
    await evaluate(
      `(()=>{const input=document.querySelector('[data-service-logs-workspace] input[aria-label=\"Search log output\"]');input.focus();input.select()})()`
    )
    await command("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
    })
    await command("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
    })

    await press("Pause", "[data-service-logs-workspace]")
    const beforePause = (
      await api(`/api/projects/${projectId}/services/${serviceId}/logs`)
    ).body.data.execution.latestSequence
    await delay(500)
    const afterPause = (
      await api(`/api/projects/${projectId}/services/${serviceId}/logs`)
    ).body.data.execution.latestSequence
    assert.ok(
      afterPause > beforePause,
      "daemon capture must continue while the viewer is paused"
    )
    await press("Resume", "[data-service-logs-workspace]")
    await evaluate(
      `(()=>{const output=document.querySelector('[aria-label="Service log output"]');output.scrollTop=0;output.dispatchEvent(new Event('scroll',{bubbles:true}))})()`
    )
    await see("Jump to Latest", "[data-service-logs-workspace]")
    await press("Jump to Latest", "[data-service-logs-workspace]")
    await press("Copy visible", "[data-service-logs-workspace]")
    await see("Copied", "[data-service-logs-workspace]")
    assert.match(
      await evaluate("navigator.clipboard.readText()"),
      /stdout Unicode|tick/
    )
    assert.equal(
      await evaluate(
        `${control("Wrap", "[data-service-logs-workspace]")}.getAttribute('aria-pressed')`
      ),
      "true"
    )
    await press("Clear View", "[data-service-logs-workspace]")
    await see("No visible output matches", "[data-service-logs-workspace]")
    await see("tick", "[data-service-logs-workspace]")

    await press("Collapse panel", "[data-bottom-workspace]")
    await waitFor(
      () => evaluate("!document.querySelector('[data-bottom-workspace]')"),
      "logs workspace hiding"
    )
    await press("View Logs", "main")
    await see(
      `PID=${firstPid} stdout Unicode 🧪`,
      "[data-service-logs-workspace]"
    )
    await press("Collapse panel", "[data-bottom-workspace]")

    for (const theme of ["Light", "Dark", "System"]) {
      await click(control("Change theme"), "theme selector")
      const item = `([...document.querySelectorAll('[role=menuitemradio]')].find(node=>node.textContent.trim()===${literal(theme)}))`
      await waitFor(() => evaluate(`Boolean(${item})`), `${theme} theme option`)
      await evaluate(`${item}.click()`)
      await waitFor(
        () =>
          evaluate(
            `localStorage.getItem('theme')===${literal(theme.toLowerCase())}`
          ),
        theme
      )
      await waitFor(
        () => evaluate("!document.querySelector('[role=menuitemradio]')"),
        "theme menu closed"
      )
    }

    const restarted = await api(
      `/api/projects/${projectId}/services/${serviceId}/restart`,
      { method: "POST" }
    )
    assert.equal(restarted.response.status, 200)
    assert.notEqual(
      restarted.body.data.executionId,
      started.body.data.executionId
    )
    const secondPid = restarted.body.data.pid
    await press("View Logs", "main")
    await see(
      `PID=${secondPid} stdout Unicode 🧪`,
      "[data-service-logs-workspace]"
    )
    assert.equal(
      await evaluate(
        `document.querySelector('[data-service-logs-workspace]')?.innerText.includes(${literal(`PID=${firstPid} stdout`)})`
      ),
      false
    )

    for (const width of [320, 768, 1440]) {
      await command("Emulation.setDeviceMetricsOverride", {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      })
      assert.equal(
        await evaluate("document.documentElement.scrollWidth<=innerWidth"),
        true,
        `horizontal overflow at ${width}px`
      )
    }

    await stop(next)
    next = undefined
    next = startNext(environment)
    await waitFor(
      async () =>
        (await api("/api/daemon/status")).body.data?.state === "connected",
      "restarted Next",
      20_000
    )
    await navigate(`/projects/${projectId}`)
    await press("View Logs", "main")
    await see(
      `PID=${secondPid} stdout Unicode 🧪`,
      "[data-service-logs-workspace]"
    )

    const stopped = await api(
      `/api/projects/${projectId}/services/${serviceId}/stop`,
      { method: "POST" }
    )
    assert.equal(stopped.response.status, 200)
    await see("Execution stopped by request.", "[data-service-logs-workspace]")
    await command("Page.reload")
    await see("View Logs", "main")
    await press("View Logs", "main")
    await see("Execution stopped by request.", "[data-service-logs-workspace]")
    await press("Collapse panel", "[data-bottom-workspace]")
    const configured = await api(
      `/api/projects/${projectId}/services/${serviceId}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          arguments: [
            "-e",
            "for(let i=1;i<=5100;i++)console.log('pressure '+i);setInterval(()=>{},1000)",
          ],
        }),
      }
    )
    assert.equal(configured.response.status, 200)
    assert.equal(
      (
        await api(`/api/projects/${projectId}/services/${serviceId}/start`, {
          method: "POST",
        })
      ).response.status,
      200
    )
    await waitFor(async () => {
      const { body } = await api(logsPath)
      return (
        body.data.execution?.truncated &&
        body.data.execution.latestSequence >= 5101
      )
    }, "full pressure burst retained within the record limit")
    await press("View Logs", "main")
    await see(
      "Older output was evicted by the daemon retention limit.",
      "[data-service-logs-workspace]"
    )
    await see("pressure 5100", "[data-service-logs-workspace]")
    assert.equal(
      (
        await api(`/api/projects/${projectId}/services/${serviceId}/stop`, {
          method: "POST",
        })
      ).response.status,
      200
    )
    await stop(daemon)
    await see("Reconnecting", "[data-service-logs-workspace]")
    daemon = start(process.execPath, ["dist/daemon/src/index.js"], {
      ...environment,
      NODE_ENV: "test",
    })
    await see(
      "The daemon restarted. Earlier in-memory log history is unavailable.",
      "[data-service-logs-workspace]"
    )
    runtimeMemory("recovered")
    console.log(
      `bounded_runtime_verification_ms=${Date.now() - verificationStartedAt}; combined_sse_websocket=true`
    )
    assert.equal(browserErrors.length, 0)
    assert.equal(tokenSeen, false)
    console.log(
      `next_mode=${nextMode}; streaming=true; actual_stdout_stderr=true; retained_replay=true; execution_isolation=true`
    )
    console.log(
      "search_filter_pause_copy_clear_wrap=true; responsive=true; unsafe_output_text_only=true; daemon_token_exposed=false"
    )
    console.log(
      "empty_snapshot_race=true; metadata_interruption=true; partial_replay=true; startup_ticks_exactly_once=true"
    )
    console.log(
      "refresh=true; retained_gap_visible=true; daemon_replacement_visible=true"
    )
  }
} finally {
  const cleanupErrors = []
  const cleanup = async (action) => {
    try {
      await action()
    } catch (error) {
      cleanupErrors.push(error)
    }
  }
  if (clipboardChanged && socket?.readyState === WebSocket.OPEN) {
    await evaluate(
      `navigator.clipboard.writeText(${literal(originalClipboard ?? "")})`
    ).catch(() => undefined)
  }
  socket?.close()
  await cleanup(() => stop(browser))
  if (serviceId && app)
    await api(`/api/projects/${projectId}/services/${serviceId}/stop`, {
      method: "POST",
    }).catch(() => undefined)
  await Promise.all([cleanup(() => stop(next)), cleanup(() => stop(daemon))])
  if (projectId)
    await cleanup(() =>
      database.prepare('DELETE FROM "Project" WHERE id = ?').run(projectId)
    )
  await cleanup(() => database.close())
  await cleanup(() =>
    rm(fixture, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    })
  )
  if (isolatedNextDir)
    await cleanup(() =>
      rm(join(process.cwd(), isolatedNextDir), {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      })
    )
  if (cleanupErrors.length) {
    console.error(
      "Fixture cleanup errors:",
      cleanupErrors.map((error) => error.code ?? error.name)
    )
    process.exitCode = 1
  }
}
