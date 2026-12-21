import { z } from "zod"

import { successEnvelopeSchema } from "./api.ts"
import { projectIdSchema } from "./projects.ts"
import { serviceIdSchema } from "./services.ts"

export const networkProtocolSchema = z.enum(["TCP", "UDP"])
export const addressFamilySchema = z.enum(["IPV4", "IPV6"])
export const listenerOwnershipKindSchema = z.enum([
  "MANAGED",
  "EXTERNAL",
  "PROTECTED",
  "UNKNOWN",
])
export const portNumberSchema = z.number().int().min(1).max(65_535)

export const processIdentitySummarySchema = z.object({
  pid: z.number().int().nonnegative(),
  name: z.string().min(1).max(260).nullable(),
  executablePath: z.string().min(1).max(32_767).nullable(),
  creationTime: z.string().regex(/^\d+$/).nullable(),
  sessionId: z.number().int().nonnegative().nullable(),
})

export const listenerOwnershipSchema = z.object({
  kind: listenerOwnershipKindSchema,
  projectId: projectIdSchema.optional(),
  projectName: z.string().min(1).max(120).optional(),
  serviceId: serviceIdSchema.optional(),
  serviceName: z.string().min(1).max(120).optional(),
  executionId: z.string().uuid().optional(),
})

export const terminationEligibilitySchema = z.object({
  eligible: z.boolean(),
  reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  reason: z.string().min(1).max(512),
  confirmationId: z.string().uuid().nullable(),
  expiresAt: z.iso.datetime().nullable(),
})

export const localListenerSchema = z.object({
  id: z.string().min(1).max(512),
  protocol: networkProtocolSchema,
  addressFamily: addressFamilySchema,
  localAddress: z.string().min(1).max(128),
  scopeId: z.number().int().nonnegative().nullable(),
  localPort: portNumberSchema,
  process: processIdentitySummarySchema,
  ownership: listenerOwnershipSchema,
  termination: terminationEligibilitySchema,
  inspectedAt: z.iso.datetime(),
})

export const portInventoryDataSchema = z.object({
  listeners: z.array(localListenerSchema).max(4_096),
  inspectedAt: z.iso.datetime(),
  truncated: z.boolean(),
  warnings: z.array(z.string().min(1).max(512)).max(16),
  summary: z.object({
    listeners: z.number().int().nonnegative(),
    uniquePorts: z.number().int().nonnegative(),
    uniqueProcesses: z.number().int().nonnegative(),
    tcp: z.number().int().nonnegative(),
    udp: z.number().int().nonnegative(),
  }),
})

export const portInspectionDataSchema = portInventoryDataSchema.extend({
  port: portNumberSchema,
})

export const terminationConfirmationSchema = z
  .object({
    confirmationId: z.string().uuid(),
  })
  .strict()

export const portTerminationResultSchema = z.object({
  confirmationId: z.string().uuid(),
  ownership: listenerOwnershipKindSchema,
  processTerminated: z.boolean(),
  listenerReleased: z.boolean(),
  replacementDetected: z.boolean(),
  verifiedAt: z.iso.datetime(),
  message: z.string().min(1).max(512),
  runtime: z
    .object({ projectId: projectIdSchema, serviceId: serviceIdSchema })
    .optional(),
})

export const portInventoryResponseSchema = successEnvelopeSchema(
  portInventoryDataSchema
)
export const portInspectionResponseSchema = successEnvelopeSchema(
  portInspectionDataSchema
)
export const portTerminationResponseSchema = successEnvelopeSchema(
  portTerminationResultSchema
)

export type NetworkProtocol = z.infer<typeof networkProtocolSchema>
export type AddressFamily = z.infer<typeof addressFamilySchema>
export type ListenerOwnershipKind = z.infer<typeof listenerOwnershipKindSchema>
export type ProcessIdentitySummary = z.infer<
  typeof processIdentitySummarySchema
>
export type ListenerOwnership = z.infer<typeof listenerOwnershipSchema>
export type LocalListener = z.infer<typeof localListenerSchema>
export type PortInventoryData = z.infer<typeof portInventoryDataSchema>
export type PortInspectionData = z.infer<typeof portInspectionDataSchema>
export type PortTerminationResult = z.infer<typeof portTerminationResultSchema>

const portEndpointSchema = localListenerSchema
  .pick({
    protocol: true,
    addressFamily: true,
    localAddress: true,
    scopeId: true,
  })
  .extend({ id: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict()

export const portSelectionIdSchema = z.string().regex(/^[a-f0-9]{64}$/)

export const openPortBrowserSchema = z.strictObject({
  listenerId: portSelectionIdSchema,
})
export const openPortBrowserResponseSchema = successEnvelopeSchema(
  z.object({ opened: z.literal(true) })
)

export const developmentPortSchema = z
  .object({
    id: portSelectionIdSchema,
    port: portNumberSchema,
    pid: z.number().int().nonnegative(),
    processName: processIdentitySummarySchema.shape.name,
    endpoints: z.array(portEndpointSchema).min(1).max(4_096),
    ownership: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("MANAGED"),
          projectId: projectIdSchema,
          projectName: z.string().min(1).max(120),
          serviceId: serviceIdSchema,
          serviceName: z.string().min(1).max(120),
          executionId: z.string().uuid(),
          capturedLogs: z.boolean(),
        })
        .strict(),
      z.object({ kind: z.literal("EXTERNAL") }).strict(),
      z.object({ kind: z.literal("PROTECTED") }).strict(),
      z.object({ kind: z.literal("UNKNOWN") }).strict(),
    ]),
    webUrl: z
      .string()
      .max(160)
      .regex(/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/$/)
      .nullable(),
  })
  .strict()
  .refine(
    ({ webUrl, port, endpoints, ownership }) =>
      !webUrl ||
      ((ownership.kind === "MANAGED" || ownership.kind === "EXTERNAL") &&
        webUrl.endsWith(`:${port}/`) &&
        endpoints.some(
          ({ protocol, addressFamily, localAddress, scopeId }) =>
            protocol === "TCP" &&
            (addressFamily === "IPV4"
              ? webUrl.startsWith("http://127.0.0.1:") &&
                (localAddress === "127.0.0.1" || localAddress === "0.0.0.0")
              : webUrl.startsWith("http://[::1]:") &&
                scopeId === 0 &&
                (localAddress === "::1" || localAddress === "::"))
        ))
  )

export const developmentPortResponseSchema = successEnvelopeSchema(
  z
    .object({
      listeners: z.array(developmentPortSchema).max(4_096),
      truncated: z.boolean(),
    })
    .strict()
)

export type DevelopmentPort = z.infer<typeof developmentPortSchema>

export function managedServiceBrowserUrl(listener: DevelopmentPort) {
  if (listener.ownership.kind !== "MANAGED") return null
  if (listener.webUrl) return listener.webUrl
  const tcp = listener.endpoints.filter(
    (endpoint) => endpoint.protocol === "TCP"
  )
  if (
    tcp.some(
      (endpoint) =>
        endpoint.addressFamily === "IPV4" &&
        ["127.0.0.1", "0.0.0.0"].includes(endpoint.localAddress)
    )
  )
    return `http://127.0.0.1:${listener.port}/`
  if (
    tcp.some(
      (endpoint) =>
        endpoint.addressFamily === "IPV6" &&
        endpoint.scopeId === 0 &&
        ["::1", "::"].includes(endpoint.localAddress)
    )
  )
    return `http://[::1]:${listener.port}/`
  return null
}
