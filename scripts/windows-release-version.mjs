import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

const component = "(0|[1-9][0-9]{0,4})"
const releasePattern = new RegExp(
  `^${component}\\.${component}\\.${component}(?:-rc\\.([1-9][0-9]{0,4}))?$`
)

export function windowsReleaseVersion(version) {
  const match = releasePattern.exec(version)
  assert(
    match && match[0] === version,
    `Unsupported Windows release version: ${version}`
  )
  const core = match.slice(1, 4).map(Number)
  const candidate = match[4] === undefined ? null : Number(match[4])
  assert(
    core.every((part) => part <= 65535) &&
      (candidate === null || candidate < 65535),
    "Windows release version exceeds PE resource limits"
  )
  const numeric = [...core, candidate ?? 65535]
  return {
    version,
    numeric,
    fileVersion: numeric.join("."),
    prerelease: candidate !== null,
  }
}

export function compareWindowsReleaseVersions(left, right) {
  const a = windowsReleaseVersion(left).numeric
  const b = windowsReleaseVersion(right).numeric
  const index = a.findIndex((part, position) => part !== b[position])
  return index === -1 ? 0 : Math.sign(a[index] - b[index])
}

export function isStableWindowsReleaseBuild(version, env = process.env) {
  return (
    !windowsReleaseVersion(version).prerelease &&
    env.GITHUB_ACTIONS === "true" &&
    env.GITHUB_EVENT_NAME === "push" &&
    env.GITHUB_REF === "refs/heads/release"
  )
}

export function upgradeFixtureVersion(version) {
  const core = windowsReleaseVersion(version).numeric.slice(0, 3)
  const index = core.findLastIndex((part) => part < 65535)
  assert(index >= 0, "No newer Windows fixture version can be represented")
  return core
    .map((part, position) =>
      position < index ? part : position === index ? part + 1 : 0
    )
    .join(".")
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  assert.equal(process.argv[2], "upgrade-fixture")
  const { version } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url))
  )
  console.log(upgradeFixtureVersion(version))
}
