"use client"

import { Terminal } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useTerminalPanel } from "./terminal-panel-provider"

export function ProjectTerminalDrawer(props: {
  projectId: string
  projectName: string
}) {
  const panel = useTerminalPanel()
  return (
    <Button
      type="button"
      variant="ghost"
      onClick={() =>
        panel.openPanel({ id: props.projectId, name: props.projectName })
      }
    >
      <Terminal />
      Open Terminal
    </Button>
  )
}
