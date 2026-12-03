import { ProjectForm } from "@/components/projects/project-form"

export const metadata = { title: "Add Project" }

export default function NewProjectPage() {
  return (
    <div className="mx-auto grid max-w-3xl gap-6">
      <p className="text-sm text-muted-foreground">
        Register an existing local directory with DevStation.
      </p>
      <div className="rounded-xl border p-5">
        <ProjectForm />
      </div>
    </div>
  )
}
