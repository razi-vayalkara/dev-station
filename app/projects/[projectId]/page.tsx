import { FolderOpen } from "lucide-react"
import Link from "next/link"

import { EmptyState } from "@/components/shared/empty-state"
import { PageHeader } from "@/components/shared/page-header"
import { Button } from "@/components/ui/button"

export const metadata = { title: "Project details" }

export default function ProjectPage() {
  return (
    <div className="mx-auto grid max-w-5xl gap-6">
      <PageHeader title="Project details" />
      <EmptyState
        icon={<FolderOpen />}
        title="Project details unavailable"
        description="Project details require project storage."
        actions={<Button asChild variant="outline"><Link href="/projects">Back to Projects</Link></Button>}
      />
    </div>
  )
}
