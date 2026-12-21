import assert from "node:assert/strict"
import { mkdtemp, rm, rmdir, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  bindRuntime,
  resolveCandidate,
  verifyPublicationEnvironment,
} from "../../scripts/windows-release-candidate.mjs"
import {
  publishDraft,
  sandboxDestination,
  stageDraft,
} from "../../scripts/windows-release-draft.mjs"
import { sha256 } from "../../scripts/windows-package-runtime.mjs"
import {
  compareWindowsReleaseVersions,
  isStableWindowsReleaseBuild,
  upgradeFixtureVersion,
  windowsReleaseVersion,
} from "../../scripts/windows-release-version.mjs"

const repository = "owner/dev-station"
const commit = (character) => character.repeat(40)
const digest = (character) => character.repeat(64)
const source = commit("a")
const main = commit("b")
const base = commit("c")
const tree = commit("d")
const runId = "8"
const attempt = "2"

test("Windows ordering preserves stable and release-candidate SemVer", () => {
  assert.equal(windowsReleaseVersion("0.1.0-rc.2").fileVersion, "0.1.0.2")
  assert.equal(windowsReleaseVersion("0.1.0").fileVersion, "0.1.0.65535")
  assert.equal(compareWindowsReleaseVersions("0.1.0-rc.2", "0.1.0-rc.10"), -1)
  assert.equal(compareWindowsReleaseVersions("0.1.0", "0.1.0-rc.65534"), 1)
  assert.equal(compareWindowsReleaseVersions("0.0.1", "0.1.0-rc.1"), -1)
  assert.equal(upgradeFixtureVersion("0.0.1"), "0.0.2")
  assert.equal(upgradeFixtureVersion("0.1.0"), "0.1.1")
  assert.equal(upgradeFixtureVersion("0.1.65535-rc.1"), "0.2.0")
  for (const version of [
    "01.0.0",
    "0.1.0-rc.0",
    "0.1.0-rc.65535",
    "0.1.65536",
    "0.1.0+foo",
  ])
    assert.throws(() => windowsReleaseVersion(version))
})

test("only stable release-push CI builds are eligible for public unsigned release metadata", () => {
  const releasePush = {
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/release",
  }
  assert.equal(isStableWindowsReleaseBuild("0.1.0", releasePush), true)
  assert.equal(isStableWindowsReleaseBuild("0.1.0-rc.1", releasePush), false)
  assert.equal(isStableWindowsReleaseBuild("0.1.0", {}), false)
  assert.equal(
    isStableWindowsReleaseBuild("0.1.0", {
      ...releasePush,
      GITHUB_EVENT_NAME: "pull_request",
    }),
    false
  )
  assert.equal(
    isStableWindowsReleaseBuild("0.1.0", {
      ...releasePush,
      GITHUB_REF: "refs/heads/main",
    }),
    false
  )
})

