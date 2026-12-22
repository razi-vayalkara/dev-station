import { z } from "zod"

export const workspaceEnvironmentSchema = z.strictObject({
  files: z.array(z.string().max(128)).max(16),
  keys: z.array(z.string().regex(/^[A-Za-z_]\w{0,127}$/)).max(128),
  ports: z
    .array(
      z.strictObject({
        port: z.int().min(1).max(65535),
        source: z.string().max(128),
        kind: z.enum(["configured", "example", "default"]),
        conflict: z.boolean(),
      })
    )
    .max(32),
  infrastructure: z.array(z.string().max(32)).max(16),
  dependencies: z
    .array(
      z.strictObject({
        directory: z.string().max(32),
        state: z.enum(["present", "missing", "unknown"]),
      })
    )
    .max(8),
  tools: z
    .array(
      z.strictObject({
        name: z.string().max(32),
        state: z.enum(["available", "missing", "unsupported", "incompatible"]),
        installed: z.string().max(64).nullable(),
        requirements: z.array(z.string().max(120)).max(16),
      })
    )
    .max(48),
})

export type WorkspaceEnvironment = z.infer<typeof workspaceEnvironmentSchema>
