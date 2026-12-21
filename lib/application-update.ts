import { z } from "zod"

import { windowsReleaseVersion, compareWindowsReleaseVersions } from "../scripts/windows-release-version.mjs"

const repository = "razi-vayalkara/local-station"
const releasesUrl = `https://github.com/${repository}/releases`
const installerName = "LocalStation-Setup-x64.exe"

export const releaseFeedUrl = `https://api.github.com/repos/${repository}/releases/latest`

const releaseSchema = z.object({
  tag_name: z.string().startsWith("v"),
  draft: z.boolean(),
  prerelease: z.boolean(),
  assets: z.array(z.object({
    name: z.string(),
    state: z.string(),
    browser_download_url: z.string(),
  })),
})

export type ApplicationUpdate = {
  currentVersion: string
  version: string
  downloadUrl: string
  releaseUrl: string
}

export function findApplicationUpdate(payload: unknown, currentVersion: string): ApplicationUpdate | null {
  const release = releaseSchema.parse(payload)
  if (release.draft || release.prerelease) return null

  const version = release.tag_name.slice(1)
  if (windowsReleaseVersion(version).prerelease || compareWindowsReleaseVersions(version, currentVersion) <= 0) {
    return null
  }

  const downloadUrl = `${releasesUrl}/download/${release.tag_name}/${installerName}`
  const hasInstaller = release.assets.some((asset) => (
    asset.name === installerName && asset.state === "uploaded" && asset.browser_download_url === downloadUrl
  ))
  if (!hasInstaller) return null

  return { currentVersion, version, downloadUrl, releaseUrl: `${releasesUrl}/tag/${release.tag_name}` }
}
