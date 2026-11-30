"use client"

import type { ReactNode } from "react"
import { useLayoutEffect, useRef } from "react"
import { usePathname } from "next/navigation"

export function MainScrollArea({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  const scrollArea = useRef<HTMLElement>(null)

  useLayoutEffect(() => {
    scrollArea.current?.scrollTo({ top: 0, left: 0 })
  }, [pathname])

  return (
    <main
      ref={scrollArea}
      id="main-content"
      tabIndex={-1}
      data-app-scroll-container
      className="w-full min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-4 py-6 sm:px-6 sm:py-8"
    >
      {children}
    </main>
  )
}
