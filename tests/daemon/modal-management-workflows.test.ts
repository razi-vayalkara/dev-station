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
  assert.match(dialogs, /openEditProject\(projectId: string\)/)
  assert.match(dialogs, /fetchProject\(editingId!/)
  assert.match(dialogs, /data-project-management-dialog/)
})

test("all normal create project entry points use the shared modal", async () => {
  const [sidebar, list, actions] = await Promise.all([
    source("components/projects/projects-contextual-sidebar.tsx"),
    source("components/projects/projects-list.tsx"),
    source("components/projects/projects-page-actions.tsx"),
  ])

  assert.match(sidebar, /onCreateProject/)
  assert.match(list, /onClick={openCreateProject}/)
  assert.match(actions, /onClick={openCreateProject}/)
  for (const entryPoint of [sidebar, list, actions]) {
    assert.doesNotMatch(entryPoint, /href="\/projects\/new"/)
  }
})

test("edit actions pass their associated project identity without navigation", async () => {
  const [sidebar, list, details] = await Promise.all([
    source("components/projects/projects-contextual-sidebar.tsx"),
    source("components/projects/projects-list.tsx"),
    source("components/projects/project-details.tsx"),
  ])

  assert.match(sidebar, /onEdit\(project\.id\)/)
  assert.match(list, /openEditProject\(project\.id\)/)
  assert.match(details, /openEditProject\(project\.id\)/)
  assert.doesNotMatch(sidebar, /href={`\/projects\/\$\{project\.id\}\?edit=1`}/)
  assert.doesNotMatch(list, /\?edit=1/)
})

test("the legacy create route presents the overview behind the shared dialog", async () => {
  const [route, dialogs] = await Promise.all([
    source("app/projects/new/page.tsx"),
    source("components/projects/project-management-dialogs.tsx"),
  ])

  assert.match(route, /<ProjectsList \/>/)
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

test("service forms remain modal and quick port editing remains inline", async () => {
  const [section, form] = await Promise.all([
    source("components/services/services-section.tsx"),
    source("components/services/service-form.tsx"),
  ])

  assert.match(section, /<ServiceFormDialog/)
  assert.match(section, /<QuickPortEditor/)
  assert.match(form, /<Dialog open={open}/)
})
