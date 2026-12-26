import { z } from "zod"
import { successEnvelopeSchema } from "./api.ts"
import { serviceEnvironmentSchema } from "./service-environments.ts"
import {
  configuredPortSchema,
  executableSchema,
  serviceArgumentsSchema,
} from "./services.ts"

const id = z.uuid().toLowerCase()
const repository = z.string().regex(/^[a-f0-9]{64}$/)
const unique = (ids: string[]) => ids.length === new Set(ids).size
const step = z.strictObject({
  serviceId: id,
  dependsOn: z.array(id).max(32).refine(unique),
  environment: serviceEnvironmentSchema,
  command: z
    .strictObject({
      executable: executableSchema,
      arguments: serviceArgumentsSchema,
    })
    .nullable(),
  port: configuredPortSchema,
  healthCheck: z.boolean(),
})
export const profileConfig = z
  .strictObject({
    steps: z.array(step).min(1).max(32),
    branches: z
      .array(
        z.strictObject({
          repository,
          target: z
            .string()
            .min(1)
            .max(512)
            .regex(/^(?!-)[^\p{Cc}\p{Cf}]+$/u),
        })
      )
      .max(32),
  })
  .superRefine((config, ctx) => {
    const earlier = new Set<string>()
    for (const item of config.steps) {
      if (
        earlier.has(item.serviceId) ||
        item.dependsOn.some((d) => !earlier.has(d))
      )
        ctx.addIssue({
          code: "custom",
          message: "Each service must appear once and follow its dependencies.",
        })
      earlier.add(item.serviceId)
    }
    if (!unique(config.branches.map((b) => b.repository)))
      ctx.addIssue({
        code: "custom",
        message: "Choose one branch per working tree.",
      })
    if (new TextEncoder().encode(JSON.stringify(config)).length > 12288)
      ctx.addIssue({
        code: "custom",
        message: "Profile settings exceed 12 KiB.",
      })
  })
const content = {
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  configuration: profileConfig,
}
const identity = { id, revision: z.int().positive() }
export const savedProfile = z.strictObject({ ...identity, ...content })
const project = { projectId: id }
export const profileRequest = z.discriminatedUnion("action", [
  z.strictObject({ ...project, action: z.literal("list") }),
  z.strictObject({ ...project, action: z.literal("create"), ...content }),
  z.strictObject({
    ...project,
    action: z.literal("update"),
    ...identity,
    ...content,
  }),
  z.strictObject({ ...project, action: z.literal("delete"), ...identity }),
  z.strictObject({
    ...project,
    action: z.literal("run"),
    ...identity,
    review: z
      .array(
        z.strictObject({
          repository,
          revision: repository,
          confirmSwitch: z.boolean(),
        })
      )
      .max(32),
  }),
])
export const profileResponse = successEnvelopeSchema(
  z.strictObject({
    profiles: z.array(savedProfile).max(16),
    started: z.array(id),
    switched: z.array(repository),
    failure: z
      .strictObject({ serviceId: id.nullable(), message: z.string() })
      .nullable(),
  })
)
export type Profile = z.infer<typeof savedProfile>
export type Step = z.infer<typeof step>
export type ProfileRequest = z.infer<typeof profileRequest>
export type ProfileResult = z.infer<typeof profileResponse>["data"]
export const profileErrors = {
  PROFILE_STALE:
    "The profile or service list changed. Reload the profiles and try again.",
  PROFILE_DUPLICATE: "A profile already uses this name.",
  PROFILE_LIMIT: "A project can have up to 16 profiles.",
  PROFILE_BUSY: "A profile is already starting for this project.",
  PROFILE_INVALID:
    "Check the profile name, enabled services, dependency order and repository selections.",
  PROFILE_FAILED:
    "Could not complete the profile operation. Check service and repository status.",
}
export class ProfileError extends Error {
  constructor(readonly code: keyof typeof profileErrors) {
    super(profileErrors[code])
  }
}
