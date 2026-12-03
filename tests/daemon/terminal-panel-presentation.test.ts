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

test("integrated terminal is non-modal, route-independent, and uses accessible separators", async () => {
  const [
    shell,
    panel,
    provider,
    separator,
    workspace,
    preferences,
    rail,
    status,
    main,
    daemonStatus,
  ] = await Promise.all([
    readFile("components/app-shell/app-shell.tsx", "utf8"),
    readFile("components/terminals/integrated-terminal-panel.tsx", "utf8"),
    readFile("components/terminals/terminal-panel-provider.tsx", "utf8"),
    readFile("components/terminals/resize-separator.tsx", "utf8"),
    readFile("components/terminals/terminal-workspace.tsx", "utf8"),
    readFile("lib/preferences.ts", "utf8"),
    readFile("components/app-shell/primary-navigation-rail.tsx", "utf8"),
    readFile("components/app-shell/status-bar.tsx", "utf8"),
    readFile("components/app-shell/main-scroll-area.tsx", "utf8"),
    readFile("components/app-shell/daemon-status.tsx", "utf8"),
  ])
  assert.match(shell, /data-app-workspace/)
  assert.match(shell, /IntegratedTerminalPanel/)
  assert.doesNotMatch(panel, /Dialog|fixed|Overlay/)
  assert.doesNotMatch(panel, /usePathname|pathname === "\/terminal"/)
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
  assert.doesNotMatch(rail, /href: "\/terminal"/)
  assert.doesNotMatch(rail, /TerminalPanelToggle/)
  assert.match(status, /data-terminal-panel-toggle/)
  assert.match(status, /panel\.toggleTerminal/)
  assert.match(status, /aria-pressed=\{terminalVisible\}/)
  assert.match(status, /aria-expanded=\{terminalVisible\}/)
  assert.doesNotMatch(
    status,
    /usePathname|pathname === "\/terminal"|aria-disabled|aria-current/
  )
  assert.doesNotMatch(status, /data-service-logs-toggle|ScrollText|>Logs</)
  assert.doesNotMatch(status, /Local control plane|LayoutGrid/)
  assert.match(
    status,
    /<DaemonStatus \/>[\s\S]*className="ml-auto"[\s\S]*data-terminal-panel-toggle/
  )
  assert.match(
    daemonStatus,
    /connected:[\s\S]*className: "text-emerald-600 dark:text-emerald-400"/
  )
  assert.match(
    daemonStatus,
    /connecting:[\s\S]*className: "text-amber-600 dark:text-amber-400"/
  )
  assert.match(
    daemonStatus,
    /degraded:[\s\S]*className: "text-amber-600 dark:text-amber-400"/
  )
  assert.match(
    daemonStatus,
    /disconnected:[\s\S]*className: "text-destructive"/
  )
  assert.match(daemonStatus, /data-daemon-state=\{status\.state\}/)
  assert.match(main, /panel\.open && panel\.maximized && "hidden"/)
  assert.doesNotMatch(main, /pathname === "\/terminal"/)
})

test("standalone terminal route is removed while terminal APIs remain", async () => {
  const { access } = await import("node:fs/promises")
  await assert.rejects(access("app/terminal/page.tsx"))

  const routes = await Promise.all([
    readFile("app/api/terminals/route.ts", "utf8"),
    readFile("app/api/terminals/[terminalId]/route.ts", "utf8"),
    readFile("app/api/terminals/[terminalId]/attach/route.ts", "utf8"),
  ])
  assert.ok(routes.every((route) => route.length > 0))
})

test("terminal and service logs share one bounded bottom workspace", async () => {
  const [panel, provider, header, logs, viewer, logClient] = await Promise.all([
    readFile("components/terminals/integrated-terminal-panel.tsx", "utf8"),
    readFile("components/terminals/terminal-panel-provider.tsx", "utf8"),
    readFile("components/terminals/workspace-header.tsx", "utf8"),
    readFile("components/services/service-logs-workspace.tsx", "utf8"),
    readFile("components/services/service-log-viewer.tsx", "utf8"),
    readFile("lib/services/log-browser-client.ts", "utf8"),
  ])

  assert.match(panel, /data-bottom-workspace/)
  assert.match(panel, /panel\.activeTab === "terminal"/)
  assert.match(panel, /<ServiceLogsWorkspace/)
  assert.match(provider, /type WorkspaceTab = "terminal" \| "logs"/)
  assert.match(provider, /openLogs\(nextService\)/)
  assert.match(provider, /if \(!open\) updateSize\(\{ type: "reset" \}\)/)
  assert.match(provider, /setService\(undefined\)/)
  assert.match(provider, /if \(tab === "logs" && !service\) return/)
  assert.match(header, /if \(!panel\.service\)/)
  assert.match(header, /data-terminal-only-header/)
  assert.match(header, /role="tablist"/)
  assert.match(header, /ArrowLeft/)
  assert.match(header, /Maximize workspace/)
  assert.match(header, /Collapse panel/)
  assert.match(header, /ChevronDown/)
  assert.doesNotMatch(header, /EyeOff/)
  assert.match(logs, /executionId=\{service.executionId\}/)
  assert.match(logs, /data-service-log-list/)
  assert.match(logs, /Resize service log list/)
  assert.match(logs, /className="sm:hidden"/)
  assert.match(logs, /runtime \$\{serviceRuntime/)
  assert.match(viewer, /panel\.openLogs/)
  assert.doesNotMatch(viewer, /DialogContent|DialogTrigger|DialogHeader/)
  assert.match(viewer, /useServiceLogs\(projectId, service\.id, executionId\)/)
  assert.match(logClient, /controller\.abort\(\)/)
  assert.match(logClient, /records\.length > 5_000/)
  assert.match(logClient, /bytes > 2 \* 1024 \* 1024/)
})

test("bottom workspace availability follows explicit presentation context", async () => {
  const [provider, header, status] = await Promise.all([
    readFile("components/terminals/terminal-panel-provider.tsx", "utf8"),
    readFile("components/terminals/workspace-header.tsx", "utf8"),
    readFile("components/app-shell/status-bar.tsx", "utf8"),
  ])

  assert.match(
    provider,
    /openPanel\(nextProject\)[\s\S]*setActiveTab\("terminal"\)/
  )
  assert.match(provider, /openLogs\(nextService\)[\s\S]*setActiveTab\("logs"\)/)
  assert.match(
    provider,
    /hidePanel\(\)[\s\S]*setActiveTab\("terminal"\)[\s\S]*setService\(undefined\)/
  )
  assert.match(
    provider,
    /toggleTerminal\(\)[\s\S]*open && activeTab === "terminal"[\s\S]*setService\(undefined\)/
  )
  assert.match(header, /if \(!panel\.service\)[\s\S]*data-terminal-only-header/)
  assert.doesNotMatch(status, /service-logs-toggle|toggleTab/)
})
