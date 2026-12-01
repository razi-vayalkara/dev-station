"use client"

import { SquareTerminal } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useTerminalPanel } from "./terminal-panel-provider"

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
