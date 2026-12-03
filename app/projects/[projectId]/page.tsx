import { ProjectDetailsView } from "@/components/projects/project-details"

export const metadata = { title: "Project details" }

export default async function ProjectPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>
  searchParams: Promise<{ edit?: string }>
}) {
  const { projectId } = await params
  const { edit } = await searchParams
  return (
    <div className="mx-auto grid max-w-5xl gap-6">
      <ProjectDetailsView
        key={edit === "1" ? "editing" : "viewing"}
        projectId={projectId}
        initiallyEditing={edit === "1"}
      />
    </div>
  )
}
