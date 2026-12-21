"use client"

import { useQuery } from "@tanstack/react-query"
import { Download } from "lucide-react"
import { useState } from "react"

import { Button } from "@/components/ui/button"
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { ApplicationUpdate } from "@/lib/application-update"

export function ApplicationUpdateDialog() {
  const [dismissedVersion, setDismissedVersion] = useState<string>()
  const { data: update } = useQuery({
    queryKey: ["application-update"],
    queryFn: async ({ signal }): Promise<ApplicationUpdate | null> => {
      const response = await fetch("/api/application-update", { signal })
      if (!response.ok) throw new Error("Unable to check for updates")
      const result: { update: ApplicationUpdate | null } = await response.json()
      return result.update
    },
    staleTime: 60 * 60 * 1_000,
    retry: false,
    refetchOnWindowFocus: false,
  })

  if (!update) return null

  const updateLabel = `Local Station ${update.version} update available`

  return (
    <Dialog open={dismissedVersion !== update.version} onOpenChange={(open) => {
      setDismissedVersion(open ? undefined : update.version)
    }}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DialogTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-10 hover:bg-transparent focus-visible:border-transparent focus-visible:ring-0 dark:hover:bg-transparent"
              aria-label={updateLabel}
            >
              <span className="grid size-7 place-items-center rounded-full bg-white text-neutral-950 ring-1 ring-black/15 group-focus-visible/button:ring-2 group-focus-visible/button:ring-ring group-focus-visible/button:ring-offset-2 group-focus-visible/button:ring-offset-sidebar">
                <Download aria-hidden="true" className="size-4" />
              </span>
            </Button>
          </DialogTrigger>
        </TooltipTrigger>
        <TooltipContent side="right" sideOffset={7}>{updateLabel}</TooltipContent>
      </Tooltip>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Local Station {update.version} is available</DialogTitle>
          <DialogDescription>
            You’re running {update.currentVersion}. See the{" "}
            <a href={update.releaseUrl} target="_blank" rel="noopener noreferrer">release notes and checksum</a>
            {" "}before running the Windows installer.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline">Later</Button>
          </DialogClose>
          <Button asChild>
            <a href={update.downloadUrl} target="_blank" rel="noopener noreferrer">
              <Download data-icon="inline-start" />
              Download installer
            </a>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
