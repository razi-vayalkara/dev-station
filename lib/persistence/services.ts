import type {
  Prisma,
  PrismaClient,
  Service as StoredService,
} from "../../generated/sqlite/client.ts"
import { getApplicationDatabase } from "./application-database.ts"
import { parseServiceConfiguration } from "../services/configuration.ts"
import {
  newPreCommandsSchema,
  preCommandsUpdateSchema,
  type PreCommandInput,
  type ServiceConfiguration,
} from "../contracts/services.ts"

export class ServicePersistenceError extends Error {
  constructor(
    readonly code:
      | "PROJECT_NOT_FOUND"
      | "SERVICE_NOT_FOUND"
      | "SERVICE_ALREADY_EXISTS"
      | "INVALID_PORT_CONFIGURATION"
      | "INVALID_PRE_COMMANDS",
    message: string
  ) {
    super(message)
    this.name = "ServicePersistenceError"
  }
}

function isPrismaCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  )
}

async function requireProject(projectId: string, database: PrismaClient) {
  const project = await database.project.findUnique({
    where: { id: projectId },
    select: { id: true, rootPath: true },
  })
  if (!project)
    throw new ServicePersistenceError("PROJECT_NOT_FOUND", "Project not found.")
  return project
}

export type Service = Omit<StoredService, "arguments" | "portArguments"> & {
  arguments: string[]
  portArguments: string[]
}

function argumentList(value: Prisma.JsonValue): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string"))
    throw new Error("Stored command arguments are invalid.")
  return value
}

function decodeService(row: Prisma.ServiceGetPayload<{ include: typeof include }>) {
  return {
    ...row,
    arguments: argumentList(row.arguments),
    portArguments: argumentList(row.portArguments),
    preCommands: row.preCommands.map((command) => ({ ...command, arguments: argumentList(command.arguments) })),
  }
}

function configuration(
  service: Pick<
    Service,
    | "name"
    | "category"
    | "workingDirectory"
    | "executable"
    | "arguments"
    | "configuredPort"
    | "portStrategy"
    | "portEnvironmentVariable"
    | "portArguments"
  >
) {
  try {
    return parseServiceConfiguration({
      name: service.name,
      category: service.category,
      workingDirectory: service.workingDirectory,
      executable: service.executable,
      arguments: service.arguments,
      configuredPort: service.configuredPort,
      portStrategy: service.portStrategy,
      portEnvironmentVariable: service.portEnvironmentVariable,
      portArguments: service.portArguments,
    })
  } catch {
    throw new ServicePersistenceError(
      "INVALID_PORT_CONFIGURATION",
      "The service configuration is inconsistent."
    )
  }
}

const include = {
  preCommands: {
    orderBy: { position: "asc" },
    select: { id: true, executable: true, arguments: true },
  },
} as const satisfies Prisma.ServiceInclude

export async function listServices(
  projectId: string,
  database: PrismaClient = getApplicationDatabase()
) {
  await requireProject(projectId, database)
  const rows = await database.service.findMany({
    where: { projectId },
    orderBy: [{ name: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    include,
  })
  return rows.map(decodeService)
}

export async function getService(
  projectId: string,
  serviceId: string,
  database: PrismaClient = getApplicationDatabase()
) {
  await requireProject(projectId, database)
  const service = await database.service.findFirst({
    where: { id: serviceId, projectId },
    include,
  })
  if (!service)
    throw new ServicePersistenceError("SERVICE_NOT_FOUND", "Service not found.")
  return decodeService(service)
}

type CreateInput = ServiceConfiguration & { id?: string; preCommands?: Omit<PreCommandInput, "id">[] }
type UpdateInput = Partial<ServiceConfiguration> & { preCommands?: PreCommandInput[] }

function invalidPreCommands() {
  return new ServicePersistenceError(
    "INVALID_PRE_COMMANDS",
    "The pre-command collection is invalid for this service."
  )
}

export async function createService(
  projectId: string,
  { preCommands = [], ...input }: CreateInput,
  database: PrismaClient = getApplicationDatabase()
) {
  await requireProject(projectId, database)
  configuration(input)
  const commands = newPreCommandsSchema.safeParse(preCommands)
  if (!commands.success) throw invalidPreCommands()
  try {
    return decodeService(await database.service.create({
      data: {
        ...input,
        projectId,
        preCommands: {
          create: commands.data.map((command, position) => ({
            ...command,
            position,
          })),
        },
      },
      include,
    }))
  } catch (error) {
    if (isPrismaCode(error, "P2002"))
      throw new ServicePersistenceError(
        "SERVICE_ALREADY_EXISTS",
        "A service with that name already exists in this project."
      )
    if (isPrismaCode(error, "P2003"))
      throw new ServicePersistenceError(
        "PROJECT_NOT_FOUND",
        "Project not found."
      )
    throw error
  }
}

export async function updateService(
  projectId: string,
  serviceId: string,
  { preCommands, ...input }: UpdateInput,
  database: PrismaClient = getApplicationDatabase()
) {
  await requireProject(projectId, database)
  const commands = preCommandsUpdateSchema.optional().safeParse(preCommands)
  if (!commands.success) throw invalidPreCommands()
  try {
    return await database.$transaction(async (transaction) => {
      const locked = await transaction.$executeRaw`UPDATE "Service" SET id = id WHERE id = ${serviceId} AND "projectId" = ${projectId}`
      if (!locked)
        throw new ServicePersistenceError(
          "SERVICE_NOT_FOUND",
          "Service not found."
        )
      const existing = await transaction.service.findUniqueOrThrow({
        where: { id: serviceId },
        include,
      })
      configuration({ ...decodeService(existing), ...input })
      if (commands.data !== undefined) {
        const ownedIds = new Set(existing.preCommands.map(({ id }) => id))
        if (commands.data.some(({ id }) => id && !ownedIds.has(id)))
          throw invalidPreCommands()
        await transaction.servicePreCommand.deleteMany({ where: { serviceId } })
        await transaction.servicePreCommand.createMany({
          data: commands.data.map((command, position) => ({
            ...command,
            serviceId,
            position,
          })),
        })
      }
      return decodeService(await transaction.service.update({
        where: { id: serviceId },
        data: { ...input, updatedAt: new Date() },
        include,
      }))
    })
  } catch (error) {
    if (isPrismaCode(error, "P2002"))
      throw new ServicePersistenceError(
        "SERVICE_ALREADY_EXISTS",
        "A service with that name already exists in this project."
      )
    if (isPrismaCode(error, "P2025"))
      throw new ServicePersistenceError(
        "SERVICE_NOT_FOUND",
        "Service not found."
      )
    throw error
  }
}

export async function removeService(
  projectId: string,
  serviceId: string,
  database: PrismaClient = getApplicationDatabase()
): Promise<void> {
  await getService(projectId, serviceId, database)
  try {
    await database.service.delete({ where: { id: serviceId } })
  } catch (error) {
    if (isPrismaCode(error, "P2025"))
      throw new ServicePersistenceError(
        "SERVICE_NOT_FOUND",
        "Service not found."
      )
    throw error
  }
}
