import type { Hono } from "hono"
import {
  terminalCreateSchema,
  terminalIdSchema,
  terminalUpdateSchema,
} from "../../../lib/contracts/terminals.ts"
import { TerminalManager, TerminalManagerError } from "../terminals/manager.ts"

const failure = (code: string, message: string) => ({
  ok: false as const,
  error: { code, message },
})
async function json(request: Request) {
  if (
    request.headers.get("content-type")?.split(";", 1)[0] !== "application/json"
  )
    return undefined
  try {
    return await request.json()
  } catch {
    return undefined
  }
}
function status(error: unknown): 400 | 404 | 409 | 429 | 503 | 504 {
  const value = error instanceof TerminalManagerError ? error.status : 503
  return value === 400 ||
    value === 404 ||
    value === 409 ||
    value === 429 ||
    value === 504
    ? value
    : 503
}

export function registerTerminalRoutes(app: Hono, manager: TerminalManager) {
  app.get("/terminals", (context) =>
    context.json({ ok: true as const, data: { terminals: manager.list() } })
  )
  app.post("/terminals", async (context) => {
    const parsed = terminalCreateSchema.safeParse(await json(context.req.raw))
    if (!parsed.success)
      return context.json(
        failure("INVALID_REQUEST", "Terminal input is invalid."),
        400
      )
    try {
      return context.json(
        {
          ok: true as const,
          data: await manager.create(parsed.data, context.req.raw.signal),
        },
        201
      )
    } catch (error) {
      if (error instanceof TerminalManagerError)
        return context.json(failure(error.code, error.message), status(error))
      throw error
    }
  })
  app.get("/terminals/:id", (context) => {
    const id = terminalIdSchema.safeParse(context.req.param("id"))
    if (!id.success)
      return context.json(
        failure("INVALID_REQUEST", "Terminal identifier is invalid."),
        400
      )
    try {
      return context.json({ ok: true as const, data: manager.get(id.data) })
    } catch (error) {
      if (error instanceof TerminalManagerError)
        return context.json(failure(error.code, error.message), status(error))
      throw error
    }
  })
  app.patch("/terminals/:id", async (context) => {
    const id = terminalIdSchema.safeParse(context.req.param("id")),
      input = terminalUpdateSchema.safeParse(await json(context.req.raw))
    if (!id.success || !input.success)
      return context.json(
        failure("INVALID_REQUEST", "Terminal update is invalid."),
        400
      )
    try {
      return context.json({
        ok: true as const,
        data: manager.rename(id.data, input.data.name),
      })
    } catch (error) {
      if (error instanceof TerminalManagerError)
        return context.json(failure(error.code, error.message), status(error))
      throw error
    }
  })
  app.delete("/terminals/:id", async (context) => {
    const id = terminalIdSchema.safeParse(context.req.param("id"))
    if (!id.success)
      return context.json(
        failure("INVALID_REQUEST", "Terminal identifier is invalid."),
        400
      )
    try {
      const terminal = await manager.terminate(id.data)
      if (!terminal.exit?.cleanupVerified)
        return context.json(
          failure(
            "TERMINAL_CLEANUP_UNVERIFIED",
            "The helper closed without confirming cleanup."
          ),
          409
        )
      return context.json({
        ok: true as const,
        data: { id: id.data, terminated: true as const },
      })
    } catch (error) {
      if (error instanceof TerminalManagerError)
        return context.json(failure(error.code, error.message), status(error))
      throw error
    }
  })
  for (const route of ["/terminals", "/terminals/:id"])
    app.all(route, (context) =>
      context.json(
        failure("METHOD_NOT_ALLOWED", "The HTTP method is not supported."),
        405
      )
    )
}
