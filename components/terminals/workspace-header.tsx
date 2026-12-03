"use client"

import type { ReactNode } from "react"
import {
  ChevronDown,
  Maximize2,
  Minimize2,
  ScrollText,
  Terminal,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useTerminalPanel } from "./terminal-panel-provider"

function IconButton({
  label,
  children,
  ...props
}: React.ComponentProps<typeof Button> & {
  label: string
  children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label={label} {...props}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent sideOffset={5}>{label}</TooltipContent>
    </Tooltip>
  )
}

export function WorkspaceTabs() {
  const panel = useTerminalPanel()
  if (!panel.service) {
    return (
      <div
        data-terminal-only-header
        className="mr-1 flex min-w-0 items-center gap-1.5 text-xs font-medium"
      >
        <Terminal aria-hidden="true" className="size-3.5" />
        <span>Terminal</span>
      </div>
    )
  }

  const tabs = [
    { value: "terminal" as const, label: "Terminal", icon: Terminal },
    { value: "logs" as const, label: "Service Logs", icon: ScrollText },
  ]

  return (
    <div
      role="tablist"
      aria-label="Bottom workspace"
      className="flex min-w-0 items-center gap-0.5"
      onKeyDown={(event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
          return
        event.preventDefault()
        const current = tabs.findIndex((tab) => tab.value === panel.activeTab)
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? tabs.length - 1
              : (current +
                  (event.key === "ArrowRight" ? 1 : -1) +
                  tabs.length) %
                tabs.length
        panel.setActiveTab(tabs[next].value)
        event.currentTarget
          .querySelectorAll<HTMLButtonElement>('[role="tab"]')
          [next]?.focus()
      }}
    >
      {tabs.map(({ value, label, icon: Icon }) => (
        <Button
          key={value}
          role="tab"
          size="xs"
          variant={panel.activeTab === value ? "secondary" : "ghost"}
          aria-selected={panel.activeTab === value}
          aria-label={label}
          tabIndex={panel.activeTab === value ? 0 : -1}
          onClick={() => panel.setActiveTab(value)}
        >
          <Icon aria-hidden="true" data-icon="inline-start" />
          <span className="hidden sm:inline">{label}</span>
        </Button>
      ))}
    </div>
  )
}

export function WorkspaceControls() {
  const panel = useTerminalPanel()
  return (
    <>
      <IconButton
        label={panel.maximized ? "Restore workspace" : "Maximize workspace"}
        onClick={() => panel.setMaximized(!panel.maximized)}
      >
        {panel.maximized ? <Minimize2 /> : <Maximize2 />}
      </IconButton>
      <IconButton label="Collapse panel" onClick={panel.hidePanel}>
        <ChevronDown />
      </IconButton>
    </>
  )
}

export function WorkspaceHeader({ actions }: { actions?: ReactNode }) {
  return (
    <div className="flex h-9 shrink-0 items-center gap-1 border-b px-2">
      <WorkspaceTabs />
      <div className="ml-auto flex min-w-0 items-center gap-0.5">
        {actions}
        <WorkspaceControls />
      </div>
    </div>
  )
}
