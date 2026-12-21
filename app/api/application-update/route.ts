import { findApplicationUpdate, releaseFeedUrl } from "@/lib/application-update"
import packageMetadata from "@/package.json"

export async function GET() {
  try {
    const response = await fetch(releaseFeedUrl, {
      headers: { Accept: "application/vnd.github+json" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
      next: { revalidate: 300 },
    })
    if (!response.ok) throw new Error("Release feed unavailable")

    const update = findApplicationUpdate(await response.json(), packageMetadata.version)
    return Response.json({ update }, { headers: { "Cache-Control": "no-store" } })
  } catch {
    return Response.json({ error: "Unable to check for updates" }, {
      status: 503,
      headers: { "Cache-Control": "no-store" },
    })
  }
}
