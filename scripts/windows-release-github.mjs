import assert from "node:assert/strict"
import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"

export const commitPattern = /^[a-f0-9]{40}$/
export const digestPattern = /^[a-f0-9]{64}$/
export const idPattern = /^[1-9][0-9]*$/
export const repositoryPattern = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/

export function githubClient(token, repo, request = fetch) {
  assert(token, "Missing GitHub credential")
  assert.match(repo, repositoryPattern)
  const root = "https://api.github.com/repos/" + repo

  async function send(
    url,
    { method = "GET", data, optional = false, file } = {}
  ) {
    const headers = {
      authorization: "Bearer " + token,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
    }
    if (file) {
      headers["content-type"] = "application/octet-stream"
      headers["content-length"] = String((await stat(file)).size)
    } else if (data) {
      headers["content-type"] = "application/json"
    }
    const response = await request(url, {
      method,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(file ? 600_000 : 30_000),
      ...(file
        ? { body: createReadStream(file), duplex: "half" }
        : { body: JSON.stringify(data) }),
    })
    if (optional && response.status === 404) return null
    assert(
      response.ok,
      "GitHub " +
        method +
        " " +
        new URL(url).pathname +
        " returned " +
        response.status
    )
    return response.status === 204 ? null : response.json()
  }

  const get = (path, options) => send(root + path, options)
  async function pages(path, property) {
    const items = []
    for (let page = 1; page <= 100; page++) {
      const separator = path.includes("?") ? "&" : "?"
      const response = await get(path + separator + "per_page=100&page=" + page)
      const batch = property ? response[property] : response
      assert(Array.isArray(batch), "Invalid paginated GitHub response")
      items.push(...batch)
      if (batch.length < 100) return items
    }
    throw new Error("GitHub pagination exceeded the release inspection limit")
  }

  return {
    get,
    pages,
    change: (method, path, data) => send(root + path, { method, data }),
    upload: (releaseId, name, file) => {
      assert.match(String(releaseId), idPattern)
      return send(
        "https://uploads.github.com/repos/" +
          repo +
          "/releases/" +
          releaseId +
          "/assets?name=" +
          encodeURIComponent(name),
        { method: "POST", file }
      )
    },
  }
}
