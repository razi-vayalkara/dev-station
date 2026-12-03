import { ProjectsList } from "@/components/projects/projects-list"

export const metadata = { title: "Projects" }

export default function ProjectsPage() {
  return (
    <div className="mx-auto grid max-w-5xl gap-6">
      <p className="text-sm text-muted-foreground">
        Manage local development projects and their services.
      </p>
      <ProjectsList />
    </div>
  )
}
