"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { usePathname } from "next/navigation"

import {
  PANEL_DEFAULT_HEIGHT,
  PANEL_MIN_HEIGHT,
  clampPanelHeight,
} from "@/lib/terminals/panel-presentation"
import { ResizeSeparator } from "./resize-separator"
import { useTerminalPanel } from "./terminal-panel-provider"
import { TerminalWorkspace } from "./terminal-workspace"
import { ServiceLogsWorkspace } from "@/components/services/service-logs-workspace"

export function IntegratedTerminalPanel() {
  const pathname = usePathname()
  const panel = useTerminalPanel()
  const root = useRef<HTMLDivElement>(null)
  const [availableHeight, setAvailableHeight] = useState(600)

  useEffect(() => {
    const workspace = root.current?.parentElement
    if (!workspace) return
    const update = () => setAvailableHeight(workspace.clientHeight)
    const observer = new ResizeObserver(update)
    observer.observe(workspace)
    update()
    return () => observer.disconnect()
  }, [panel.open, pathname])

  const maximum = Math.max(PANEL_MIN_HEIGHT, availableHeight - 120)
  const height = clampPanelHeight(panel.height, availableHeight)
  const resize = useCallback(
    (value: number) => {
      panel.setMaximized(false)
      panel.setHeight(clampPanelHeight(value, availableHeight))
    },
    [availableHeight, panel]
  )
  const reset = useCallback(() => {
    panel.setMaximized(false)
    panel.setHeight(clampPanelHeight(PANEL_DEFAULT_HEIGHT, availableHeight))
  }, [availableHeight, panel])

  useEffect(() => {
    if (!panel.maximized && height !== panel.height) panel.setHeight(height)
  }, [height, panel])

  if (
    !panel.open ||
    (pathname === "/terminal" && panel.activeTab === "terminal")
  )
    return null

  return (
    <div
      ref={root}
      data-terminal-panel
      data-bottom-workspace
      className="flex min-h-0 shrink-0 flex-col bg-background"
      style={{ height: panel.maximized ? "100%" : height }}
    >
      {!panel.maximized && (
        <ResizeSeparator
          orientation="horizontal"
          label="Resize bottom workspace"
          value={height}
          minimum={PANEL_MIN_HEIGHT}
          maximum={maximum}
          onChange={resize}
          onReset={reset}
          resetDescription="Double-click or press Enter to reset workspace height"
        />
      )}
      {panel.activeTab === "terminal" ? (
        <TerminalWorkspace
          mode="panel"
          projectId={panel.project?.id}
          projectName={panel.project?.name}
        />
      ) : (
        <ServiceLogsWorkspace />
      )}
    </div>
  )
}
