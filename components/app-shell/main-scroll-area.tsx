"use client"

import type { ReactNode } from "react"
import { useLayoutEffect, useRef } from "react"
import { usePathname } from "next/navigation"

import { useTerminalPanel } from "@/components/terminals/terminal-panel-provider"
import { cn } from "@/lib/utils"

export function MainScrollArea({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  const panel = useTerminalPanel()
  const scrollArea = useRef<HTMLElement>(null)
  const panelRendered =
    panel.open && !(pathname === "/terminal" && panel.activeTab === "terminal")

  useLayoutEffect(() => {
    scrollArea.current?.scrollTo({ top: 0, left: 0 })
  }, [pathname])

  return (
    <main
      ref={scrollArea}
      id="main-content"
      tabIndex={-1}
      data-app-scroll-container
      className={cn(
        "min-h-0 w-full min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-4 py-6 sm:px-6 sm:py-8",
        panelRendered && panel.maximized && "hidden"
      )}
    >
      {children}
    </main>
  )
}
