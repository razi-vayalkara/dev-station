import { randomUUID } from "node:crypto"
import type {
  PrismaClient,
  ServiceEnvironment,
} from "../../generated/prisma/client.ts"
import { environmentProfileSaveSchema } from "../contracts/service-environments.ts"
import { getApplicationDatabase } from "./application-database.ts"
import {
  decryptEnvironmentValue,
  encryptEnvironmentValue,
} from "./environment-crypto.ts"
import { getService } from "./services.ts"

export class ServiceEnvironmentError extends Error {
  constructor(
    readonly code:
      | "ENVIRONMENT_CONFLICT"
      | "LOCKED_ROW"
      | "INVALID_ROW"
      | "ENVIRONMENT_CRYPTO_UNAVAILABLE",
    message: string
  ) {
    super(message)
  }
}

function revision(
  service: { developmentRevision: number; testingRevision: number },
  environment: ServiceEnvironment
) {
  return environment === "DEVELOPMENT"
    ? service.developmentRevision
    : service.testingRevision
}

export async function listServiceEnvironment(
  projectId: string,
  serviceId: string,
  environment: ServiceEnvironment,
  database: PrismaClient = getApplicationDatabase()
) {
  const service = await getService(projectId, serviceId, database)
  const rows = await database.serviceEnvironmentVariable.findMany({
    where: { serviceId, environment },
    orderBy: [{ position: "asc" }, { id: "asc" }],
  })
  return {
    environment,
    revision: revision(service, environment),
    rows: rows.map((row) => ({
      id: row.id,
      key: row.key,
      locked: row.locked,
      sensitive: row.sensitive,
      position: row.position,
      ...(row.sensitive
        ? {}
        : {
            value: decryptEnvironmentValue(
              serviceId,
              environment,
              row.id,
              row.key,
              row.encryptedValue
            ),
          }),
    })),
  }
}

export async function revealServiceEnvironmentValue(
  projectId: string,
  serviceId: string,
  environment: ServiceEnvironment,
  id: string,
  database: PrismaClient = getApplicationDatabase()
) {
  await getService(projectId, serviceId, database)
  const row = await database.serviceEnvironmentVariable.findFirst({
    where: { id, serviceId, environment },
  })
  if (!row)
    throw new ServiceEnvironmentError(
      "INVALID_ROW",
      "Environment variable not found."
    )
  return {
    value: decryptEnvironmentValue(
      serviceId,
      environment,
      row.id,
      row.key,
      row.encryptedValue
    ),
  }
}

export async function loadServiceEnvironment(
  projectId: string,
  serviceId: string,
  environment: ServiceEnvironment,
  database: PrismaClient = getApplicationDatabase()
): Promise<Record<string, string>> {
  await getService(projectId, serviceId, database)
  const rows = await database.serviceEnvironmentVariable.findMany({
    where: { serviceId, environment },
  })
  return Object.fromEntries(
    rows.map((row) => [
      row.key,
      decryptEnvironmentValue(
        serviceId,
        environment,
        row.id,
        row.key,
        row.encryptedValue
      ),
    ])
  )
}

