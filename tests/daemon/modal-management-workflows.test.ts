import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

const source = (path: string) => readFile(path, "utf8")

test("the shell owns one shared project management dialog provider", async () => {
  const [shell, dialogs] = await Promise.all([
    source("components/app-shell/app-shell.tsx"),
    source("components/projects/project-management-dialogs.tsx"),
  ])

  assert.match(shell, /<ProjectManagementDialogProvider>/)
  assert.equal(shell.match(/<ProjectManagementDialogProvider>/g)?.length, 1)
  assert.match(dialogs, /openCreateProject/)
  assert.match(dialogs, /openEditProject\(projectId: string[,)]/)
  assert.match(dialogs, /fetchProject\(editingId!/)
  assert.match(dialogs, /data-project-management-dialog/)
})

test("all normal create project entry points use the shared modal", async () => {
  const [sidebar, home] = await Promise.all([
    source("components/projects/projects-contextual-sidebar.tsx"),
    source("components/projects/home-workspace.tsx"),
  ])

  assert.match(
    sidebar,
    /onManageProject\(openCreateProject, event\.currentTarget\)/
  )
  assert.match(
    sidebar,
    /onManageProject\(openAddExistingProject, event\.currentTarget\)/
  )
  assert.match(home, /onClick={openCreateProject}/)
  assert.match(home, /onClick={openAddExistingProject}/)
  for (const entryPoint of [sidebar, home]) {
    assert.doesNotMatch(entryPoint, /href="\/projects\/new"/)
  }
})

test("edit actions pass their associated project identity without navigation", async () => {
  const [sidebar, details] = await Promise.all([
    source("components/projects/projects-contextual-sidebar.tsx"),
    source("components/projects/project-details.tsx"),
  ])

  assert.match(sidebar, /onEdit\(project\.id\)/)
  assert.match(details, /openEditProject\(project\.id[,)]/)
  assert.doesNotMatch(sidebar, /href={`\/projects\/\$\{project\.id\}\?edit=1`}/)
})

test("the legacy create route presents Home behind the shared dialog", async () => {
  const [route, dialogs] = await Promise.all([
    source("app/projects/new/page.tsx"),
    source("components/projects/project-management-dialogs.tsx"),
  ])

  assert.match(route, /<HomeWorkspace \/>/)
  assert.doesNotMatch(route, /<ProjectForm/)
  assert.match(dialogs, /pathname === "\/projects\/new"/)
  assert.match(dialogs, /router\.replace\("\/projects"\)/)
})

test("project forms preserve mutation lifecycle and dirty dismissal safeguards", async () => {
  const [form, dialogs] = await Promise.all([
    source("components/projects/project-form.tsx"),
    source("components/projects/project-management-dialogs.tsx"),
  ])

  assert.match(form, /mutation\.isPending/)
  assert.match(form, /invalidateQueries\(\{ queryKey: projectKeys\.all \}\)/)
  assert.match(form, /projectKeys\.detail\(stored\.id\)/)
  assert.match(form, /onDirtyChange/)
  assert.match(dialogs, /Discard unsaved changes\?/)
  assert.match(
    dialogs,
    /onPointerDownOutside=\{\(event\) => event\.preventDefault\(\)\}/
  )
  assert.match(dialogs, /if \(pending\) event\.preventDefault\(\)/)
})

test("service forms remain modal and dedicated port controls are removed", async () => {
  const [section, form, details] = await Promise.all([
    source("components/services/services-section.tsx"),
    source("components/services/service-form.tsx"),
    source("components/services/service-details.tsx"),
  ])

  assert.match(section, /<ServiceFormDialog/)
  assert.doesNotMatch(section, /<QuickPortEditor/)
  assert.doesNotMatch(details, /<QuickPortEditor/)
  assert.doesNotMatch(form, /Configured port \(optional\)/)
  assert.match(form, /<Dialog\s+open=\{open\}/)
})
