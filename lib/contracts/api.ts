import { z } from "zod"

export const validationIssueSchema = z.object({
  path: z.string(),
  message: z.string(),
})

export const apiErrorSchema = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  message: z.string().min(1),
  details: z.array(validationIssueSchema).optional(),
})

export const errorEnvelopeSchema = z.object({
  ok: z.literal(false),
  error: apiErrorSchema,
})

export function successEnvelopeSchema<T extends z.ZodType>(data: T) {
  return z.object({
    ok: z.literal(true),
    data,
  })
}

export type ApiError = z.infer<typeof apiErrorSchema>
export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>
export type SuccessEnvelope<T> = { ok: true; data: T }
export type ApiEnvelope<T> = SuccessEnvelope<T> | ErrorEnvelope
