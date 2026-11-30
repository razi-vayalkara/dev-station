import type { ReactNode } from "react"

import { GlobalNavbar } from "@/components/app-shell/global-navbar"
import { MainScrollArea } from "@/components/app-shell/main-scroll-area"
import { StatusBar } from "@/components/app-shell/status-bar"

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-dvh min-h-0 min-w-0 flex-col overflow-hidden">
      <a
        href="#main-content"
        className="sr-only rounded-md bg-background px-4 py-2 text-foreground focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus-visible:outline-2 focus-visible:outline-ring"
      >
        Skip to content
      </a>
      <GlobalNavbar />
      <MainScrollArea>{children}</MainScrollArea>
      <StatusBar />
    </div>
  )
}
