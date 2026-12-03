import { LayoutGrid, Monitor, Unplug } from "lucide-react"

export function StatusBar() {
  return (
    <footer className="border-t bg-muted/40 px-4 py-2 text-xs text-muted-foreground sm:px-6">
      <ul aria-label="Application status" className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
        <li className="flex items-center gap-1.5">
          <Unplug aria-hidden="true" className="size-3.5" />
          Daemon not configured
        </li>
        <li className="flex items-center gap-1.5">
          <Monitor aria-hidden="true" className="size-3.5" />
          Local workspace
        </li>
        <li className="flex items-center gap-1.5 sm:ml-auto">
          <LayoutGrid aria-hidden="true" className="size-3.5" />
          Frontend only
        </li>
      </ul>
    </footer>
  )
}
