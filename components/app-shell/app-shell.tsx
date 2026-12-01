import type { ReactNode } from "react"

import { GlobalNavbar } from "@/components/app-shell/global-navbar"
import { MainScrollArea } from "@/components/app-shell/main-scroll-area"
import { StatusBar } from "@/components/app-shell/status-bar"
import { IntegratedTerminalPanel } from "@/components/terminals/integrated-terminal-panel"
import { TerminalPanelProvider } from "@/components/terminals/terminal-panel-provider"

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <TerminalPanelProvider>
      <div className="flex h-dvh min-h-0 min-w-0 flex-col overflow-hidden">
        <a
          href="#main-content"
          className="sr-only rounded-md bg-background px-4 py-2 text-foreground focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus-visible:outline-2 focus-visible:outline-ring"
        >
          Skip to content
        </a>
        <GlobalNavbar />
        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          data-app-workspace
        >
          <MainScrollArea>{children}</MainScrollArea>
          <IntegratedTerminalPanel />
        </div>
        <StatusBar />
      </div>
    </TerminalPanelProvider>
  )
}