function candidateApi() {
  const get = new Map([
    ["/git/ref/heads/release", { object: { sha: source } }],
    [
      "/pulls/1",
      {
        base: { ref: "release", repo: { full_name: repository } },
        head: { ref: "main", sha: main, repo: { full_name: repository } },
        merged: true,
        merged_at: "2026-01-02T00:00:00Z",
        merge_commit_sha: source,
        user: { id: 10 },
      },
    ],
    [
      "/git/commits/" + source,
      { parents: [{ sha: base }, { sha: main }], tree: { sha: tree } },
    ],
    ["/git/commits/" + main, { tree: { sha: tree } }],
    ["/actions/workflows/ci.yml", { id: 12 }],
    [
      "/actions/runs/8",
      {
        run_attempt: 2,
        workflow_id: 12,
        path: ".github/workflows/ci.yml",
        event: "push",
        head_branch: "release",
        head_sha: source,
        repository: { full_name: repository },
        head_repository: { full_name: repository },
        status: "completed",
        conclusion: "success",
      },
    ],
    ["/compare/" + base + "..." + main, { status: "ahead" }],
    ["/compare/" + main + "...main", { status: "identical" }],
    ...["package.json", "package-lock.json"].map((file) => [
      "/contents/" + file + "?ref=" + source,
      {
        encoding: "base64",
        content: Buffer.from(
          JSON.stringify({
            version: "0.1.0",
            packages: { "": { version: "0.1.0" } },
          })
        ).toString("base64"),
      },
    ]),
  ])
  const pages = new Map([
    [
      "/pulls/1/reviews",
      [
        {
          state: "APPROVED",
          submitted_at: "2026-01-01T00:00:00Z",
          user: { id: 11 },
          commit_id: main,
          author_association: "COLLABORATOR",
        },
      ],
    ],
    [
      "/actions/runs/8/attempts/2/jobs",
      [
        "Select CI verification",
        "Windows verification",
        "Windows installer CI gate",
      ].map((name) => ({ name, conclusion: "success" })),
    ],
    [
      "/actions/runs/8/artifacts",
      ["installer-runtime-2", "release-runtime-evidence-2"].map((name, i) => ({
        name,
        id: 20 + i,
        workflow_run: { id: 8, head_sha: source },
        digest: "sha256:" + digest("e"),
      })),
    ],
  ])
  return {
    get,
    pages,
    api: {
      get: async (path) => get.get(path),
      pages: async (path) => pages.get(path),
    },
  }
}

test("release evidence binds a reviewed promotion and its exact successful CI attempt", async () => {
  const { api, get, pages } = candidateApi()
  const resolve = () => resolveCandidate(api, repository, source, "1", runId)
  const candidate = await resolve()
  const evidence = {
    runId,
    runAttempt: attempt,
    sourceSha: source,
    runtimeArtifactId: "20",
    runtimeArtifactSha256: digest("e"),
    archiveSha256: digest("a"),
    manifestSha256: digest("b"),
  }
  assert.equal(bindRuntime(candidate, evidence).archiveSha256, digest("a"))
  assert.throws(() => bindRuntime(candidate, { ...evidence, runAttempt: "1" }))
  const run = get.get("/actions/runs/8")
  run.head_branch = "main"
  await assert.rejects(resolve, /Ineligible release CI/)
  run.head_branch = "release"
  const review = pages.get("/pulls/1/reviews")[0]
  review.user.id = 10
  await assert.rejects(resolve, /No independent approval/)
  review.user.id = 11
  pages.get("/actions/runs/8/attempts/2/jobs")[2].conclusion = "skipped"
  await assert.rejects(resolve, /exact CI attempt/)
})

test("publication requires a protected main-only environment with independent reviewers", async () => {
  const review = {
    type: "required_reviewers",
    prevent_self_review: true,
    reviewers: [{ type: "User" }],
  }
  const api = {
    get: async () => ({
      protection_rules: [review],
      deployment_branch_policy: { custom_branch_policies: true },
    }),
    pages: async () => [{ name: "main", type: "branch" }],
  }
  await verifyPublicationEnvironment(api)
  review.prevent_self_review = false
  await assert.rejects(
    verifyPublicationEnvironment(api),
    /independent deployment reviewers/
  )
  review.prevent_self_review = true
  api.pages = async () => [{ name: "main", type: "tag" }]
  await assert.rejects(verifyPublicationEnvironment(api), /permit only main/)
})

