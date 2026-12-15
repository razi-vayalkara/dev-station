"use client"

import { useSyncExternalStore } from "react"
import { z } from "zod"
import { editorIdSchema } from "./contracts/project-actions"

const STORAGE_KEY = "devstation.preferences.v1"

export const MAX_RECENT_PROJECTS = 20
export type RecentProject = { id: string; openedAt: number }
const recentProjectSchema = z
  .object({
    id: z.uuid(),
    openedAt: z.number().int().nonnegative().finite(),
  })
  .strict()

export function normalizeRecentProjects(value: unknown): RecentProject[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  return value
    .flatMap((entry) => {
      const parsed = recentProjectSchema.safeParse(entry)
      return parsed.success ? [parsed.data] : []
    })
    .sort((a, b) => b.openedAt - a.openedAt)
    .filter((entry) => {
      if (seen.has(entry.id)) return false
      seen.add(entry.id)
      return true
    })
    .slice(0, MAX_RECENT_PROJECTS)
}

export function recordRecentProject(
  history: RecentProject[],
  id: string,
  openedAt: number
): RecentProject[] {
  return normalizeRecentProjects([
    { id, openedAt },
    ...history.filter((item) => item.id !== id),
  ])
}

export function reconcileRecentProjects(
  history: RecentProject[],
  ids: ReadonlySet<string>
): RecentProject[] {
  return history.filter((item) => ids.has(item.id))
}

const preferencesSchema = z.object({
  terminalFontSize: z.number().int().min(11).max(20),
  terminalCursorStyle: z.enum(["block", "underline", "bar"]),
  terminalCursorBlink: z.boolean(),
  terminalScrollback: z.number().int().min(500).max(5_000),
  logTimestamps: z.boolean(),
  logWordWrap: z.boolean(),
  filePickerMode: z.enum(["custom", "native"]).catch("custom"),
  preferredEditor: editorIdSchema.nullable().catch(null),
  terminalPanelOpen: z.boolean().catch(false),
  terminalSessionListWidth: z.number().int().min(160).max(420).catch(220),
  terminalSessionListVisible: z.boolean().catch(true),
  serviceLogListWidth: z.number().int().min(160).max(420).catch(220),
  projectSidebarCollapsed: z.boolean().catch(false),
  portSidebarCollapsed: z.boolean().catch(false),
  recentProjects: z.unknown().optional().transform(normalizeRecentProjects),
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
  preferredEditor: null,
  terminalPanelOpen: false,
  terminalSessionListWidth: 220,
  terminalSessionListVisible: true,
  serviceLogListWidth: 220,
  projectSidebarCollapsed: false,
  portSidebarCollapsed: false,
  recentProjects: [],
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
