import { ProjectsList } from "@/components/projects/projects-list"
import { ProjectsPageActions } from "@/components/projects/projects-page-actions"

export const metadata = { title: "Projects" }

export default function ProjectsPage() {
  return (
    <div className="mx-auto grid max-w-5xl gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          Manage local development projects and their services.
        </p>
        <ProjectsPageActions />
      </div>
      <ProjectsList />
    </div>
  )
}
