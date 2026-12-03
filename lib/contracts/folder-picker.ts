import { z } from "zod"
import { successEnvelopeSchema } from "./api.ts"
import { projectIdSchema } from "./projects.ts"

const localPath = z.string().max(4096).regex(/^[a-z]:[\\/][^\u0000-\u001f]*$/i)

export const FOLDER_PICKER_ROUTE = "/filesystem/select-folder"
export const FOLDER_PICKER_LIFETIME_MS = 120_000
export const folderPickerRequestSchema = z.strictObject({
  initialDirectory: localPath.optional(),
  projectId: projectIdSchema.optional(),
})
export const folderPickerResponseSchema = successEnvelopeSchema(z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("selected"), path: localPath }),
  ...(["cancelled", "unavailable", "busy", "invalid_hint", "invalid_selection", "failed", "expired"] as const)
    .map((status) => z.strictObject({ status: z.literal(status) })),
]))
export type FolderPickerRequest = z.infer<typeof folderPickerRequestSchema>
export type FolderPickerResult = z.infer<typeof folderPickerResponseSchema>["data"]
