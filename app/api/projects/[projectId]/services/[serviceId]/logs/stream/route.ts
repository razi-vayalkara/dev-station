export const dynamic = "force-dynamic"

export function GET() {
  return Response.json({ ok: false, error: {
    code: "LOG_HTTP_OWNER_REQUIRED",
    message: "Live logs require the Local Station web server.",
  } }, { status: 503, headers: { "Cache-Control": "no-store" } })
}
