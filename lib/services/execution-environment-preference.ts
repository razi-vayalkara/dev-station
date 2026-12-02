"use client"

import { useSyncExternalStore } from "react"
import type { ServiceEnvironment } from "../contracts/service-environments.ts"

const eventName = "devstation:execution-environment-changed"
const volatileSelection = new Map<string, ServiceEnvironment>()
function read(projectId: string): ServiceEnvironment {
  const volatile = volatileSelection.get(projectId)
  if (volatile) return volatile
  try {
    return localStorage.getItem(
      `devstation:execution-environment:${projectId}`
    ) === "TESTING"
      ? "TESTING"
      : "DEVELOPMENT"
  } catch {
    return volatileSelection.get(projectId) ?? "DEVELOPMENT"
  }
}

export function useExecutionEnvironment(
  projectId: string
): [ServiceEnvironment, (value: ServiceEnvironment) => void] {
  const environment = useSyncExternalStore<ServiceEnvironment>(
    (callback) => {
      const onStorage = (event: StorageEvent) => {
        if (event.key === `devstation:execution-environment:${projectId}`) {
          volatileSelection.delete(projectId)
          callback()
        }
      }
      window.addEventListener("storage", onStorage)
      window.addEventListener(eventName, callback)
      return () => {
        window.removeEventListener("storage", onStorage)
        window.removeEventListener(eventName, callback)
      }
    },
    () => read(projectId),
    () => "DEVELOPMENT"
  )
  function select(value: ServiceEnvironment) {
    try {
      localStorage.setItem(
        `devstation:execution-environment:${projectId}`,
        value
      )
      volatileSelection.delete(projectId)
    } catch {
      volatileSelection.set(projectId, value)
    }
    window.dispatchEvent(new Event(eventName))
  }
  return [environment, select]
}
