import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { test, type TestContext } from "node:test"
import { createTemporaryProjectDirectory } from "./project-fixture.ts"
import { scanWorkspace } from "../../daemon/src/discovery/workspace-scanner.ts"

async function fixture(t: TestContext) {
  const root = await createTemporaryProjectDirectory("Gold Store 金 ")
  t.after(() => rm(root, { recursive: true, force: true }))
  async function file(relative: string, content = "") {
    const absolute = path.join(root, relative)
    await mkdir(path.dirname(absolute), { recursive: true })
    await writeFile(absolute, content)
  }
  return { root, file }
}

test("Gold Store groups nested manifests and ignores generated trees and junctions", async (t) => {
  const { root, file } = await fixture(t)
  for (const name of ["app", "backend", "admin"])
    await file(name + "/.git/objects/package.json")
  await file("app/pubspec.yaml")
  await file("backend/package.json", "{malformed")
  await file("admin/package.json")
  await file("documentation/README.md")
  for (const dir of [
    "coverage",
    "node_modules",
    "dist",
    ".next",
    ".venv",
    "target",
    ".gradle",
    ".dart_tool",
    ".turbo",
    ".cache",
  ])
    await file(dir + "/package.json")
  await symlink(root, path.join(root, "loop"), "junction")
  const result = await scanWorkspace({ rootPath: root })
  assert.equal(result.status, "complete")
  assert.equal(result.structure, "multi-repository")
  assert.equal(result.repositories.length, 3)
  assert.deepEqual(
    result.candidates.map((c) => c.directory),
    ["admin", "app", "backend", "documentation"]
  )
  assert.equal(result.candidates[3].documentation, true)
  for (const candidate of result.candidates.slice(0, 3))
    assert.equal(candidate.repository, path.join(root, candidate.directory))
})

test("a selected subtree inherits its enclosing repository until a nested Git file", async (t) => {
  const { root, file } = await fixture(t)
  await file(".git/HEAD")
  await file("apps/a/package.json")
  await file("apps/b/Cargo.toml")
  const rootPath = path.join(root, "apps")
  const mono = await scanWorkspace({ rootPath })
  assert.equal(mono.structure, "monorepo")
  assert.deepEqual(
    mono.candidates.map((c) => c.repository),
    [root, root]
  )
  await file("apps/b/.git", "gitdir: ../../private")
  const nested = await scanWorkspace({ rootPath })
  assert.equal(nested.repositories[1].marker, "file")
  assert.equal(nested.candidates[1].repository, path.join(rootPath, "b"))
})

test("real linked Git worktrees remain distinct without network access", async (t) => {
  const { root, file } = await fixture(t)
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      stdio: "pipe",
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        TEMP: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: path.join(root, "empty-config"),
      },
    })
  git("init", "--quiet", "--template=", "base")
  git(
    "-C",
    "base",
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "core.hooksPath=NUL",
    "commit",
    "--allow-empty",
    "--no-gpg-sign",
    "-m",
    "fixture"
  )
  git(
    "-C",
    "base",
    "-c",
    "core.hooksPath=NUL",
    "worktree",
    "add",
    "--detach",
    "../linked"
  )
  await file("base/go.mod")
  await file("linked/go.mod")
  const result = await scanWorkspace({ rootPath: root })
  assert.deepEqual(
    result.repositories.map((r) => r.marker),
    ["directory", "file"]
  )
  assert.equal(result.structure, "multi-repository")
})

test("zero depth retains the root, signals truncation and never descends", async (t) => {
  const { root, file } = await fixture(t)
  await file("package.json")
  await file("nested/api/manage.py")
  const result = await scanWorkspace({ rootPath: root, depth: 0 })
  assert.equal(result.status, "partial")
  assert.equal(result.warnings[0].code, "DEPTH_LIMIT")
  assert.deepEqual(
    result.candidates.map((c) => c.directory),
    ["."]
  )
  assert.equal(result.directories, 1)
})

test("cancellation releases capacity and broad trees stop at the candidate budget", async (t) => {
  const { root, file } = await fixture(t)
  for (let i = 0; i < 260; i++) await file(i + "/Makefile")
  const controller = new AbortController()
  const pending = scanWorkspace({ rootPath: root }, controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
  const result = await scanWorkspace({ rootPath: root })
  assert.equal(result.status, "partial")
  assert.equal(result.candidates.length, 256)
  assert.ok(result.warnings.some((w) => w.code === "CANDIDATE_LIMIT"))
})
