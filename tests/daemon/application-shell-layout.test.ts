import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

const source = (path: string) => readFile(path, "utf8")

test("application shell constrains the document and delegates scrolling to main", async () => {
  const [shell, scrollArea, styles] = await Promise.all([
    source("components/app-shell/app-shell.tsx"),
    source("components/app-shell/main-scroll-area.tsx"),
    source("app/globals.css"),
  ])

  assert.match(shell, /h-dvh/)
  assert.match(shell, /overflow-hidden/)
  assert.match(shell, /data-application-body/)
  assert.match(shell, /data-primary-navigation-rail|PrimaryNavigationRail/)
  assert.match(shell, /data-main-workspace|MainWorkspaceHeader/)
  assert.match(shell, /<StatusBar \/>/)
  assert.match(scrollArea, /min-h-0/)
  assert.match(scrollArea, /overflow-y-auto/)
  assert.match(scrollArea, /data-app-scroll-container/)
  assert.match(styles, /body \{[\s\S]*overflow: clip/)
  assert.match(styles, /html \{[\s\S]*overflow: clip/)
})

test("integrated terminal workspace uses shell-owned sizing", async () => {
  const workspace = await source("components/terminals/terminal-workspace.tsx")

  assert.match(workspace, /min-h-0 min-w-0 flex-1/)
  assert.doesNotMatch(workspace, /calc\(100vh/)
  assert.doesNotMatch(workspace, /mode\?: "panel" \| "page"/)
})

test("the directory picker bounds long content to the dynamic viewport", async () => {
  const picker = await source("components/projects/directory-selector.tsx")

  assert.match(picker, /max-h-\[calc\(100dvh-2rem\)\]/)
  assert.match(picker, /overflow-y-auto/)
})

test("the application shell owns one shared tooltip interaction policy", async () => {
  const [layout, tooltip, rail, header, sidebar, status, terminal, logs] =
    await Promise.all([
      source("app/layout.tsx"),
      source("components/ui/tooltip.tsx"),
      source("components/app-shell/primary-navigation-rail.tsx"),
      source("components/app-shell/main-workspace-header.tsx"),
      source("components/projects/projects-contextual-sidebar.tsx"),
      source("components/app-shell/status-bar.tsx"),
      source("components/terminals/terminal-workspace.tsx"),
      source("components/services/service-logs-workspace.tsx"),
    ])

  assert.match(layout, /<TooltipProvider>/)
  assert.match(tooltip, /delayDuration = 500/)
  assert.match(tooltip, /skipDelayDuration = 300/)
  assert.match(tooltip, /disableHoverableContent = true/)
  assert.match(tooltip, /blockPointerOpen/)
  assert.match(tooltip, /allowPointerOpen/)
  assert.match(tooltip, /matches\(":focus-visible"\)/)
  for (const consumer of [rail, header, sidebar, status, terminal, logs]) {
    assert.doesNotMatch(consumer, /TooltipProvider/)
  }
})

test("the contextual sidebar is fixed, responsive, and avoids all-project runtime polling", async () => {
  const [shell, sidebar] = await Promise.all([
    source("components/app-shell/app-shell.tsx"),
    source("components/projects/projects-contextual-sidebar.tsx"),
  ])
  assert.match(shell, /lg:flex/)
  assert.match(shell, /data-projects-navigation-drawer/)
  assert.match(shell, /projectSidebarCollapsed/)
  assert.match(shell, /w-64 shrink-0/)
  assert.match(shell, /w-64 shrink-0 border-r/)
  assert.doesNotMatch(shell, /Resize projects sidebar|projectSidebarWidth/)
  assert.match(sidebar, /enabled: selected/)
  assert.doesNotMatch(sidebar, /refetchInterval:\s*[0-9]/)
})
