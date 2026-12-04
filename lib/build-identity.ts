import { readFileSync } from "node:fs"
import { join } from "node:path"

import { buildIdentitySchema } from "./contracts/daemon.ts"

export function readBuildIdentity() {
  try {
    const value: unknown = JSON.parse(
      readFileSync(join(process.cwd(), "build-info.json"), "utf8")
    )
    const identity = buildIdentitySchema.safeParse(value)
    return identity.success ? identity.data : undefined
  } catch {
    return undefined
  }
}
