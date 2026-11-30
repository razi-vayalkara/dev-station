import assert from "node:assert/strict"
import { test } from "node:test"

import {
  DEFAULT_PREFERENCES,
  parsePreferences,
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
  const { filePickerMode, ...legacy } = { ...DEFAULT_PREFERENCES, terminalFontSize: 16, logWordWrap: true }
  assert.equal(filePickerMode, "custom")
  for (const mode of [undefined, "invalid", "custom", "native"]) {
    const restored = parsePreferences(JSON.parse(JSON.stringify({ ...legacy, filePickerMode: mode })))
    assert.deepEqual(restored, { ...legacy, filePickerMode: mode === "native" ? "native" : "custom" })
  }
})