function sandboxApi() {
  const tags = new Map()
  const objects = new Map()
  const assets = new Map()
  const releases = []
  let failNextUpload = true
  let patches = 0
  return {
    assets,
    releases,
    patches: () => patches,
    get: async (path) => {
      if (path.startsWith("/git/ref/tags/"))
        return tags.get(path.replace("/git/ref/", "refs/")) ?? null
      if (path.startsWith("/git/tags/")) return objects.get(path.slice(10))
      return releases[0]
    },
    pages: async (path) =>
      path === "/releases" ? [...releases] : [...assets.values()],
    change: async (method, path, data) => {
      if (path === "/git/tags") {
        const sha = commit("f")
        objects.set(sha, {
          ...data,
          object: { sha: data.object, type: data.type },
        })
        return { sha }
      }
      if (path === "/git/refs") {
        tags.set(data.ref, {
          ref: data.ref,
          object: { sha: data.sha, type: "tag" },
        })
        return
      }
      if (path === "/releases") {
        releases.push({ ...data, id: 1 })
        return releases[0]
      }
      if (method === "DELETE") {
        for (const [name, asset] of assets) {
          if (asset.id === Number(path.split("/").at(-1))) assets.delete(name)
        }
        return
      }
      assert.equal(method, "PATCH")
      patches++
      Object.assign(releases[0], data)
      return releases[0]
    },
    upload: async (_release, name, path) => {
      const id = assets.size + 1
      if (failNextUpload) {
        failNextUpload = false
        assets.set(name, { id, name, size: 0, state: "starter" })
        throw new Error("Interrupted upload")
      }
      assets.set(name, {
        id,
        name,
        size: (await stat(path)).size,
        state: "uploaded",
        digest: "sha256:" + (await sha256(path)),
      })
    },
  }
}

test("sandbox staging resumes approved bytes and rejects conflicting drafts, assets, and publication", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "devstation-release-test-"))
  const exe = "LocalStation-Setup-x64.exe"
  const metadata = "LocalStation-Setup-x64.build.json"
  context.after(async () => {
    await Promise.all(
      [exe, metadata, "SHA256SUMS.txt"].map((file) =>
        rm(join(directory, file), { force: true })
      )
    )
    await rmdir(directory)
  })
  const { api: sourceApi } = candidateApi()
  const candidate = await resolveCandidate(
    sourceApi,
    repository,
    source,
    "1",
    runId
  )
  await writeFile(join(directory, exe), "sandbox executable fixture")
  const hash = await sha256(join(directory, exe))
  await writeFile(
    join(directory, metadata),
    JSON.stringify({
      sourceCommit: source,
      version: candidate.version,
      runtimeBuildDirty: false,
      sandboxRelease: { ...candidate, manifestSha256: digest("a") },
      authenticode: { certificateSha256: digest("b") },
      signedRuntimeManifestSha256: digest("c"),
      inputManifestSha256: digest("a"),
      installer: {
        name: exe,
        bytes: (await stat(join(directory, exe))).size,
        sha256: hash,
      },
    })
  )
  await writeFile(
    join(directory, "SHA256SUMS.txt"),
    hash +
      "  " +
      exe +
      "\n" +
      (await sha256(join(directory, metadata))) +
      "  " +
      metadata +
      "\n"
  )

  const api = sandboxApi()
  assert.throws(() => sandboxDestination(repository, repository))
  assert.equal(
    sandboxDestination(repository, "owner/test-release-sandbox"),
    "owner/test-release-sandbox"
  )
  const stage = () => stageDraft(api, candidate, base, directory)
  await assert.rejects(stage, /Interrupted upload/)
  const draft = await stage()
  assert.deepEqual(await stage(), draft)
  assert.equal(api.releases.length, 1)
  const publish = (approval) =>
    publishDraft(api, candidate, base, String(draft.releaseId), approval)
  await assert.rejects(
    () => publish(digest("0")),
    /differs from the approved release/
  )
  const asset = api.assets.get(exe)
  asset.digest = "sha256:" + digest("0")
  await assert.rejects(
    () => publish(draft.approvalDigest),
    /Conflicting release asset/
  )
  asset.digest = "sha256:" + hash
  await publish(draft.approvalDigest)
  await publish(draft.approvalDigest)
  assert.equal(api.patches(), 1)
  assert.equal((await stage()).alreadyPublished, true)
})
