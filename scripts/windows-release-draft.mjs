import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { appendFile, readFile, readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  commitPattern,
  digestPattern,
  githubClient,
  idPattern,
} from "./windows-release-github.mjs"
import { sha256 } from "./windows-package-runtime.mjs"
import {
  compareWindowsReleaseVersions,
  windowsReleaseVersion,
} from "./windows-release-version.mjs"

const installer = "LocalStation-Setup-x64.exe"
const metadata = "LocalStation-Setup-x64.build.json"
const checksums = "SHA256SUMS.txt"
const assetNames = [installer, metadata, checksums]

export function sandboxDestination(source, destination) {
  assert.match(
    destination ?? "",
    /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+-release-sandbox$/i
  )
  assert.notEqual(destination.toLowerCase(), source.toLowerCase())
  assert.notEqual(destination.toLowerCase(), "razi-vayalkara/dev-station")
  assert.notEqual(destination.toLowerCase(), "razi-vayalkara/local-station")
  return destination
}

export async function assetInventory(directory, candidate) {
  assert.deepEqual((await readdir(directory)).sort(), [...assetNames].sort())
  const entries = await Promise.all(
    assetNames.map(async (name) => {
      const path = join(directory, name)
      const file = await stat(path)
      assert(file.isFile() && file.size > 0)
      return { name, size: file.size, sha256: await sha256(path) }
    })
  )
  const [exe, build] = entries
  const manifest = JSON.parse(await readFile(join(directory, metadata), "utf8"))
  assert.equal(manifest.sourceCommit, candidate.sourceSha)
  assert.equal(manifest.version, candidate.version)
  assert.equal(manifest.runtimeBuildDirty, false)
  assert.equal(
    manifest.inputManifestSha256,
    manifest.sandboxRelease.manifestSha256
  )
  for (const [key, value] of Object.entries(candidate))
    assert.deepEqual(manifest.sandboxRelease[key], value)
  assert.match(manifest.authenticode.certificateSha256, digestPattern)
  assert.match(manifest.signedRuntimeManifestSha256, digestPattern)
  assert.deepEqual(manifest.installer, {
    name: exe.name,
    bytes: exe.size,
    sha256: exe.sha256,
  })
  assert.equal(
    (await readFile(join(directory, checksums), "utf8")).replaceAll(
      "\r\n",
      "\n"
    ),
    exe.sha256 + "  " + installer + "\n" + build.sha256 + "  " + metadata + "\n"
  )
  return entries
}

function tagFor(candidate) {
  return "sandbox-v" + windowsReleaseVersion(candidate.version).version
}

function draftBody(candidate, anchor, assets) {
  const provenance = { candidate, anchor, assets }
  return [
    "Local Station Windows x64 sandbox build. Windows 11 build 26100 or later and supported Chrome Stable.",
    "Source: " + candidate.sourceRepository + "@" + candidate.sourceSha,
    "Promotion PR: #" +
      candidate.promotionPr +
      " | Release CI: " +
      candidate.runId +
      " / " +
      candidate.runAttempt,
    "Do not install sandbox-signed binaries on production machines.",
    "",
    "<!-- devstation-release " + JSON.stringify(provenance) + " -->",
  ].join("\n")
}

function bodyDigest(body) {
  return createHash("sha256").update(body).digest("hex")
}

async function tagState(api, tag, anchor, candidate, create) {
  const path = "/git/ref/tags/" + tag
  const message =
    "Local Station sandbox release " +
    tag +
    "\n\nSource: " +
    candidate.sourceRepository +
    "@" +
    candidate.sourceSha
  const current = await api.get(path, { optional: true })
  if (!current && create) {
    const object = await api.change("POST", "/git/tags", {
      tag,
      message,
      object: anchor,
      type: "commit",
    })
    await api.change("POST", "/git/refs", {
      ref: "refs/tags/" + tag,
      sha: object.sha,
    })
  }
  const ref = current ?? (await api.get(path))
  assert.equal(ref.ref, "refs/tags/" + tag)
  assert.equal(ref.object.type, "tag")
  const object = await api.get("/git/tags/" + ref.object.sha)
  assert.equal(object.tag, tag)
  assert.equal(object.message.trimEnd(), message, "Sandbox tag source conflict")
  assert.deepEqual(
    [object.object.type, object.object.sha],
    ["commit", anchor],
    "Sandbox tag conflict"
  )
}

function matchingReleases(releases, candidate) {
  const tag = tagFor(candidate)
  const matching = releases.filter((release) => release.tag_name === tag)
  if (!matching.some((release) => !release.draft)) {
    for (const release of releases) {
      if (
        release.draft ||
        release.prerelease ||
        !release.tag_name.startsWith("sandbox-v")
      )
        continue
      assert(
        compareWindowsReleaseVersions(
          candidate.version,
          release.tag_name.slice(9)
        ) > 0,
        "The candidate is older than the published stable release"
      )
    }
  }
  return matching
}

