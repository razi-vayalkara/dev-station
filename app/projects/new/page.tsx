import { ArrowLeft, FolderPlus } from "lucide-react"
import Link from "next/link"

import { EmptyState } from "@/components/shared/empty-state"
import { PageHeader } from "@/components/shared/page-header"
import { Button } from "@/components/ui/button"

export const metadata = { title: "Add Project" }

export default function NewProjectPage() {
  return (
    <div className="mx-auto grid max-w-3xl gap-6">
      <Button asChild variant="ghost" className="w-fit">
        <Link href="/projects">
          <ArrowLeft aria-hidden="true" data-icon="inline-start" />
          Projects
        </Link>
      </Button>
      <PageHeader title="Add Project" />
      <EmptyState
        icon={<FolderPlus />}
        title="Registration unavailable"
        description="Choosing and registering a project folder requires local directory access and project storage."
      />
    </div>
  )
}
