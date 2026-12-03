import assert from "node:assert/strict"
import { test } from "node:test"

import {
  DEFAULT_PREFERENCES,
  normalizeRecentProjects,
  parsePreferences,
  recordRecentProject,
  reconcileRecentProjects,
} from "../../lib/preferences.js"

test("accepts supported presentation preferences", () => {
  const preferences = parsePreferences({
    terminalFontSize: 16,
    terminalCursorStyle: "bar",
    terminalCursorBlink: false,
    terminalScrollback: 2_500,
    logTimestamps: false,
    logWordWrap: true,
  })

  assert.equal(preferences.terminalFontSize, 16)
  assert.equal(preferences.terminalScrollback, 2_500)
  assert.equal(preferences.logWordWrap, true)
})

test("rejects corrupt or resource-limit-bypassing preferences", () => {
  for (const value of [
    null,
    { ...DEFAULT_PREFERENCES, terminalFontSize: 100 },
    { ...DEFAULT_PREFERENCES, terminalScrollback: 5_001 },
    { ...DEFAULT_PREFERENCES, terminalCursorStyle: "hidden" },
  ]) {
    assert.strictEqual(parsePreferences(value), DEFAULT_PREFERENCES)
  }
})

test("folder picker settings round-trip and preserve existing presentation preferences", () => {
  const { filePickerMode, ...legacy } = {
    ...DEFAULT_PREFERENCES,
    terminalFontSize: 16,
    logWordWrap: true,
  }
  assert.equal(filePickerMode, "custom")
  for (const mode of [undefined, "invalid", "custom", "native"]) {
    const restored = parsePreferences(
      JSON.parse(JSON.stringify({ ...legacy, filePickerMode: mode }))
    )
    assert.deepEqual(restored, {
      ...legacy,
      filePickerMode: mode === "native" ? "native" : "custom",
      recentProjects: [],
    })
  }
})

test("terminal panel preferences ignore legacy height and preserve list settings", () => {
  const legacy = {
    terminalFontSize: 14,
    terminalCursorStyle: "block",
    terminalCursorBlink: true,
    terminalScrollback: 5_000,
    logTimestamps: true,
    logWordWrap: false,
    filePickerMode: "custom",
    terminalPanelHeight: 480,
  }
  const upgraded = parsePreferences(legacy)
  assert.equal(upgraded.terminalPanelOpen, false)
  assert.equal("terminalPanelHeight" in upgraded, false)
  assert.equal(upgraded.terminalSessionListWidth, 220)
  assert.equal(upgraded.terminalSessionListVisible, true)
  assert.equal(upgraded.serviceLogListWidth, 220)

  const bounded = parsePreferences({
    ...DEFAULT_PREFERENCES,
    terminalPanelOpen: true,
    terminalSessionListWidth: 300,
    terminalSessionListVisible: false,
    serviceLogListWidth: 300,
    projectSidebarWidth: 300,
    projectSidebarCollapsed: true,
  })
  assert.equal(bounded.terminalPanelOpen, true)
  assert.equal(bounded.terminalSessionListWidth, 300)
  assert.equal(bounded.terminalSessionListVisible, false)
  assert.equal(bounded.serviceLogListWidth, 300)
  assert.equal("projectSidebarWidth" in bounded, false)
  assert.equal(bounded.projectSidebarCollapsed, true)
})

test("sidebar collapse defaults safely and obsolete widths are ignored", () => {
  const restored = parsePreferences({
    ...DEFAULT_PREFERENCES,
    projectSidebarCollapsed: undefined,
    projectSidebarWidth: 300,
  })
  assert.equal(restored.projectSidebarCollapsed, false)
  assert.equal("projectSidebarWidth" in restored, false)
  for (const width of [199, 401, "wide"]) {
    assert.deepEqual(
      parsePreferences({ ...DEFAULT_PREFERENCES, projectSidebarWidth: width }),
      DEFAULT_PREFERENCES
    )
  }
})

test("recent project history validates, deduplicates, orders, and bounds entries", () => {
  const ids = Array.from(
    { length: 25 },
    (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`
  )
  const history = normalizeRecentProjects([
    { id: ids[0], openedAt: 1 },
    { id: ids[0], openedAt: 3 },
    { id: "invalid", openedAt: 9 },
    ...ids.slice(1).map((id, index) => ({ id, openedAt: index + 4 })),
  ])
  assert.equal(history.length, 20)
  assert.equal(new Set(history.map((entry) => entry.id)).size, 20)
  assert.equal(history[0].id, ids[24])
  assert.deepEqual(normalizeRecentProjects("corrupt"), [])
  assert.deepEqual(recordRecentProject(history, ids[0], 100)[0], {
    id: ids[0],
    openedAt: 100,
  })
  assert.equal(reconcileRecentProjects(history, new Set([ids[24]])).length, 1)
  assert.deepEqual(
    parsePreferences({ ...DEFAULT_PREFERENCES, recentProjects: "broken" })
      .recentProjects,
    []
  )
  assert.equal(
    parsePreferences({
      ...DEFAULT_PREFERENCES,
      terminalFontSize: 16,
      recentProjects: history,
    }).terminalFontSize,
    16
  )
})
