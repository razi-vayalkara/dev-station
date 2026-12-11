import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { dirname, join, resolve } from "node:path"
import { powershell } from "../daemon/src/terminals/powershell.ts"

export { powershell }

export const windows = process.env.SystemRoot ?? "C:\\Windows"
export const system32 = join(windows, "System32")

export function controlledEnvironment(temp) {
  const allowed =
    /^(SystemRoot|windir|SystemDrive|ComSpec|PATHEXT|ProgramData|ProgramFiles(?:\(x86\))?|ProgramW6432|ALLUSERSPROFILE|NUMBER_OF_PROCESSORS|OS|PROCESSOR_ARCHITECTURE)$/i
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => allowed.test(name))
    ),
    PATH: `${system32};${dirname(powershell)}`,
    TEMP: temp,
    TMP: temp,
    USERPROFILE: temp,
    APPDATA: temp,
    LOCALAPPDATA: temp,
    PSModuleAnalysisCachePath: resolve(temp, "ModuleAnalysisCache"),
    NEXT_TELEMETRY_DISABLED: "1",
    PRISMA_HIDE_UPDATE_MESSAGE: "1",
    CHECKPOINT_DISABLE: "1",
  }
}

export function disposableDatabaseUrl(value, database) {
  const url = URL.parse(value ?? "")
  assert(
    url &&
      ["postgresql:", "postgres:"].includes(url.protocol) &&
      url.hostname === "127.0.0.1" &&
      url.pathname === `/${database}` &&
      url.port &&
      url.username &&
      url.password &&
      !url.hash &&
      (!url.search || url.search === "?schema=public"),
    `Supply a disposable loopback ${database} URL with explicit credentials and the public schema`
  )
  return url.href
}

export function run(
  executable,
  args,
  {
    cwd,
    env,
    timeout = 60_000,
    capture = false,
    captureDiagnostic = false,
    exitCodeOnly = false,
    onExit,
    signal,
    allowedExitCodes = [0],
  } = {}
) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: exitCodeOnly
        ? "ignore"
        : captureDiagnostic
          ? ["ignore", "pipe", "pipe"]
          : capture
            ? ["ignore", "pipe", "inherit"]
            : "inherit",
    })
    let stderrReason
    let output = ""
    let diagnostic = ""
    child.stdout?.setEncoding("utf8").on("data", (chunk) => {
      output = captureDiagnostic
        ? (output + chunk).slice(-16_384)
        : output + chunk
    })
    child.stderr?.setEncoding("utf8").on("data", (chunk) => {
      diagnostic = (diagnostic + chunk).slice(-16_384)
    })
    if (onExit) child.once("exit", onExit)
    const interrupt = (reason) => {
      if (stderrReason || !child.pid) return
      stderrReason = reason
      if (child.exitCode !== null || child.signalCode !== null) {
        child.stdout?.destroy()
        child.stderr?.destroy()
        return
      }
      const killer = spawn(
        join(system32, "taskkill.exe"),
        ["/pid", String(child.pid), "/t", "/f"],
        { stdio: "ignore", windowsHide: true }
      )
      killer.on("error", () => child.kill())
      killer.on("exit", (code) => {
        if (code !== 0) child.kill()
      })
    }
    const onAbort = () => interrupt("interrupted")
    const timer = setTimeout(
      () => interrupt(`timed out after ${timeout}ms`),
      timeout
    )
    signal?.addEventListener("abort", onAbort, { once: true })
    function cleanup() {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
    child.once("error", (error) => {
      cleanup()
      reject(error)
    })
    child.once("close", (code, exitSignal) => {
      cleanup()
      if (allowedExitCodes.includes(code) && !stderrReason)
        resolve(
          captureDiagnostic
            ? { code, stdout: output, stderr: diagnostic }
            : exitCodeOnly
              ? code
              : output.trim()
        )
      else
        reject(
          new Error(
            `${executable} failed (${stderrReason ?? exitSignal ?? code})`
          )
        )
    })
  })
}
