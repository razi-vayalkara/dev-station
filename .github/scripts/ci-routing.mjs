import { execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"

const documentation =
  /^(?:AGENTS\.md|README\.md|docs\/(?:[\w-]+\/)*[\w-]+\.md)$/
const frontend =
  /^(?:app\/globals\.css|components\/(?:ui|shared)\/[\w-]+\.tsx|lib\/app-shell\/sidebar-presentation\.ts|tests\/daemon\/(?:application-shell-layout|sidebar-presentation)\.test\.ts)$/
const discovery =
  /^(?:daemon\/src\/discovery\/detectors\/[\w-]+\.ts|tests\/daemon\/discovery\.test\.ts)$/
const sqlitePaths =
  /^(?:tests\/persistence\/sqlite\/|daemon\/src\/(?:app\.ts$|index\.ts$|config\/|lifecycle\/|services\/|routes\/|process\/)|windows\/(?:shared|launcher|installer\/helper)\/|prisma\/|lib\/(?:persistence|contracts)\/|package(?:-lock)?\.json$|prisma7[^/]*\.config\.ts$|\.github\/workflows\/(?:ci|sqlite-foundation)\.yml$|\.github\/scripts\/ci-routing\.mjs$|scripts\/(?:ci-postgresql\.mjs|package-windows\.mjs|windows-sqlite-maintenance\.mjs|windows-package-runtime\.mjs|invoke-installer-standard-user\.ps1)$)/

// Only regular file additions and edits can take a fast path. Deletions also
// cover renames that Git's similarity detection cannot recognize.
const regularChange =
  /^:(?:100644 100644 [\da-f]+ [\da-f]+ M|000000 100644 [\da-f]+ [\da-f]+ A)$/
const commit = /^[\da-f]{40}$/
const focusedProfiles = [
  "focused-frontend",
  "focused-discovery",
  "focused-frontend+discovery",
]

export function classifyChanges(...diffs) {
  const areas = new Set()
  let hasChanges = false
  for (const diff of diffs) {
    if (diff.length === 0) continue
    let fields
    try {
      fields = new TextDecoder("utf-8", { fatal: true })
        .decode(diff)
        .split("\0")
    } catch {
      return "full"
    }
    if (fields.pop() !== "" || fields.length % 2 !== 0) return "full"
    for (let index = 0; index < fields.length; index += 2) {
      const [status, path] = [fields[index], fields[index + 1]]
      hasChanges = true
      if (!regularChange.test(status) || /[\r\n]/.test(path)) return "full"
      if (frontend.test(path)) areas.add("frontend")
      else if (discovery.test(path)) areas.add("discovery")
      else if (!documentation.test(path)) return "full"
    }
  }
  if (!hasChanges) return "full"
  if (areas.size === 0) return "docs"
  return `focused-${["frontend", "discovery"].filter((area) => areas.has(area)).join("+")}`
}

export function classifyPullRequest({ cwd, base, head, merge }) {
  if (
    ![base, head, merge].every(
      (sha) => typeof sha === "string" && commit.test(sha)
    )
  ) {
    throw new Error("Missing or invalid pull request commit identities")
  }
  const git = (...args) =>
    execFileSync("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 })
  if (
    git("rev-parse", "HEAD").toString().trim() !== merge ||
    git("rev-list", "--parents", "-n", "1", merge).toString().trim() !==
      `${merge} ${base} ${head}`
  ) {
    throw new Error(
      "Checkout does not match the pull request merge commit and its event parents"
    )
  }
  const diff = (...range) =>
    git(
      "diff",
      "--raw",
      "-z",
      "--find-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-relative",
      "--ignore-submodules=none",
      ...range,
      "--"
    )
  const changes = [diff(`${base}...${head}`), diff(base, merge)]
  const profile = classifyChanges(...changes)
  if (profile === "docs")
    git("diff", "--check", "--no-ext-diff", base, merge, "--")
  return { profile, sqlite: requiresSqlite(...changes) }
}

export function requiresSqlite(...diffs) {
  return diffs.some((diff) => {
    try {
      return new TextDecoder("utf-8", { fatal: true })
        .decode(diff)
        .split("\0")
        .some((field) => sqlitePaths.test(field))
    } catch {
      return true
    }
  })
}

export function verifyGate(event, needs) {
  const profile = needs?.routing?.outputs?.profile
  const sqlite = needs?.routing?.outputs?.sqlite
  const focused = focusedProfiles.includes(profile)
  const full = profile === "full"
  if (
    event === "pull_request"
      ? !(full || focused || profile === "docs")
      : event !== "push" || !full
  ) {
    throw new Error("Missing or unsupported CI routing decision for this event")
  }
  if (
    (sqlite !== "true" && sqlite !== "false") ||
    (sqlite === "true" && !full) ||
    (event === "push" && sqlite !== "true")
  ) {
    throw new Error("Missing or inconsistent SQLite routing decision")
  }
  const required = {
    routing: true,
    focused,
    windows: full,
    installer_upgrade_runtime: full,
    installer_preflight: full,
    installer_build: full,
    installer_verification: full,
    installer_diagnostics: full && event === "pull_request",
    sqlite_foundation: sqlite === "true",
  }
  for (const [job, shouldRun] of Object.entries(required)) {
    const expected = shouldRun ? "success" : "skipped"
    const actual = needs[job]?.result
    if (actual !== expected)
      throw new Error(
        `${job}: expected ${expected}, got ${actual ?? "missing"}`
      )
  }
  for (const job of Object.keys(needs)) {
    if (!Object.hasOwn(required, job))
      throw new Error(`Unclassified gate dependency: ${job}`)
  }
  if (focused) {
    for (const area of ["frontend", "discovery"]) {
      const expected = profile.includes(area) ? "success" : "skipped"
      const actual = needs.focused.outputs?.[area]
      if (actual !== expected)
        throw new Error(
          `focused ${area}: expected ${expected}, got ${actual ?? "missing"}`
        )
    }
  }
}

if (import.meta.main) {
  const {
    GITHUB_EVENT_NAME,
    GITHUB_OUTPUT,
    GITHUB_SHA,
    PR_BASE_SHA,
    PR_HEAD_SHA,
    CI_NEEDS,
  } = process.env
  const [command] = process.argv.slice(2)
  if (command === "route") {
    const { profile, sqlite } = classifyPullRequest({
      base: PR_BASE_SHA,
      head: PR_HEAD_SHA,
      merge: GITHUB_SHA,
    })
    appendFileSync(GITHUB_OUTPUT, `profile=${profile}\nsqlite=${sqlite}\n`)
    console.log(`CI profile ${profile}`)
  } else if (command === "gate") {
    verifyGate(GITHUB_EVENT_NAME, JSON.parse(CI_NEEDS))
  } else {
    throw new Error("Expected route or gate")
  }
}
