import { createHash, timingSafeEqual } from "node:crypto"

import type { MiddlewareHandler } from "hono"

import type { DaemonConfig } from "../config/environment.ts"

function errorBody(code: string, message: string) {
  return { ok: false as const, error: { code, message } }
}

function tokenDigest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest()
}

function hasValidBearerToken(header: string | undefined, expectedToken: string): boolean {
  if (!header?.startsWith("Bearer ")) return false

  const suppliedToken = header.slice("Bearer ".length)
  return timingSafeEqual(tokenDigest(suppliedToken), tokenDigest(expectedToken))
}

export function securityMiddleware(config: DaemonConfig): MiddlewareHandler {
  return async (context, next) => {
    if (context.req.header("host") !== config.expectedHost) {
      return context.json(errorBody("INVALID_HOST", "The request Host is not allowed."), 400)
    }

    if (context.req.header("origin")) {
      return context.json(
        errorBody("ORIGIN_NOT_ALLOWED", "Browser-originated requests are not allowed."),
        403
      )
    }

    if (!hasValidBearerToken(context.req.header("authorization"), config.authToken)) {
      context.header("WWW-Authenticate", "Bearer")
      return context.json(errorBody("UNAUTHORIZED", "Valid daemon credentials are required."), 401)
    }

    await next()
  }
}
