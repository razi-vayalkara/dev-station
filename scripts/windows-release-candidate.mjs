import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import { execFileSync } from "node:child_process"
import { appendFile, readFile, writeFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import {
  commitPattern,
  digestPattern,
  githubClient,
  idPattern,
} from "./windows-release-github.mjs"
import { windowsReleaseVersion } from "./windows-release-version.mjs"

function promotionBranches(pr, repository) {
  assert.equal(pr.base.repo.full_name, repository)
  assert.equal(pr.head.repo?.full_name, repository)
  assert.equal(pr.base.ref, "release")
  assert.equal(pr.head.ref, "main")
}

function promotionTree(merge, base, head, mainTree) {
  assert.deepEqual(
    merge.parents.map(({ sha }) => sha),
    [base, head],
    "Unexpected promotion parents"
  )
  assert.equal(
    merge.tree.sha,
    mainTree,
    "Promotion tree differs from reviewed main"
  )
}

function reviewedHead(pr, reviews) {
  const mergedAt = Date.parse(pr.merged_at)
  assert(Number.isFinite(mergedAt), "Missing promotion merge time")
  const decisions = new Map()
  for (const review of reviews) {
    if (
      Date.parse(review.submitted_at) <= mergedAt &&
      ["OWNER", "MEMBER", "COLLABORATOR"].includes(review.author_association) &&
      ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)
    )
      decisions.set(review.user.id, review)
  }
  assert(
    [...decisions.values()].some(
      (review) =>
        review.state === "APPROVED" &&
        review.user.id !== pr.user.id &&
        review.commit_id === pr.head.sha
    ),
    "No independent approval of the exact promotion head"
  )
  assert(
    ![...decisions.values()].some(({ state }) => state === "CHANGES_REQUESTED"),
    "Promotion has unresolved requested changes"
  )
}

function packageVersion(metadata, lock) {
  const { version } = JSON.parse(metadata)
  const lockfile = JSON.parse(lock)
  assert.equal(lockfile.version, version)
  assert.equal(lockfile.packages[""].version, version)
  return windowsReleaseVersion(version).version
}

export async function validatePullRequest() {
  const event = JSON.parse(
    await readFile(process.env.GITHUB_EVENT_PATH, "utf8")
  )
  const pr = event.pull_request
  promotionBranches(pr, process.env.GITHUB_REPOSITORY)
  const mergeSha = process.env.GITHUB_SHA
  for (const sha of [mergeSha, pr.head.sha, pr.base.sha])
    assert.match(sha, commitPattern)
  const git = (...args) =>
    execFileSync("git", args, { encoding: "utf8" }).trim()
  const [tree, ...parents] = git(
    "show",
    "-s",
    "--format=%T %P",
    mergeSha
  ).split(" ")
  promotionTree(
    { tree: { sha: tree }, parents: parents.map((sha) => ({ sha })) },
    pr.base.sha,
    pr.head.sha,
    git("rev-parse", pr.head.sha + "^{tree}")
  )
  const ancestor = (sha) => {
    try {
      git("merge-base", "--is-ancestor", sha, pr.head.sha)
      return true
    } catch (error) {
      if (error.status !== 1) throw error
      return false
    }
  }
  assert(
    ancestor(pr.base.sha) || ancestor(git("rev-parse", pr.base.sha + "^2")),
    "Main must descend from the last promoted main commit"
  )
  console.log(
    "Promotion candidate " +
      packageVersion(
        git("show", pr.head.sha + ":package.json"),
        git("show", pr.head.sha + ":package-lock.json")
      )
  )
}

