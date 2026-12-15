import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import {
  classifyChanges,
  classifyPullRequest,
  verifyGate,
} from "../../.github/scripts/ci-routing.mjs"

const raw = (...paths) =>
  Buffer.from(paths.map((path) => `:100644 100644 ab cd M\0${path}\0`).join(""))

test("routes recognized documentation and combines affected implementation areas", () => {
  assert.equal(classifyChanges(raw("AGENTS.md", "docs/prs/Plan.md")), "docs")
  assert.equal(
    classifyChanges(Buffer.from(":000000 100644 00 cd A\0docs/NEW.md\0")),
    "docs"
  )
  assert.equal(
    classifyChanges(raw("docs/Plan.md", "components/ui/button.tsx")),
    "focused-frontend"
  )
  assert.equal(
    classifyChanges(raw("daemon/src/discovery/detectors/node.ts")),
    "focused-discovery"
  )
  assert.equal(
    classifyChanges(
      raw("app/globals.css"),
      raw("tests/daemon/discovery.test.ts", "README.md")
    ),
    "focused-frontend+discovery"
  )
})

test("sends mixed, unknown, shared and security-sensitive changes to full verification", () => {
  for (const path of [
    "docs/draft.yml",
    "unknown.md",
    "package-lock.json",
    "lib/contracts/discovery.ts",
    ".github/workflows/ci.yml",
    ".github/scripts/ci-routing.mjs",
    "windows/launcher/Launcher.cs",
    "daemon/src/discovery/manifest-reader.ts",
    "daemon/src/middleware/security.ts",
    "lib/persistence/environment-crypto.ts",
    "prisma/schema.prisma",
    "app/api/new/route.ts",
  ]) {
    assert.equal(
      classifyChanges(raw("docs/Plan.md", "app/globals.css", path)),
      "full",
      path
    )
  }
  for (const diff of [
    Buffer.alloc(0),
    Buffer.from(":100644 100644 ab ab R100\0docs/old.md\0docs/new.md\0"),
    Buffer.from(
      ":100644 000000 ab 00 D\0docs/old.md\0:000000 100644 00 cd A\0docs/new.md\0"
    ),
    Buffer.from(":000000 120000 00 cd A\0docs/link.md\0"),
    Buffer.from(":100644 100644 ab cd M\0docs/Plan.md"),
    raw("docs/Plan.md\n"),
  ]) {
    assert.equal(classifyChanges(diff), "full")
  }
})

test("uses the exact event commits and considers changes hidden by the base", (context) => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-routing-test-"))
  context.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim()
  const write = (path, data) => {
    const file = join(cwd, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, data)
    git("add", "--", path)
  }
  git("init", "-b", "main")
  git("config", "user.name", "CI Routing Test")
  git("config", "user.email", "test@example.invalid")
  git("config", "commit.gpgsign", "false")
  write("docs/Plan.md", "original\n")
  git("commit", "-m", "base")
  const base = git("rev-parse", "HEAD")
  git("switch", "-c", "docs")
  write("docs/Plan.md", "updated\n")
  git("commit", "-m", "docs")
  const docsHead = git("rev-parse", "HEAD")
  git("switch", "main")
  git("merge", "--no-ff", "docs", "-m", "test merge")
  const docsMerge = git("rev-parse", "HEAD")
  assert.deepEqual(
    classifyPullRequest({ cwd, base, head: docsHead, merge: docsMerge }),
    { profile: "docs", sqlite: false }
  )
  assert.throws(
    () =>
      classifyPullRequest({
        cwd,
        base: docsHead,
        head: base,
        merge: docsMerge,
      }),
    /event parents/
  )
  assert.throws(
    () => classifyPullRequest({ cwd, base, head: "--help", merge: docsMerge }),
    /invalid pull request/
  )

  git("switch", "-c", "mixed", base)
  write("package-lock.json", "{}\n")
  write("docs/Plan.md", "updated\n")
  git("commit", "-m", "docs and shared dependency")
  const head = git("rev-parse", "HEAD")
  git("switch", "main")
  write("package-lock.json", "{}\n")
  git("commit", "-m", "same dependency on base")
  const updatedBase = git("rev-parse", "HEAD")
  git("merge", "--no-ff", "mixed", "-m", "test merge with updated base")
  const merge = git("rev-parse", "HEAD")
  assert.equal(git("diff", "--name-only", updatedBase, merge), "")
  assert.deepEqual(
    classifyPullRequest({ cwd, base: updatedBase, head, merge }),
    { profile: "full", sqlite: true }
  )
})

