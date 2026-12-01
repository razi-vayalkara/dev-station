"use client"

import { Monitor, Terminal } from "lucide-react"

import { DaemonStatus } from "@/components/app-shell/daemon-status"
import { Button } from "@/components/ui/button"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useTerminalPanel } from "@/components/terminals/terminal-panel-provider"

export function StatusBar() {
  const panel = useTerminalPanel()
  const terminalVisible = panel.open && panel.activeTab === "terminal"
  const terminalLabel = terminalVisible
    ? "Hide terminal workspace"
    : "Open terminal workspace"

  return (
    <footer className="shrink-0 border-t bg-muted/40 px-2 py-1 text-xs text-muted-foreground sm:px-4">
      <ul
        aria-label="Application status"
        className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:gap-x-5"
      >
        <li>
          <DaemonStatus />
        </li>
        <li className="flex items-center gap-1.5">
          <Monitor aria-hidden="true" className="size-3.5" />
          Local workspace
        </li>
        <li className="ml-auto">
          <TooltipProvider delayDuration={350}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  data-terminal-panel-toggle
                  data-workspace-toggle="terminal"
                  size="xs"
                  variant={terminalVisible ? "secondary" : "ghost"}
                  aria-label={terminalLabel}
                  aria-pressed={terminalVisible}
                  aria-expanded={terminalVisible}
                  onClick={panel.toggleTerminal}
                >
                  <Terminal aria-hidden="true" data-icon="inline-start" />
                  Terminal
                </Button>
              </TooltipTrigger>
              <TooltipContent sideOffset={6}>{terminalLabel}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </li>
      </ul>
    </footer>
  )
}
