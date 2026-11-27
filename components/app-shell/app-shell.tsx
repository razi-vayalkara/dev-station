import type { ReactNode } from "react"

import { GlobalNavbar } from "@/components/app-shell/global-navbar"
import { StatusBar } from "@/components/app-shell/status-bar"

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-svh flex-col">
      <a
        href="#main-content"
        className="sr-only rounded-md bg-background px-4 py-2 text-foreground focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus-visible:outline-2 focus-visible:outline-ring"
      >
        Skip to content
      </a>
      <GlobalNavbar />
      <main
        id="main-content"
        tabIndex={-1}
        className="mx-auto w-full min-w-0 flex-1 px-4 py-6 sm:px-6 sm:py-8"
      >
        {children}
      </main>
      <StatusBar />
    </div>
  )
}
