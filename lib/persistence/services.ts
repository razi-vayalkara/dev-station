import type { Prisma, PrismaClient, Service } from "../../generated/prisma/client.ts"
import { getDatabaseClient } from "./client.ts"
import { parseServiceConfiguration } from "../services/configuration.ts"

export class ServicePersistenceError extends Error {
  constructor(
    readonly code: "PROJECT_NOT_FOUND" | "SERVICE_NOT_FOUND" | "SERVICE_ALREADY_EXISTS" | "INVALID_PORT_CONFIGURATION",
    message: string
  ) {
    super(message)
    this.name = "ServicePersistenceError"
  }
}

function isPrismaCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code
}

async function requireProject(projectId: string, database: PrismaClient) {
  const project = await database.project.findUnique({ where: { id: projectId }, select: { id: true, rootPath: true } })
  if (!project) throw new ServicePersistenceError("PROJECT_NOT_FOUND", "Project not found.")
  return project
}

function configuration(service: Pick<Service, "name" | "category" | "workingDirectory" | "executable" | "arguments" | "configuredPort" | "portStrategy" | "portEnvironmentVariable" | "portArguments">) {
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
    throw new ServicePersistenceError("INVALID_PORT_CONFIGURATION", "The service configuration is inconsistent.")
  }
}

export async function listServices(projectId: string, database: PrismaClient = getDatabaseClient()): Promise<Service[]> {
  await requireProject(projectId, database)
  return database.service.findMany({ where: { projectId }, orderBy: [{ name: "asc" }, { createdAt: "asc" }, { id: "asc" }] })
}

export async function getService(projectId: string, serviceId: string, database: PrismaClient = getDatabaseClient()): Promise<Service> {
  await requireProject(projectId, database)
  const service = await database.service.findFirst({ where: { id: serviceId, projectId } })
  if (!service) throw new ServicePersistenceError("SERVICE_NOT_FOUND", "Service not found.")
  return service
}

export async function createService(projectId: string, input: Omit<Prisma.ServiceUncheckedCreateInput, "projectId">, database: PrismaClient = getDatabaseClient()): Promise<Service> {
  await requireProject(projectId, database)
  configuration(input as Parameters<typeof configuration>[0])
  try {
    return await database.service.create({ data: { ...input, projectId } })
  } catch (error) {
    if (isPrismaCode(error, "P2002")) throw new ServicePersistenceError("SERVICE_ALREADY_EXISTS", "A service with that name already exists in this project.")
    if (isPrismaCode(error, "P2003")) throw new ServicePersistenceError("PROJECT_NOT_FOUND", "Project not found.")
    throw error
  }
}

export async function updateService(projectId: string, serviceId: string, input: Prisma.ServiceUncheckedUpdateInput, database: PrismaClient = getDatabaseClient()): Promise<Service> {
  const existing = await getService(projectId, serviceId, database)
  configuration({ ...existing, ...input } as Parameters<typeof configuration>[0])
  try {
    return await database.service.update({ where: { id: serviceId }, data: input })
  } catch (error) {
    if (isPrismaCode(error, "P2002")) throw new ServicePersistenceError("SERVICE_ALREADY_EXISTS", "A service with that name already exists in this project.")
    if (isPrismaCode(error, "P2025")) throw new ServicePersistenceError("SERVICE_NOT_FOUND", "Service not found.")
    throw error
  }
}

export async function removeService(projectId: string, serviceId: string, database: PrismaClient = getDatabaseClient()): Promise<void> {
  await getService(projectId, serviceId, database)
  try {
    await database.service.delete({ where: { id: serviceId } })
  } catch (error) {
    if (isPrismaCode(error, "P2025")) throw new ServicePersistenceError("SERVICE_NOT_FOUND", "Service not found.")
    throw error
  }
}
