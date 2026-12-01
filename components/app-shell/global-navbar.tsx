"use client"

import {
  FolderOpen,
  Network,
  Settings,
  SquareTerminal,
  Terminal,
} from "lucide-react"
import Link from "next/link"
import { usePathname } from "next/navigation"

import { KillPortDialog } from "@/components/ports/kill-port-dialog"
import { ThemeSelector } from "@/components/app-shell/theme-selector"
import { Button, buttonVariants } from "@/components/ui/button"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { TerminalPanelToggle } from "@/components/terminals/project-terminal-drawer"

const destinations = [
  { href: "/projects", label: "Projects", icon: FolderOpen },
  { href: "/terminal", label: "Terminal", icon: SquareTerminal },
  { href: "/ports", label: "Ports", icon: Network },
]

export function GlobalNavbar() {
  const pathname = usePathname()
  const settingsActive = pathname === "/settings"

  return (
    <header className="shrink-0 border-b bg-background">
      <div className="grid min-h-14 grid-cols-[1fr_auto] items-center gap-x-3 px-4 py-2 sm:flex sm:gap-4 sm:px-6">
        <Link
          href="/projects"
          className="inline-flex w-fit items-center gap-2 rounded-sm text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
        >
          <Terminal aria-hidden="true" className="size-4" />
          DevStation
        </Link>

        <nav
          aria-label="Main navigation"
          className="col-span-2 row-start-2 mt-2 flex flex-wrap items-center gap-1 border-t pt-2 sm:mt-0 sm:border-0 sm:pt-0"
        >
          {destinations.map(({ href, label, icon: Icon }) => {
            const active = pathname === href || pathname.startsWith(href + "/")

            return (
              <Link
                key={href}
                href={href}
                aria-current={
                  pathname === href ? "page" : active ? "location" : undefined
                }
                className={cn(
                  buttonVariants({ variant: active ? "secondary" : "ghost" }),
                  !active && "text-muted-foreground"
                )}
              >
                <Icon aria-hidden="true" data-icon="inline-start" />
                {label}
              </Link>
            )
          })}
        </nav>

        <div className="col-start-2 row-start-1 ml-auto flex items-center gap-1.5">
          <TooltipProvider delayDuration={350}>
            <KillPortDialog />
            <TerminalPanelToggle />
            <ThemeSelector />
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  asChild
                  size="icon"
                  variant={settingsActive ? "secondary" : "ghost"}
                >
                  <Link
                    href="/settings"
                    aria-label="Settings"
                    aria-current={settingsActive ? "page" : undefined}
                  >
                    <Settings aria-hidden="true" />
                  </Link>
                </Button>
              </TooltipTrigger>
              <TooltipContent sideOffset={6}>Settings</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </div>
    </header>
  )
}
