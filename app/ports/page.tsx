import { Network } from "lucide-react"

import { EmptyState } from "@/components/shared/empty-state"
import { PageHeader } from "@/components/shared/page-header"

export const metadata = { title: "Ports" }

export default function PortsPage() {
  return (
    <div className="mx-auto grid max-w-5xl gap-6">
      <PageHeader title="Ports" description="Inspect listening ports and their owning processes." />
      <EmptyState
        icon={<Network />}
        title="Port inspection unavailable"
        description="The local daemon is required to discover listening ports and resolve process ownership."
      />
    </div>
  )
}
