"use client"

import { useState } from "react"
import { Maximize2, Minimize2, SquareTerminal } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { TerminalWorkspace } from "./terminal-workspace"

export function TerminalDrawer({
  projectId,
  projectName,
}: {
  projectId?: string
  projectName?: string
}) {
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant={projectId ? "outline" : "ghost"}
          size={projectId ? "default" : "icon"}
          aria-label={projectId ? undefined : "Open terminal drawer"}
        >
          <SquareTerminal />
          {projectId && "Terminal"}
        </Button>
      </DialogTrigger>
      <DialogContent
        className={`top-auto bottom-0 max-h-[96dvh] min-h-[min(24rem,90dvh)] w-full max-w-none translate-y-0 grid-rows-[auto_minmax(0,1fr)] overflow-auto ${expanded ? "h-[96dvh] sm:max-w-[98vw]" : "h-[70dvh] resize-y sm:max-w-[min(96vw,1100px)]"}`}
      >
        <DialogHeader className="pr-16">
          <DialogTitle>
            {projectName ? `${projectName} terminal` : "PowerShell terminals"}
          </DialogTitle>
          <DialogDescription>
            Closing the drawer detaches the viewer. Use Terminate to end the
            shell.
          </DialogDescription>
        </DialogHeader>
        <Button
          className="absolute top-2 right-10"
          size="icon-sm"
          variant="ghost"
          aria-label={
            expanded ? "Restore terminal drawer" : "Expand terminal drawer"
          }
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <Minimize2 /> : <Maximize2 />}
        </Button>
        {open && <TerminalWorkspace projectId={projectId} compact />}
      </DialogContent>
    </Dialog>
  )
}

export function ProjectTerminalDrawer(props: {
  projectId: string
  projectName: string
}) {
  return <TerminalDrawer {...props} />
}