export async function resolveCandidate(
  api,
  repository,
  sourceSha,
  promotionPr,
  ciRun
) {
  assert.match(sourceSha ?? "", commitPattern)
  for (const id of [promotionPr, ciRun]) assert.match(id ?? "", idPattern)
  const [branch, pr, merge, ciWorkflow, run] = await Promise.all([
    api.get("/git/ref/heads/release"),
    api.get("/pulls/" + promotionPr),
    api.get("/git/commits/" + sourceSha),
    api.get("/actions/workflows/ci.yml"),
    api.get("/actions/runs/" + ciRun),
  ])
  promotionBranches(pr, repository)
  assert.equal(
    branch.object.sha,
    sourceSha,
    "Promotion is no longer the release tip"
  )
  assert(
    pr.merged && pr.merge_commit_sha === sourceSha,
    "Commit is not the selected merged promotion"
  )
  // GitHub returns the current base branch SHA in PR metadata. Use the immutable merge parent.
  const base = merge.parents[0].sha
  const head = pr.head.sha
  assert.match(base, commitPattern)
  assert.match(head, commitPattern)

  const [
    main,
    reviews,
    ancestry,
    currentMain,
    jobs,
    inventory,
    metadata,
    lock,
  ] = await Promise.all([
    api.get("/git/commits/" + head),
    api.pages("/pulls/" + promotionPr + "/reviews"),
    api.get("/compare/" + base + "..." + head),
    api.get("/compare/" + head + "...main"),
    api.pages(
      "/actions/runs/" + ciRun + "/attempts/" + run.run_attempt + "/jobs",
      "jobs"
    ),
    api.pages("/actions/runs/" + ciRun + "/artifacts", "artifacts"),
    api.get("/contents/package.json?ref=" + sourceSha),
    api.get("/contents/package-lock.json?ref=" + sourceSha),
  ])
  promotionTree(merge, base, head, main.tree.sha)
  reviewedHead(pr, reviews)
  assert(
    ["ahead", "identical"].includes(currentMain.status),
    "Approved head is outside main history"
  )
  if (ancestry.status !== "ahead") {
    const prior = await api.get("/git/commits/" + base)
    assert.equal(prior.parents.length, 2)
    const continuation = await api.get(
      "/compare/" + prior.parents[1].sha + "..." + head
    )
    assert.equal(
      continuation.status,
      "ahead",
      "Promotion must advance the prior approved main head"
    )
  }

  const runAttempt = String(run.run_attempt)
  assert.match(runAttempt, idPattern)
  assert(
    run.workflow_id === ciWorkflow.id &&
      run.path === ".github/workflows/ci.yml" &&
      run.event === "push" &&
      run.head_branch === "release" &&
      run.head_sha === sourceSha &&
      run.repository.full_name === repository &&
      run.head_repository.full_name === repository &&
      run.status === "completed" &&
      run.conclusion === "success",
    "Ineligible release CI run"
  )
  for (const name of [
    "Select CI verification",
    "Windows verification",
    "Windows installer CI gate",
  ]) {
    const matches = jobs.filter((job) => job.name === name)
    assert(
      matches.length === 1 && matches[0].conclusion === "success",
      "The exact CI attempt must pass " +
        name +
        ". Rerun all jobs if necessary."
    )
  }

  const artifact = (name) => {
    const matches = inventory.filter((item) => item.name === name)
    assert(
      matches.length === 1 && !matches[0].expired,
      "Missing or expired " + name
    )
    const id = String(matches[0].id)
    const sha256 = matches[0].digest?.replace(/^sha256:/, "") ?? ""
    assert.match(id, idPattern)
    assert.match(sha256, digestPattern)
    assert.equal(String(matches[0].workflow_run?.id), ciRun)
    assert.equal(matches[0].workflow_run.head_sha, sourceSha)
    return { id, sha256 }
  }
  const file = (value) => {
    assert.equal(value.encoding, "base64")
    return Buffer.from(value.content, "base64").toString("utf8")
  }
  return {
    sourceRepository: repository,
    sourceSha,
    mainSha: head,
    promotionPr,
    version: packageVersion(file(metadata), file(lock)),
    runId: ciRun,
    runAttempt,
    runtime: artifact("installer-runtime-" + runAttempt),
    evidence: artifact("release-runtime-evidence-" + runAttempt),
  }
}

export function bindRuntime(candidate, evidence) {
  for (const key of ["sourceSha", "runId", "runAttempt"])
    assert.equal(evidence[key], candidate[key])
  assert.equal(evidence.runtimeArtifactId, candidate.runtime.id)
  assert.equal(evidence.runtimeArtifactSha256, candidate.runtime.sha256)
  assert.match(evidence.archiveSha256, digestPattern)
  assert.match(evidence.manifestSha256, digestPattern)
  return {
    ...candidate,
    archiveSha256: evidence.archiveSha256,
    manifestSha256: evidence.manifestSha256,
  }
}

export async function verifyPublicationEnvironment(api) {
  const path = "/environments/windows-release-sandbox-publication"
  const [environment, policies] = await Promise.all([
    api.get(path),
    api.pages(path + "/deployment-branch-policies", "branch_policies"),
  ])
  const review = environment.protection_rules.find(
    ({ type }) => type === "required_reviewers"
  )
  assert(
    review?.prevent_self_review && review.reviewers.length > 0,
    "Publication requires independent deployment reviewers"
  )
  assert.equal(
    environment.deployment_branch_policy?.custom_branch_policies,
    true
  )
  assert.deepEqual(
    policies.map(({ name, type }) => [name, type]),
    [["main", "branch"]],
    "Publication environment must permit only main"
  )
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [mode, first, second] = process.argv.slice(2)
  const env = process.env
  if (mode === "pull-request") await validatePullRequest()
  else if (mode === "publication-policy")
    await verifyPublicationEnvironment(
      githubClient(env.GH_TOKEN, env.GITHUB_REPOSITORY)
    )
  else if (mode === "resolve") {
    const candidate = await resolveCandidate(
      githubClient(env.GH_TOKEN, env.GITHUB_REPOSITORY),
      env.GITHUB_REPOSITORY,
      env.PROMOTED_SHA,
      env.PROMOTION_PR,
      env.CI_RUN
    )
    await writeFile(first, JSON.stringify(candidate))
    await appendFile(
      env.GITHUB_OUTPUT,
      "runtime=" +
        candidate.runtime.id +
        "\nevidence=" +
        candidate.evidence.id +
        "\n"
    )
  } else {
    assert.equal(mode, "bind")
    const candidate = bindRuntime(
      JSON.parse(await readFile(first, "utf8")),
      JSON.parse(await readFile(second, "utf8"))
    )
    await writeFile(first, JSON.stringify(candidate))
    await appendFile(
      env.GITHUB_OUTPUT,
      "archive-sha256=" +
        candidate.archiveSha256 +
        "\nmanifest-sha256=" +
        candidate.manifestSha256 +
        "\n"
    )
  }
}
