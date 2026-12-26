import { getApplicationDatabase } from "./application-database.ts"
import {
  ProfileError,
  savedProfile,
  type ProfileRequest,
} from "../contracts/run-profiles.ts"

export async function profiles(input: ProfileRequest) {
  const db = getApplicationDatabase()
  const projectId = input.projectId
  const where = { projectId }
  return db.$transaction(async (tx) => {
    if (
      !(await tx.project.findUnique({
        where: { id: projectId },
        select: { id: true },
      }))
    )
      throw new ProfileError("PROFILE_STALE")
    if (input.action === "delete") {
      const deleted = await tx.runProfile.deleteMany({
        where: { projectId, id: input.id, revision: input.revision },
      })
      if (!deleted.count) throw new ProfileError("PROFILE_STALE")
    }
    if (input.action === "create" || input.action === "update") {
      const ids = input.configuration.steps.map((s) => s.serviceId)
      if (
        (await tx.service.count({ where: { projectId, id: { in: ids } } })) !==
        ids.length
      )
        throw new ProfileError("PROFILE_STALE")
      const data = {
        name: input.name,
        nameKey: input.name.normalize("NFC").toLowerCase(),
        configuration: input.configuration,
      }
      const conflict = await tx.runProfile.findFirst({
        where: { projectId, nameKey: data.nameKey },
        select: { id: true },
      })
      if (conflict && (input.action === "create" || conflict.id !== input.id))
        throw new ProfileError("PROFILE_DUPLICATE")
      if (input.action === "create") {
        if ((await tx.runProfile.count({ where })) >= 16)
          throw new ProfileError("PROFILE_LIMIT")
        await tx.runProfile.create({ data: { projectId, ...data } })
      } else {
        const changed = await tx.runProfile.updateMany({
          where: { projectId, id: input.id, revision: input.revision },
          data: { ...data, revision: { increment: 1 } },
        })
        if (!changed.count) throw new ProfileError("PROFILE_STALE")
      }
    }
    const rows = await tx.runProfile.findMany({
      where,
      orderBy: { nameKey: "asc" },
      select: { id: true, revision: true, name: true, configuration: true },
    })
    return rows.map((row) => savedProfile.parse(row))
  })
}
