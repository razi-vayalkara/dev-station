export async function hasRequestBody(request: Request): Promise<boolean> {
  const length = request.headers.get("content-length")
  if ((length !== null && length !== "0") || request.headers.has("transfer-encoding")) return true
  if (!request.body) return false
  const reader = request.body.getReader()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      (async () => {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) return false
          if (chunk.value.byteLength) return true
        }
      })(),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), 1_000) }),
    ])
  } catch {
    return true
  } finally {
    clearTimeout(timer)
    void reader.cancel().catch(() => undefined)
  }
}
