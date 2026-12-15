import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { isIP } from "node:net"
import { fileURLToPath } from "node:url"
import { createChildEnvironment } from "../process/environment.ts"

import type {
  AddressFamily,
  NetworkProtocol,
  ProcessIdentitySummary,
} from "../../../lib/contracts/ports.ts"

export interface NativeListener {
  protocol: NetworkProtocol
  addressFamily: AddressFamily
  localAddress: string
  scopeId: number | null
  localPort: number
  process: ProcessIdentitySummary
  loopbackHttpHost?: "127.0.0.1" | "[::1]"
  metadataStatus: "VERIFIED" | "PARTIAL" | "INACCESSIBLE" | "RESTRICTED"
}

export interface NativeInventory {
  listeners: NativeListener[]
  truncated: boolean
}

export interface PortOperatingSystemAdapter {
  inventory(): Promise<NativeInventory>
  terminate(
    listener: NativeListener,
    protectedPorts?: ReadonlySet<number>
  ): Promise<void>
}

export type PortNativeErrorCode =
  | "PORT_INSPECTION_UNAVAILABLE"
  | "PORT_INSPECTION_FAILED"
  | "PROCESS_UNAVAILABLE"
  | "PROCESS_CHANGED"
  | "LISTENER_CHANGED"
  | "TERMINATION_DENIED"
  | "TERMINATION_TIMEOUT"
  | "TERMINATION_UNVERIFIED"

export class PortNativeError extends Error {
  constructor(
    readonly code: PortNativeErrorCode,
    message: string
  ) {
    super(message)
    this.name = "PortNativeError"
  }
}

function helperPath(): string {
  for (const relative of [
    "../../windows/DevStation.PortManager.exe",
    "../../../dist/daemon/windows/DevStation.PortManager.exe",
  ]) {
    const candidate = fileURLToPath(new URL(relative, import.meta.url))
    if (existsSync(candidate)) return candidate
  }
  throw new PortNativeError(
    "PORT_INSPECTION_UNAVAILABLE",
    "The Windows port helper is not built."
  )
}

function run(
  arguments_: string[],
  timeoutMs: number
): Promise<{ output: string; code: number }> {
  if (process.platform !== "win32")
    return Promise.reject(
      new PortNativeError(
        "PORT_INSPECTION_UNAVAILABLE",
        "Port inspection is supported only on Windows."
      )
    )
  const executable = helperPath()
  return new Promise((resolve, reject) => {
    const child = spawn(executable, arguments_, {
      shell: false,
      windowsHide: true,
      env: createChildEnvironment(process.env),
      stdio: ["ignore", "pipe", "ignore"],
    })
    const chunks: Buffer[] = []
    let length = 0
    let settled = false
    const finish = (
      error?: Error,
      result?: { output: string; code: number }
    ) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(result!)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(
        new PortNativeError(
          arguments_[0] === "terminate"
            ? "TERMINATION_TIMEOUT"
            : "PORT_INSPECTION_FAILED",
          "The Windows port operation timed out."
        )
      )
    }, timeoutMs)
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length
      if (length > 4 * 1024 * 1024) {
        child.kill()
        finish(
          new PortNativeError(
            "PORT_INSPECTION_FAILED",
            "The Windows port helper returned too much data."
          )
        )
      } else chunks.push(chunk)
    })
    child.once("error", () =>
      finish(
        new PortNativeError(
          "PORT_INSPECTION_FAILED",
          "The Windows port helper could not start."
        )
      )
    )
    child.once("close", (code) =>
      finish(undefined, {
        output: Buffer.concat(chunks).toString("ascii"),
        code: code ?? -1,
      })
    )
  })
}

function positiveInteger(value: string, allowZero = false): number {
  if (!/^\d+$/.test(value))
    throw new PortNativeError(
      "PORT_INSPECTION_FAILED",
      "The Windows port helper returned invalid data."
    )
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < (allowZero ? 0 : 1))
    throw new PortNativeError(
      "PORT_INSPECTION_FAILED",
      "The Windows port helper returned invalid data."
    )
  return number
}