const fullJobs = [
  "windows",
  "installer_upgrade_runtime",
  "installer_preflight",
  "installer_build",
  "installer_verification",
]

function results(profile, event = "pull_request", sqlite = event === "push") {
  return {
    routing: {
      result: "success",
      outputs: { profile, sqlite: String(sqlite) },
    },
    sqlite_foundation: { result: sqlite ? "success" : "skipped" },
    focused: {
      result: profile.startsWith("focused-") ? "success" : "skipped",
      outputs: Object.fromEntries(
        ["frontend", "discovery"].map((area) => [
          area,
          profile.includes(area) ? "success" : "skipped",
        ])
      ),
    },
    ...Object.fromEntries(
      fullJobs.map((job) => [
        job,
        { result: profile === "full" ? "success" : "skipped" },
      ])
    ),
    installer_diagnostics: {
      result:
        profile === "full" && event === "pull_request" ? "success" : "skipped",
    },
  }
}

test("accepts only the expected jobs for docs, focused, full and push coverage", () => {
  for (const profile of [
    "docs",
    "focused-frontend",
    "focused-discovery",
    "focused-frontend+discovery",
    "full",
  ]) {
    assert.doesNotThrow(() => verifyGate("pull_request", results(profile)))
  }
  assert.doesNotThrow(() => verifyGate("push", results("full", "push")))
  assert.throws(
    () => verifyGate("push", results("docs", "push")),
    /unsupported CI routing/
  )
  assert.throws(
    () => verifyGate("pull_request", results("focused-other")),
    /unsupported CI routing/
  )
})

test("rejects missing, failed, cancelled and unexpectedly skipped jobs", () => {
  for (const [profile, jobs] of [
    ["docs", ["routing"]],
    ["focused-frontend+discovery", ["focused"]],
    ["full", [...fullJobs, "installer_diagnostics"]],
  ]) {
    for (const job of jobs) {
      for (const result of [undefined, "failure", "cancelled", "skipped"]) {
        const needs = results(profile)
        if (result === undefined) delete needs[job]
        else needs[job].result = result
        assert.throws(
          () => verifyGate("pull_request", needs),
          job === "routing" ? /routing/ : new RegExp(job)
        )
      }
    }
  }
  const needs = results("docs")
  needs.windows.result = "success"
  assert.throws(
    () => verifyGate("pull_request", needs),
    /windows: expected skipped/
  )

  const mixed = results("focused-frontend+discovery")
  mixed.focused.outputs.discovery = "skipped"
  assert.throws(
    () => verifyGate("pull_request", mixed),
    /focused discovery: expected success/
  )
  delete mixed.focused.outputs.discovery
  assert.throws(
    () => verifyGate("pull_request", mixed),
    /focused discovery: expected success, got missing/
  )
})

test("requires SQLite qualification for applicable full reviews and all pushes", () => {
  for (const event of ["pull_request", "push"]) {
    assert.doesNotThrow(() => verifyGate(event, results("full", event, true)))
    for (const outcome of [undefined, "failure", "cancelled", "skipped"]) {
      const needs = results("full", event, true)
      if (outcome === undefined) delete needs.sqlite_foundation
      else needs.sqlite_foundation.result = outcome
      assert.throws(
        () => verifyGate(event, needs),
        /sqlite_foundation: expected success/
      )
    }
  }
  assert.throws(
    () => verifyGate("pull_request", results("docs", "pull_request", true)),
    /inconsistent SQLite routing/
  )
  assert.throws(
    () => verifyGate("push", results("full", "push", false)),
    /inconsistent SQLite routing/
  )
})
