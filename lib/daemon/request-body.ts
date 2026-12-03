import type { z } from "zod"

const MAX_JSON_BODY_BYTES = 80 * 1024

export async function parseBoundedJson<T>(
  request: Request,
  schema: z.ZodType<T>
) {
  if (
    request.headers.get("content-type")?.split(";", 1)[0] !== "application/json"
  )
    return null
  const declared = Number(request.headers.get("content-length"))
  if (Number.isFinite(declared) && declared > MAX_JSON_BODY_BYTES) return null
  if (!request.body) return null

  const reader = request.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let size = 0
  let text = ""
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_JSON_BODY_BYTES) {
        await reader.cancel()
        return null
      }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
    return schema.safeParse(JSON.parse(text) as unknown)
  } catch {
    try {
      await reader.cancel()
    } catch {
      // The request stream is already closed.
    }
    return null
  }
}

export const GATEWAY_JSON_BODY_LIMIT = MAX_JSON_BODY_BYTES