export async function saveServiceEnvironment(
  projectId: string,
  serviceId: string,
  environment: ServiceEnvironment,
  raw: unknown,
  database: PrismaClient = getApplicationDatabase()
) {
  const input = environmentProfileSaveSchema.parse(raw)
  await getService(projectId, serviceId, database)
  try {
    await database.$transaction(async (tx) => {
      // Conditional service update is the compare-and-swap gate. A concurrent
      // save must observe the incremented revision and fail before writing rows.
      const updated = await tx.service.updateMany({
        where: {
          id: serviceId,
          projectId,
          ...(environment === "DEVELOPMENT"
            ? { developmentRevision: input.revision }
            : { testingRevision: input.revision }),
        },
        data:
          environment === "DEVELOPMENT"
            ? { developmentRevision: { increment: 1 } }
            : { testingRevision: { increment: 1 } },
      })
      if (updated.count !== 1)
        throw new ServiceEnvironmentError(
          "ENVIRONMENT_CONFLICT",
          "This environment changed in another window. Reload and review before saving."
        )
      const existing = await tx.serviceEnvironmentVariable.findMany({
        where: { serviceId, environment },
      })
      const byId = new Map(existing.map((row) => [row.id, row]))
      const submittedIds = new Set(
        input.rows.flatMap((row) => (row.id ? [row.id] : []))
      )
      if (submittedIds.size !== input.rows.filter((row) => row.id).length)
        throw new ServiceEnvironmentError(
          "INVALID_ROW",
          "A row identifier was repeated."
        )
      for (const row of existing) {
        if (row.locked && !submittedIds.has(row.id))
          throw new ServiceEnvironmentError(
            "LOCKED_ROW",
            "Unlock a row before removing it."
          )
      }
      const prepared = input.rows.map((row, position) => {
        const prior = row.id ? byId.get(row.id) : undefined
        if (row.id && !prior)
          throw new ServiceEnvironmentError(
            "INVALID_ROW",
            "An environment row does not belong to this profile."
          )
        if (
          prior?.locked &&
          (row.key !== prior.key ||
            row.value !== undefined ||
            !row.locked ||
            row.sensitive !== prior.sensitive)
        )
          throw new ServiceEnvironmentError(
            "LOCKED_ROW",
            "Unlock a row before changing it."
          )
        if (!prior && row.value === undefined)
          throw new ServiceEnvironmentError(
            "INVALID_ROW",
            "A new row needs a value."
          )
        const id = prior?.id ?? randomUUID()
        const unchangedValue =
          row.value === undefined && prior && row.key === prior.key
        const value =
          row.value ??
          (prior
            ? decryptEnvironmentValue(
                serviceId,
                environment,
                id,
                prior.key,
                prior.encryptedValue
              )
            : "")
        const encryptedValue = unchangedValue
          ? prior.encryptedValue
          : encryptEnvironmentValue(serviceId, environment, id, row.key, value)
        return {
          id,
          key: row.key,
          normalizedKey: row.key.toUpperCase(),
          encryptedValue,
          locked: row.locked,
          sensitive: row.sensitive,
          position,
          createdAt: prior?.createdAt ?? new Date(),
        }
      })
      // Replacing rows in one transaction avoids transient uniqueness collisions
      // when users rename two keys or reorder rows.
      await tx.serviceEnvironmentVariable.deleteMany({
        where: { serviceId, environment },
      })
      for (const row of prepared)
        await tx.serviceEnvironmentVariable.create({
          data: { ...row, serviceId, environment },
        })
    })
  } catch (error) {
    if (error instanceof ServiceEnvironmentError) throw error
    throw new ServiceEnvironmentError(
      "ENVIRONMENT_CRYPTO_UNAVAILABLE",
      "The environment could not be saved securely."
    )
  }
  return listServiceEnvironment(projectId, serviceId, environment, database)
}

export async function setServiceEnvironmentLock(
  projectId: string,
  serviceId: string,
  environment: ServiceEnvironment,
  id: string,
  locked: boolean,
  expectedRevision: number,
  database: PrismaClient = getApplicationDatabase()
) {
  await getService(projectId, serviceId, database)
  await database.$transaction(async (tx) => {
    const updated = await tx.service.updateMany({
      where: {
        id: serviceId,
        projectId,
        ...(environment === "DEVELOPMENT"
          ? { developmentRevision: expectedRevision }
          : { testingRevision: expectedRevision }),
      },
      data:
        environment === "DEVELOPMENT"
          ? { developmentRevision: { increment: 1 } }
          : { testingRevision: { increment: 1 } },
    })
    if (updated.count !== 1)
      throw new ServiceEnvironmentError(
        "ENVIRONMENT_CONFLICT",
        "This environment changed in another window. Reload and review before saving."
      )
    const row = await tx.serviceEnvironmentVariable.findFirst({
      where: { id, serviceId, environment },
    })
    if (!row)
      throw new ServiceEnvironmentError(
        "INVALID_ROW",
        "Environment variable not found."
      )
    await tx.serviceEnvironmentVariable.update({
      where: { id },
      data: { locked },
    })
  })
  return listServiceEnvironment(projectId, serviceId, environment, database)
}
