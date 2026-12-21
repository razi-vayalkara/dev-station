import assert from "node:assert/strict"
import test from "node:test"

import { GET } from "../../app/api/application-update/route"
import { findApplicationUpdate, releaseFeedUrl } from "../../lib/application-update"

const releases = "https://github.com/razi-vayalkara/local-station/releases"
const asset = {
  name: "LocalStation-Setup-x64.exe",
  state: "uploaded",
  browser_download_url: `${releases}/download/v0.1.10/LocalStation-Setup-x64.exe`,
}
const release = { tag_name: "v0.1.10", draft: false, prerelease: false, assets: [asset] }

test("the update check compares Windows release versions numerically", () => {
  const update = {
    version: "0.1.10",
    downloadUrl: asset.browser_download_url,
    releaseUrl: `${releases}/tag/v0.1.10`,
  }
  assert.deepEqual(findApplicationUpdate(release, "0.1.9"), { currentVersion: "0.1.9", ...update })
  assert.deepEqual(findApplicationUpdate(release, "0.1.10-rc.1"), { currentVersion: "0.1.10-rc.1", ...update })
  assert.equal(findApplicationUpdate(release, "0.1.10"), null)
  assert.equal(findApplicationUpdate(release, "0.2.0"), null)
})

test("the update check requires a published stable release with its official Windows installer", () => {
  for (const payload of [
    { ...release, draft: true },
    { ...release, prerelease: true },
    { ...release, tag_name: "v0.2.0-rc.1" },
    { ...release, assets: [] },
    { ...release, assets: [{ ...asset, state: "new" }] },
    { ...release, assets: [{ ...asset, browser_download_url: "https://example.com/setup.exe" }] },
  ]) {
    assert.equal(findApplicationUpdate(payload, "0.1.9"), null)
  }
})

test("the route returns a recoverable error if the stable feed is offline or malformed", async (context) => {
  const fetchMock = context.mock.method(globalThis, "fetch", async () => Response.json({}))
  assert.equal((await GET()).status, 503)
  assert.equal(fetchMock.mock.calls[0].arguments[0], releaseFeedUrl)

  fetchMock.mock.mockImplementation(async () => { throw new Error("Offline") })
  const response = await GET()
  assert.equal(response.status, 503)
  assert.equal(response.headers.get("Cache-Control"), "no-store")
})
