import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

const source = (path: string) => readFile(path, "utf8")

test("Home keeps the existing routes and removes the duplicate overview", async () => {
  const [route, legacy, root, home] = await Promise.all([
    source("app/projects/page.tsx"),
    source("app/projects/new/page.tsx"),
    source("app/page.tsx"),
    source("components/projects/home-workspace.tsx"),
  ])
  assert.match(root, /redirect\("\/projects"\)/)
  assert.match(route, /<HomeWorkspace \/>/)
  assert.match(legacy, /<HomeWorkspace \/>/)
  assert.doesNotMatch(route + legacy, /ProjectsList|ProjectsPageActions/)
  assert.match(home, /Open Project\.\.\./)
  assert.match(home, /Create Project\.\.\./)
  assert.match(home, /Add Existing Project\.\.\./)
  assert.match(home, /No recently opened projects/)
})

test("Home is the first rail action and stays active on project routes", async () => {
  const [rail, routes, header] = await Promise.all([
    source("components/app-shell/primary-navigation-rail.tsx"),
    source("lib/app-shell/sidebar-presentation.ts"),
    source("components/app-shell/main-workspace-header.tsx"),
  ])
  assert.match(rail, /label: "Home"/)
  assert.match(rail, /icon: House/)
  assert.doesNotMatch(rail, /Terminal|FolderOpen|DevStation Projects/)
  assert.match(routes, /pathname\.startsWith\("\/projects\/"\)/)
  assert.match(header, /\? "Home"/)
})

test("the selector uses the authoritative collection and recent history is recorded on resolved detail", async () => {
  const [home, detail] = await Promise.all([
    source("components/projects/home-workspace.tsx"),
    source("components/projects/project-details.tsx"),
  ])
  assert.match(home, /queryKey: projectKeys\.all/)
  assert.match(home, /reconcileRecentProjects/)
  assert.match(home, /projects\.isSuccess/)
  assert.match(home, /projects\.isError/)
  assert.match(home, /role="listbox"/)
  assert.match(home, /ArrowDown/)
  assert.match(detail, /query\.isSuccess/)
  assert.match(detail, /query\.data\.id !== projectId/)
  assert.match(detail, /recordRecentProject/)
})
