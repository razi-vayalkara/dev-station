import type { Hono } from "hono"
import {
  ProfileError,
  profileRequest,
  profileResponse,
  profileErrors,
  type ProfileResult,
} from "../../../lib/contracts/run-profiles.ts"
import { profiles } from "../../../lib/persistence/run-profiles.ts"
import { runProfile, type Runner } from "../services/run-profiles.ts"

export function registerProfiles(app: Hono, manager: Runner) {
  const running = new Set<string>()
  app.post("/run-profiles", async (context) => {
    const req = context.req
    const parsed = profileRequest.safeParse(
      req.header("content-type")?.split(";")[0] === "application/json" &&
        !new URL(req.url).search
        ? await req.json().catch(() => null)
        : null
    )
    if (!parsed.success)
      return context.json(
        {
          ok: false,
          error: {
            code: "PROFILE_INVALID",
            message: profileErrors.PROFILE_INVALID,
          },
        },
        400
      )
    const input = parsed.data
    const { projectId } = input
    try {
      if (input.action !== "list" && running.has(projectId))
        throw new ProfileError("PROFILE_BUSY")
      if (input.action === "run") running.add(projectId)
      try {
        const data: ProfileResult = {
          profiles: await profiles(input),
          started: [],
          switched: [],
          failure: null,
        }
        if (input.action === "run")
          await manager.withProfileRun(projectId, (cancel) =>
            runProfile(
              input,
              manager,
              data,
              AbortSignal.any([
                req.raw.signal,
                cancel,
                AbortSignal.timeout(115000),
              ])
            )
          )
        return context.json(profileResponse.parse({ ok: true, data }))
      } finally {
        if (input.action === "run") running.delete(projectId)
      }
    } catch (error) {
      const code = error instanceof ProfileError ? error.code : "PROFILE_FAILED"
      return context.json(
        { ok: false, error: { code, message: profileErrors[code] } },
        409
      )
    }
  })
}
