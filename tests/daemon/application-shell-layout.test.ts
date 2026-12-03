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
  assert.match(scrollArea, /min-h-0/)
  assert.match(scrollArea, /overflow-y-auto/)
  assert.match(scrollArea, /data-app-scroll-container/)
  assert.match(styles, /body \{[\s\S]*overflow: clip/)
  assert.match(styles, /html \{[\s\S]*overflow: clip/)
})

test("terminal workspace uses the shell height instead of viewport arithmetic", async () => {
  const [page, workspace] = await Promise.all([
    source("app/terminal/page.tsx"),
    source("components/terminals/terminal-workspace.tsx"),
  ])

  assert.match(page, /h-full min-h-0/)
  assert.match(workspace, /compact \? "h-full" : "flex-1"/)
  assert.doesNotMatch(workspace, /calc\(100vh/)
})

test("the directory picker bounds long content to the dynamic viewport", async () => {
  const picker = await source("components/projects/directory-selector.tsx")

  assert.match(picker, /max-h-\[calc\(100dvh-2rem\)\]/)
  assert.match(picker, /overflow-y-auto/)
})
