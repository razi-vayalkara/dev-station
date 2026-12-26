import { z } from "zod"
import { successEnvelopeSchema } from "./api.ts"
import { projectIdSchema, windowsAbsolutePathSchema } from "./projects.ts"

const hash = z.string().regex(/^[0-9a-f]{64}$/)
const ref = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u)
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
export const sourceRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("status"),
    projectId: projectIdSchema,
    refresh: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("switch"),
    projectId: projectIdSchema,
    repository: hash,
    revision: hash,
    target: ref.refine((v) => !v.startsWith("-")),
    confirmed: z.literal(true),
  }),
])

export const repositorySchema = z.strictObject({
  id: hash,
  root: windowsAbsolutePathSchema,
  kind: z.enum(["standard", "worktree", "submodule"]),
  branch: ref.nullable(),
  head: oid.nullable(),
  upstream: ref.nullable(),
  ahead: z.int().nonnegative(),
  behind: z.int().nonnegative(),
  dirty: z.boolean(),
  untracked: z.boolean(),
  busy: z.boolean(),
  local: z.array(z.strictObject({ name: ref, commit: oid })).max(1024),
  remote: z.array(ref).max(1024),
  remotes: z.array(ref).max(128),
  applications: z.array(z.string().max(1024)).max(256),
  services: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
  revision: hash,
})
export const sourceResponseSchema = successEnvelopeSchema(
  z.strictObject({
    available: z.boolean(),
    partial: z.boolean(),
    repositories: z.array(repositorySchema).max(128),
  })
)
export type SourceRequest = z.infer<typeof sourceRequestSchema>
export type Repository = z.infer<typeof repositorySchema>
export type SourceState = z.infer<typeof sourceResponseSchema>["data"]

export const sourceErrors = {
  GIT_UNAVAILABLE: "Git is unavailable. Check the daemon’s PATH.",
  GIT_STALE: "The working tree or branch changed. Refresh before switching.",
  GIT_DIRTY: "Resolve tracked and untracked changes before switching.",
  GIT_BUSY: "Finish the current Git operation before switching.",
  GIT_ACTIVE:
    "Stop affected services and wait for pending starts before switching.",
  GIT_FAILED:
    "Git could not verify the operation. Refresh and check the working tree.",
  GIT_PARTIAL: "Resolve incomplete repository discovery before switching.",
}
