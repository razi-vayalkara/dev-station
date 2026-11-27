import { SquareTerminal } from "lucide-react"

import { EmptyState } from "@/components/shared/empty-state"
import { PageHeader } from "@/components/shared/page-header"

export const metadata = { title: "Terminal" }

export default function TerminalPage() {
  return (
    <div className="grid gap-6">
      <PageHeader title="Terminal" description="PowerShell workspace for local development." />
      <EmptyState
        icon={<SquareTerminal />}
        title="Terminal unavailable"
        description="Starting a PowerShell session requires the local daemon and terminal integration."
      />
    </div>
  )
}
