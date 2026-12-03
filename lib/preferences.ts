"use client"

import { useSyncExternalStore } from "react"
import { z } from "zod"

const STORAGE_KEY = "devstation.preferences.v1"

const preferencesSchema = z.object({
  terminalFontSize: z.number().int().min(11).max(20),
  terminalCursorStyle: z.enum(["block", "underline", "bar"]),
  terminalCursorBlink: z.boolean(),
  terminalScrollback: z.number().int().min(500).max(5_000),
  logTimestamps: z.boolean(),
  logWordWrap: z.boolean(),
  filePickerMode: z.enum(["custom", "native"]).catch("custom"),
  terminalPanelOpen: z.boolean().catch(false),
  terminalSessionListWidth: z.number().int().min(160).max(420).catch(220),
  terminalSessionListVisible: z.boolean().catch(true),
  serviceLogListWidth: z.number().int().min(160).max(420).catch(220),
  projectSidebarCollapsed: z.boolean().catch(false),
})

export type Preferences = z.infer<typeof preferencesSchema>

export const DEFAULT_PREFERENCES: Preferences = Object.freeze({
  terminalFontSize: 14,
  terminalCursorStyle: "block",
  terminalCursorBlink: true,
  terminalScrollback: 5_000,
  logTimestamps: true,
  logWordWrap: false,
  filePickerMode: "custom",
  terminalPanelOpen: false,
  terminalSessionListWidth: 220,
  terminalSessionListVisible: true,
  serviceLogListWidth: 220,
  projectSidebarCollapsed: false,
})

export function parsePreferences(value: unknown): Preferences {
  const parsed = preferencesSchema.safeParse(value)
  return parsed.success ? parsed.data : DEFAULT_PREFERENCES
}

interface Snapshot {
  preferences: Preferences
  persistenceAvailable: boolean
  ready: boolean
}

const serverSnapshot: Snapshot = {
  preferences: DEFAULT_PREFERENCES,
  persistenceAvailable: true,
  ready: false,
}
let snapshot = serverSnapshot
let loaded = false
const listeners = new Set<() => void>()

function load(): Snapshot {
  if (loaded || typeof window === "undefined") return snapshot
  loaded = true
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY)
    snapshot = {
      preferences: stored
        ? parsePreferences(JSON.parse(stored) as unknown)
        : DEFAULT_PREFERENCES,
      persistenceAvailable: true,
      ready: true,
    }
  } catch {
    snapshot = {
      preferences: DEFAULT_PREFERENCES,
      persistenceAvailable: false,
      ready: true,
    }
  }
  return snapshot
}

function emit() {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot() {
  return load()
}

export function setPreference<Key extends keyof Preferences>(
  key: Key,
  value: Preferences[Key]
) {
  const current = load()
  const preferences = parsePreferences({ ...current.preferences, [key]: value })
  let persistenceAvailable = current.persistenceAvailable
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences))
    persistenceAvailable = true
  } catch {
    persistenceAvailable = false
  }
  snapshot = { preferences, persistenceAvailable, ready: true }
  emit()
}

export function usePreferences(): Snapshot {
  return useSyncExternalStore(subscribe, getSnapshot, () => serverSnapshot)
}
