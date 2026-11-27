import type { Prisma, PrismaClient, Project } from "@/generated/prisma/client"
import { getDatabaseClient } from "@/lib/persistence/client"
import { normalizeWindowsProjectPath } from "@/lib/persistence/paths"

export interface CreateProjectInput {
  name: string
  description?: string | null
  rootPath: string
}

export async function createProject(
  input: CreateProjectInput,
  database: PrismaClient = getDatabaseClient()
): Promise<Project> {
  const paths = normalizeWindowsProjectPath(input.rootPath)

  return database.project.create({
    data: {
      name: input.name,
      description: input.description,
      ...paths,
    },
  })
}

export async function findProjectByPath(
  rootPath: string,
  database: PrismaClient = getDatabaseClient()
): Promise<Project | null> {
  const { normalizedRootPath } = normalizeWindowsProjectPath(rootPath)

  return database.project.findUnique({ where: { normalizedRootPath } })
}

export async function findProjectWithServices(
  projectId: string,
  database: PrismaClient = getDatabaseClient()
): Promise<Prisma.ProjectGetPayload<{ include: { services: true } }> | null> {
  return database.project.findUnique({
    where: { id: projectId },
    include: { services: true },
  })
}
