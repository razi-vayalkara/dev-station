"use client"

import { FolderOpen, Network, Settings, Terminal } from "lucide-react"
import Link from "next/link"
import { usePathname } from "next/navigation"

import { ThemeSelector } from "@/components/app-shell/theme-selector"
import { Button } from "@/components/ui/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { moduleFromPathname } from "@/lib/app-shell/sidebar-presentation"
import { cn } from "@/lib/utils"

const destinations = [
  {
    href: "/projects",
    label: "Projects",
    module: "projects",
    icon: FolderOpen,
  },
  { href: "/ports", label: "Ports", module: "ports", icon: Network },
] as const

function RailLink({
  href,
  label,
  active,
  exact,
  children,
}: {
  href: string
  label: string
  active: boolean
  exact: boolean
  children: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          asChild
          size="icon"
          variant={active ? "secondary" : "ghost"}
          className={cn("size-10", !active && "text-muted-foreground")}
        >
          <Link
            href={href}
            aria-label={label}
            aria-current={active ? (exact ? "page" : "location") : undefined}
          >
            {children}
          </Link>
        </Button>
      </TooltipTrigger>
      <TooltipContent side="right" sideOffset={7}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

export function PrimaryNavigationRail() {
  const pathname = usePathname()
  const activeModule = moduleFromPathname(pathname)

  return (
    <aside
      data-primary-navigation-rail
      className="flex w-14 shrink-0 flex-col items-center border-r bg-sidebar py-2 text-sidebar-foreground"
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <Link
            href="/projects"
            aria-label="DevStation Projects"
            className="mb-3 grid size-10 place-items-center rounded-md text-foreground outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring"
          >
            <Terminal aria-hidden="true" className="size-5" />
          </Link>
        </TooltipTrigger>
        <TooltipContent side="right" sideOffset={7}>
          DevStation
        </TooltipContent>
      </Tooltip>

      <nav aria-label="Primary navigation" className="grid gap-1">
        {destinations.map(({ href, label, module, icon: Icon }) => (
          <RailLink
            key={href}
            href={href}
            label={label}
            active={activeModule === module}
            exact={pathname === href}
          >
            <Icon aria-hidden="true" className="size-5" />
          </RailLink>
        ))}
      </nav>

      <div className="mt-auto grid gap-1">
        <ThemeSelector rail />
        <RailLink
          href="/settings"
          label="Settings"
          active={activeModule === "settings"}
          exact={pathname === "/settings"}
        >
          <Settings aria-hidden="true" className="size-5" />
        </RailLink>
      </div>
    </aside>
  )
}
