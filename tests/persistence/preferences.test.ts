import assert from "node:assert/strict"
import { test } from "node:test"

import { DEFAULT_PREFERENCES, parsePreferences } from "../../lib/preferences.js"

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
