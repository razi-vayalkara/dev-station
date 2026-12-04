import { createHash } from "node:crypto"
import type { ProcessManager } from "../process/manager.ts"
import type { TerminalManager } from "../terminals/manager.ts"

export function readWorkload(
  processes: ProcessManager,
  terminals: TerminalManager
) {
  const services = processes.workload()
  const shells = terminals.workload()
  const running: string[] = []
  const preparing: string[] = []
  const activeTerminals: string[] = []
  const unknown: string[] = []
  for (const entry of services.entries) {
    if (entry.status === "UNKNOWN") unknown.push(entry.label)
    else if (entry.status === "RUNNING") running.push(entry.label)
    else preparing.push(entry.label)
  }
  for (const pending of services.pending) {
    if (
      !services.entries.some(
        (entry) => entry.id === pending && entry.status !== "RUNNING"
      )
    )
      preparing.push(
        pending.startsWith("project:")
          ? "Project service startup"
          : "Service startup or restart"
      )
  }
  for (const terminal of shells.entries) {
    if (terminal.status === "UNKNOWN") unknown.push(terminal.name)
    else activeTerminals.push(terminal.name)
  }
  for (let index = 0; index < shells.pending; index++)
    activeTerminals.push("PowerShell starting")

  return {
    revision: createHash("sha256")
      .update(JSON.stringify([services, shells]))
      .digest("hex"),
    workload: {
      running: group(running),
      preparing: group(preparing),
      terminals: group(activeTerminals),
      unknown: group(unknown),
    },
  }
}

function group(labels: string[]) {
  return {
    count: labels.length,
    labels: labels.slice(0, 12).map(
      (label) =>
        label
          .replace(/[\p{Cc}\p{Cf}]/gu, " ")
          .trim()
          .slice(0, 80) || "Unnamed workload"
    ),
  }
}
