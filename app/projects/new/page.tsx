import { ArrowLeft } from "lucide-react"
import Link from "next/link"

import { ProjectForm } from "@/components/projects/project-form"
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
      <PageHeader title="Add Project" description="Register an existing local directory with DevStation." />
      <div className="rounded-xl border p-5"><ProjectForm /></div>
    </div>
  )
}
