"use client"

import { Plus } from "lucide-react"
import { useProjectManagementDialogs } from "@/components/projects/project-management-dialogs"
import { Button } from "@/components/ui/button"

export function ProjectsPageActions() {
  const { openCreateProject } = useProjectManagementDialogs()
  return (
    <Button type="button" onClick={openCreateProject}>
      <Plus />
      Add Project
    </Button>
  )
}
