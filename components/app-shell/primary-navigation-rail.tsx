"use client"

import { House, Network, Settings } from "lucide-react"
import Image from "next/image"
import Link from "next/link"
import { usePathname } from "next/navigation"

import devStationIcon from "@/app/icon.png"
import { ApplicationUpdateDialog } from "@/components/app-shell/application-update-dialog"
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
    label: "Home",
    module: "projects",
    icon: House,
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
      <Image
        src={devStationIcon}
        alt="Local Station"
        width={36}
        height={36}
        className="mb-2 size-9 object-contain"
      />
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
        <ApplicationUpdateDialog />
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
