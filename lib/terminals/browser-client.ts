import {
  terminalAttachTicketResponseSchema,
  terminalListResponseSchema,
  terminalRemovalResponseSchema,
  terminalResponseSchema,
  type TerminalCreateInput,
} from "../contracts/terminals"
import { errorEnvelopeSchema } from "../contracts/api"

export const terminalKeys = { all: ["terminals"] as const }
export class TerminalApiError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = "TerminalApiError"
  }
}
async function request<T>(
  path: string,
  schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  init?: RequestInit
): Promise<T> {
  const response = await fetch(path, {
    ...init,
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(init?.body
        ? { "Content-Type": "application/json", "X-DevStation-CSRF": "1" }
        : {}),
      ...init?.headers,
    },
  })
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new TerminalApiError(
      "INVALID_RESPONSE",
      "The terminal service returned an invalid response."
    )
  }
  if (!response.ok) {
    const failure = errorEnvelopeSchema.safeParse(body)
    throw new TerminalApiError(
      failure.success ? failure.data.error.code : "REQUEST_FAILED",
      failure.success
        ? failure.data.error.message
        : "The terminal request failed."
    )
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success || !parsed.data)
    throw new TerminalApiError(
      "INVALID_RESPONSE",
      "The terminal service returned an invalid response."
    )
  return parsed.data
}
export async function listTerminals(signal?: AbortSignal) {
  return (
    await request("/api/terminals", terminalListResponseSchema, { signal })
  ).data.terminals
}
export async function createTerminal(input: TerminalCreateInput) {
  return (
    await request("/api/terminals", terminalResponseSchema, {
      method: "POST",
      body: JSON.stringify(input),
    })
  ).data
}
export async function renameTerminal(id: string, name: string) {
  return (
    await request(
      `/api/terminals/${encodeURIComponent(id)}`,
      terminalResponseSchema,
      { method: "PATCH", body: JSON.stringify({ name }) }
    )
  ).data
}
export async function terminateTerminal(id: string) {
  return (
    await request(
      `/api/terminals/${encodeURIComponent(id)}`,
      terminalRemovalResponseSchema,
      { method: "DELETE", headers: { "X-DevStation-CSRF": "1" } }
    )
  ).data
}
export async function attachmentTicket(id: string, signal?: AbortSignal) {
  return (
    await request(
      `/api/terminals/${encodeURIComponent(id)}/attach`,
      terminalAttachTicketResponseSchema,
      { method: "POST", body: "{}", signal }
    )
  ).data
}