export class WindowsPortAdapter implements PortOperatingSystemAdapter {
  async inventory(): Promise<NativeInventory> {
    const result = await run(["inventory"], 3_000)
    if (result.code !== 0)
      throw new PortNativeError(
        "PORT_INSPECTION_FAILED",
        "Windows listener enumeration failed."
      )
    const lines = result.output.split(/\r?\n/).filter(Boolean)
    if (lines.shift() !== "V 2")
      throw new PortNativeError(
        "PORT_INSPECTION_FAILED",
        "The Windows port helper protocol is invalid."
      )
    const listeners: NativeListener[] = []
    let truncated = false
    let ended = false
    for (const line of lines) {
      if (line.startsWith("L ")) {
        if (ended || listeners.length >= 8_192)
          throw new PortNativeError(
            "PORT_INSPECTION_FAILED",
            "The Windows port helper protocol is invalid."
          )
        const fields = Buffer.from(line.slice(2), "base64")
          .toString("utf8")
          .split("\u001f")
        if (
          fields.length !== 12 ||
          !["", "127.0.0.1", "[::1]"].includes(fields[11]) ||
          !["TCP", "UDP"].includes(fields[0]) ||
          !["IPV4", "IPV6"].includes(fields[1]) ||
          isIP(fields[2]) !== (fields[1] === "IPV4" ? 4 : 6) ||
          (fields[8] !== "" && !/^[1-9]\d{0,19}$/.test(fields[8])) ||
          (fields[10] === "VERIFIED" &&
            (!fields[6] || !fields[7] || !fields[8] || !fields[9])) ||
          !["VERIFIED", "PARTIAL", "INACCESSIBLE", "RESTRICTED"].includes(
            fields[10]
          )
        ) {
          throw new PortNativeError(
            "PORT_INSPECTION_FAILED",
            "The Windows port helper returned an invalid listener."
          )
        }
        const port = positiveInteger(fields[4])
        const scope = positiveInteger(fields[3], true)
        const httpHost = fields[11]
        if (
          port > 65_535 ||
          (fields[1] === "IPV4" && scope !== 0) ||
          (httpHost &&
            (fields[0] !== "TCP" ||
              fields[10] !== "VERIFIED" ||
              scope !== 0 ||
              (httpHost === "127.0.0.1"
                ? fields[1] !== "IPV4" ||
                  !["127.0.0.1", "0.0.0.0"].includes(fields[2])
                : fields[1] !== "IPV6" || !["::1", "::"].includes(fields[2]))))
        )
          throw new PortNativeError(
            "PORT_INSPECTION_FAILED",
            "The Windows port helper returned an invalid endpoint."
          )
        listeners.push({
          protocol: fields[0] as NetworkProtocol,
          addressFamily: fields[1] as AddressFamily,
          localAddress: fields[2],
          scopeId: fields[1] === "IPV6" ? scope : null,
          localPort: port,
          loopbackHttpHost:
            httpHost === "127.0.0.1" || httpHost === "[::1]"
              ? httpHost
              : undefined,
          process: {
            pid: positiveInteger(fields[5], true),
            name: fields[6] || null,
            executablePath: fields[7] || null,
            creationTime: fields[8] || null,
            sessionId: fields[9] ? positiveInteger(fields[9], true) : null,
          },
          metadataStatus: fields[10] as NativeListener["metadataStatus"],
        })
      } else if (/^E \d+ [01]$/.test(line)) {
        if (ended || Number(line.split(" ")[1]) !== listeners.length)
          throw new PortNativeError(
            "PORT_INSPECTION_FAILED",
            "The Windows port helper returned an invalid record count."
          )
        ended = true
        truncated = line.endsWith(" 1")
      } else
        throw new PortNativeError(
          "PORT_INSPECTION_FAILED",
          "The Windows port helper protocol is invalid."
        )
    }
    if (!ended)
      throw new PortNativeError(
        "PORT_INSPECTION_FAILED",
        "The Windows port helper response was incomplete."
      )
    return { listeners, truncated }
  }

  async terminate(
    listener: NativeListener,
    protectedPorts: ReadonlySet<number> = new Set()
  ): Promise<void> {
    if (!listener.process.creationTime)
      throw new PortNativeError(
        "PROCESS_CHANGED",
        "The process identity is unavailable."
      )
    const [daemonPort = 0, webPort = 0] = protectedPorts
    const result = await run(
      [
        "terminate",
        String(listener.process.pid),
        listener.protocol,
        listener.addressFamily,
        listener.localAddress,
        String(listener.scopeId ?? 0),
        String(listener.localPort),
        listener.process.creationTime,
        String(daemonPort),
        String(webPort),
      ],
      2_500
    )
    if (result.code === 0 && result.output.trim() === "T VERIFIED") return
    const native = /^X ([A-Z_]+)(?:_\d+)?$/.exec(result.output.trim())?.[1]
    const code: PortNativeErrorCode =
      native === "PROCESS_UNAVAILABLE"
        ? "PROCESS_UNAVAILABLE"
        : native === "PROCESS_CHANGED"
          ? "PROCESS_CHANGED"
          : native === "LISTENER_CHANGED"
            ? "LISTENER_CHANGED"
            : native === "TERMINATION_DENIED"
              ? "TERMINATION_DENIED"
              : native === "TERMINATION_TIMEOUT"
                ? "TERMINATION_TIMEOUT"
                : "TERMINATION_UNVERIFIED"
    throw new PortNativeError(
      code,
      "Windows could not safely terminate the inspected process."
    )
  }
}
