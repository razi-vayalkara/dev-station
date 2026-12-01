import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

import {
  PANEL_DEFAULT_HEIGHT,
  PANEL_MIN_HEIGHT,
  SESSION_LIST_MIN_WIDTH,
  clampPanelHeight,
  clampSessionListWidth,
  defaultPanelSizeState,
  reducePanelSize,
} from "../../lib/terminals/panel-presentation.ts"

test("terminal panel sizes are clamped for normal and short workspaces", () => {
  assert.equal(clampPanelHeight(PANEL_DEFAULT_HEIGHT, 800), 320)
  assert.equal(clampPanelHeight(20, 800), PANEL_MIN_HEIGHT)
  assert.equal(clampPanelHeight(900, 500), 380)
  assert.equal(clampPanelHeight(PANEL_DEFAULT_HEIGHT, 220), PANEL_MIN_HEIGHT)
})

test("panel size lifecycle resets only on explicit reset and preserves maximize restore height", () => {
  const initial = defaultPanelSizeState()
  assert.deepEqual(initial, { height: PANEL_DEFAULT_HEIGHT, maximized: false })

  const resized = reducePanelSize(initial, { type: "resize", height: 480 })
  const maximized = reducePanelSize(resized, { type: "maximize", value: true })
  const restored = reducePanelSize(maximized, {
    type: "maximize",
    value: false,
  })
  assert.deepEqual(restored, { height: 480, maximized: false })
  assert.deepEqual(reducePanelSize(maximized, { type: "reset" }), initial)
})

test("terminal session list width preserves a usable terminal viewport", () => {
  assert.equal(clampSessionListWidth(220, 900), 220)
  assert.equal(clampSessionListWidth(20, 900), SESSION_LIST_MIN_WIDTH)
  assert.equal(clampSessionListWidth(600, 900), 420)
  assert.equal(clampSessionListWidth(300, 360), SESSION_LIST_MIN_WIDTH)
})

test("integrated terminal is non-modal, route-aware, and uses accessible separators", async () => {
  const [shell, panel, provider, separator, workspace, preferences] =
    await Promise.all([
      readFile("components/app-shell/app-shell.tsx", "utf8"),
      readFile("components/terminals/integrated-terminal-panel.tsx", "utf8"),
      readFile("components/terminals/terminal-panel-provider.tsx", "utf8"),
      readFile("components/terminals/resize-separator.tsx", "utf8"),
      readFile("components/terminals/terminal-workspace.tsx", "utf8"),
      readFile("lib/preferences.ts", "utf8"),
    ])
  assert.match(shell, /data-app-workspace/)
  assert.match(shell, /IntegratedTerminalPanel/)
  assert.doesNotMatch(panel, /Dialog|fixed|Overlay/)
  assert.match(panel, /pathname === "\/terminal"/)
  assert.match(panel, /PANEL_DEFAULT_HEIGHT/)
  assert.match(panel, /onReset=\{reset\}/)
  assert.match(provider, /updateSize\(\{ type: "reset" \}\)/)
  assert.doesNotMatch(provider, /setPreference\("terminalPanelHeight"/)
  assert.match(separator, /role="separator"/)
  assert.match(separator, /onDoubleClick/)
  assert.match(separator, /event\.key === "Enter"/)
  assert.match(separator, /aria-describedby/)
  assert.match(separator, /pointercancel/)
  assert.match(separator, /ArrowUp/)
  assert.match(separator, /ArrowLeft/)
  assert.match(workspace, /data-terminal-session-list/)
  assert.match(workspace, /create\.isPending/)
  assert.doesNotMatch(preferences, /terminalPanelHeight:/)
})
