"use client"

import { SquareTerminal } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useTerminalPanel } from "./terminal-panel-provider"

export function TerminalPanelToggle() {
  const panel = useTerminalPanel()
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          data-terminal-panel-toggle
          variant={panel.open ? "secondary" : "ghost"}
          size="icon"
          aria-label={
            panel.open ? "Hide terminal panel" : "Open terminal panel"
          }
          aria-pressed={panel.open}
          onClick={panel.togglePanel}
        >
          <SquareTerminal />
        </Button>
      </TooltipTrigger>
      <TooltipContent sideOffset={6}>
        {panel.open ? "Hide terminal panel" : "Open terminal panel"}
      </TooltipContent>
    </Tooltip>
  )
}

export function ProjectTerminalDrawer(props: {
  projectId: string
  projectName: string
}) {
  const panel = useTerminalPanel()
  return (
    <Button
      variant="outline"
      onClick={() =>
        panel.openPanel({ id: props.projectId, name: props.projectName })
      }
    >
      <SquareTerminal />
      Open Terminal
    </Button>
  )
}