function checkAssets(
  assets,
  desired,
  { complete = false, draft = false } = {}
) {
  const found = new Map()
  for (const asset of assets) {
    const target = desired.find(({ name }) => name === asset.name)
    assert(
      target && !found.has(asset.name),
      "Unexpected or duplicate release asset: " + asset.name
    )
    const starter =
      draft && !complete && asset.state === "starter" && asset.size === 0
    assert(
      starter ||
        (asset.state === "uploaded" &&
          asset.size === target.size &&
          asset.digest === "sha256:" + target.sha256),
      "Conflicting release asset: " + asset.name
    )
    found.set(asset.name, asset)
  }
  if (complete)
    assert.equal(found.size, desired.length, "Incomplete release draft")
  return found
}

export async function stageDraft(api, candidate, anchor, directory) {
  assert.match(anchor, commitPattern)
  const assets = await assetInventory(directory, candidate)
  const tag = tagFor(candidate)
  const title = "Local Station sandbox " + tag
  const body = draftBody(candidate, anchor, assets)
  const matching = matchingReleases(await api.pages("/releases"), candidate)
  assert(matching.length <= 1, "Multiple releases for " + tag)
  if (matching[0])
    assert.equal(matching[0].body, body, "Existing release provenance differs")
  await tagState(api, tag, anchor, candidate, !matching.length)
  const draft =
    matching[0] ??
    (await api.change("POST", "/releases", {
      tag_name: tag,
      target_commitish: anchor,
      name: title,
      body,
      draft: true,
      prerelease: windowsReleaseVersion(candidate.version).prerelease,
      make_latest: "false",
    }))
  assert.equal(draft.tag_name, tag)
  const path = "/releases/" + draft.id + "/assets"
  const found = checkAssets(await api.pages(path), assets, {
    complete: !draft.draft,
    draft: draft.draft,
  })
  if (draft.draft) {
    for (const { name } of assets) {
      const existing = found.get(name)
      if (existing?.state === "uploaded") continue
      if (existing)
        await api.change("DELETE", "/releases/assets/" + existing.id)
      await api.upload(draft.id, name, join(directory, name))
    }
    checkAssets(await api.pages(path), assets, { complete: true })
  }
  return {
    releaseId: draft.id,
    approvalDigest: bodyDigest(body),
    alreadyPublished: !draft.draft,
  }
}

export async function publishDraft(
  api,
  candidate,
  anchor,
  releaseId,
  approvalDigest
) {
  assert.match(releaseId, idPattern)
  assert.match(anchor, commitPattern)
  assert.match(approvalDigest, digestPattern)
  const tag = tagFor(candidate)
  const path = "/releases/" + releaseId
  const release = await api.get(path)
  assert.equal(release.tag_name, tag)
  assert.equal(
    bodyDigest(release.body),
    approvalDigest,
    "Draft differs from the approved release"
  )
  const record = /\n<!-- devstation-release (.+) -->$/.exec(release.body)
  assert(record, "Missing draft provenance")
  const provenance = JSON.parse(record[1])
  assert.deepEqual(provenance.candidate, candidate)
  assert.equal(provenance.anchor, anchor)
  assert.deepEqual(
    provenance.assets.map(({ name }) => name),
    assetNames
  )
  for (const asset of provenance.assets) {
    assert(Number.isSafeInteger(asset.size) && asset.size > 0)
    assert.match(asset.sha256, digestPattern)
  }
  assert.equal(release.body, draftBody(candidate, anchor, provenance.assets))
  const expectedPreview = windowsReleaseVersion(candidate.version).prerelease
  assert.equal(release.prerelease, expectedPreview)
  const matching = matchingReleases(await api.pages("/releases"), candidate)
  assert.deepEqual(
    matching.map(({ id }) => id),
    [release.id],
    "Release is not unique"
  )
  await tagState(api, tag, anchor, candidate, false)
  checkAssets(await api.pages(path + "/assets"), provenance.assets, {
    complete: true,
  })
  if (!release.draft) return release
  const published = await api.change("PATCH", path, {
    draft: false,
    prerelease: expectedPreview,
    make_latest: expectedPreview ? "false" : "true",
  })
  assert.equal(published.draft, false)
  return published
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [mode, evidence, directory] = process.argv.slice(2)
  const candidate = JSON.parse(await readFile(evidence, "utf8"))
  const env = process.env
  const destination = sandboxDestination(
    env.GITHUB_REPOSITORY,
    env.SANDBOX_REPOSITORY
  )
  const api = githubClient(env.SANDBOX_TOKEN, destination)
  if (mode === "stage") {
    const result = await stageDraft(
      api,
      candidate,
      env.SANDBOX_TAG_ANCHOR,
      directory
    )
    await appendFile(
      env.GITHUB_STEP_SUMMARY,
      [
        "### Windows sandbox release",
        "",
        "Repository: " + destination,
        "",
        "Draft ID: " + result.releaseId,
        "",
        "Approval digest: " + result.approvalDigest,
        "",
      ].join("\n")
    )
  } else {
    assert.equal(mode, "publish")
    assert.equal(
      env.SANDBOX_PUBLICATION_ENABLED,
      "true",
      "Sandbox publication is disabled"
    )
    const release = await publishDraft(
      api,
      candidate,
      env.SANDBOX_TAG_ANCHOR,
      env.SANDBOX_DRAFT_ID,
      env.SANDBOX_APPROVAL_SHA256
    )
    console.log("Sandbox release " + release.id + " verified as published")
  }
}
