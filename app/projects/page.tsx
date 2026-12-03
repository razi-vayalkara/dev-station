import { FolderOpen, Plus } from "lucide-react"
import Link from "next/link"

import { EmptyState } from "@/components/shared/empty-state"
import { PageHeader } from "@/components/shared/page-header"
import { Button } from "@/components/ui/button"

export const metadata = { title: "Projects" }

export default function ProjectsPage() {
  return (
    <div className="mx-auto grid max-w-5xl gap-6">
      <PageHeader
        title="Projects"
        description="Manage local development projects and their services."
        actions={
          <Button asChild>
            <Link href="/projects/new">
              <Plus aria-hidden="true" data-icon="inline-start" />
              Add Project
            </Link>
          </Button>
        }
      />
      <EmptyState
        icon={<FolderOpen />}
        title="No projects yet"
        description="Project registration and storage are unavailable in this version."
      />
    </div>
  )
}
