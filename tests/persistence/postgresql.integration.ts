import "dotenv/config"

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { after, before, test } from "node:test"

import type { Prisma, Project } from "@/generated/prisma/client"
import { PortStrategy, ServiceCategory } from "@/generated/prisma/enums"
import {
  createDatabaseClient,
  getDatabaseClient,
} from "@/lib/persistence/client"
import { validateDatabaseUrl } from "@/lib/persistence/environment"
import {
  createProject,
  findProjectByPath,
  findProjectWithServices,
  getProject,
  listProjects,
  removeProject,
  updateProject,
} from "@/lib/persistence/projects"
import {
  createService,
  getService,
  listServices,
  removeService,
  updateService,
} from "@/lib/persistence/services"
import {
  listServiceEnvironment,
  loadServiceEnvironment,
  revealServiceEnvironmentValue,
  saveServiceEnvironment,
  setServiceEnvironmentLock,
} from "@/lib/persistence/service-environments"

const testDatabaseName = "devstation_test"
const database = createDatabaseClient(
  validateDatabaseUrl(process.env.TEST_DATABASE_URL, testDatabaseName)
)

before(async () => {
  const [target] = await database.$queryRaw<{ name: string }[]>`
    SELECT current_database() AS name
  `
  assert.equal(target?.name, testDatabaseName)
})

after(async () => {
  await database.$disconnect()
})

function projectInput() {
  return {
    name: "Persistence test",
    rootPath: `c:/DevStationIntegration/${randomUUID()}/temp/../App/`,
  }
}

async function withProject(run: (project: Project) => Promise<void>) {
  const project = await createProject(projectInput(), database)

  try {
    await run(project)
  } finally {
    await database.project.deleteMany({ where: { id: project.id } })
  }
}

function serviceInput(projectId: string): Prisma.ServiceUncheckedCreateInput {
  return {
    projectId,
    name: "Test service",
    category: ServiceCategory.CUSTOM,
    workingDirectory: ".",
    executable: "node",
  }
}

test("creates, retrieves, updates, and deletes a project with a normalized Windows path", async () => {
  await withProject(async (project) => {
    assert.match(project.rootPath, /^C:\\DevStationIntegration\\[^\\]+\\App$/)
    assert.equal(project.normalizedRootPath, project.rootPath.toLowerCase())
    const alternate = project.rootPath.toUpperCase().replaceAll("\\", "/") + "/"
    assert.equal((await findProjectByPath(alternate, database))?.id, project.id)

    const updated = await database.project.update({
      where: { id: project.id },
      data: { name: "Updated project", description: "Updated description" },
    })
    assert.equal(updated.name, "Updated project")
    assert.equal(updated.description, "Updated description")
    assert.deepEqual(await findProjectByPath(alternate, database), updated)

    await database.project.delete({ where: { id: project.id } })
    assert.equal(await findProjectByPath(alternate, database), null)
  })
})

test("environment profiles persist independently with encrypted secrets, revisions, locking, and cascade", async () => {
  await withProject(async (project) => {
    const service = await database.service.create({
      data: serviceInput(project.id),
    })
    const development = await saveServiceEnvironment(
      project.id,
      service.id,
      "DEVELOPMENT",
      {
        revision: 0,
        rows: [
          {
            key: "PROFILE",
            value: "development",
            locked: false,
            sensitive: false,
          },
          {
            key: "SECRET",
            value: "credential marker",
            locked: false,
            sensitive: true,
          },
        ],
      },
      database
    )
    const testing = await saveServiceEnvironment(
      project.id,
      service.id,
      "TESTING",
      {
        revision: 0,
        rows: [
          { key: "PROFILE", value: "testing", locked: false, sensitive: false },
        ],
      },
      database
    )
    assert.equal(development.revision, 1)
    assert.equal(testing.revision, 1)
    assert.equal(development.rows[1].value, undefined)
    const secret = development.rows[1]
    assert.equal(
      (
        await revealServiceEnvironmentValue(
          project.id,
          service.id,
          "DEVELOPMENT",
          secret.id,
          database
        )
      ).value,
      "credential marker"
    )
    assert.deepEqual(
      await loadServiceEnvironment(project.id, service.id, "TESTING", database),
      { PROFILE: "testing" }
    )
    const stored = await database.serviceEnvironmentVariable.findUniqueOrThrow({
      where: { id: secret.id },
    })
    assert.equal(stored.encryptedValue.includes("credential marker"), false)
    await assert.rejects(
      database.serviceEnvironmentVariable.create({
        data: {
          serviceId: service.id,
          environment: "DEVELOPMENT",
          key: "profile",
          normalizedKey: "PROFILE",
          encryptedValue: stored.encryptedValue,
          position: 9,
        },
      }),
      { code: "P2002" }
    )
    const other = await database.service.create({
      data: { ...serviceInput(project.id), name: "Other service" },
    })
    await assert.rejects(
      revealServiceEnvironmentValue(
        project.id,
        other.id,
        "DEVELOPMENT",
        secret.id,
        database
      ),
      { code: "INVALID_ROW" }
    )
    await assert.rejects(
      saveServiceEnvironment(
        project.id,
        service.id,
        "DEVELOPMENT",
        { revision: 0, rows: [] },
        database
      ),
      { code: "ENVIRONMENT_CONFLICT" }
    )
    const locked = await setServiceEnvironmentLock(
      project.id,
      service.id,
      "DEVELOPMENT",
      secret.id,
      true,
      development.revision,
      database
    )
    await assert.rejects(
      setServiceEnvironmentLock(
        project.id,
        service.id,
        "DEVELOPMENT",
        secret.id,
        false,
        development.revision,
        database
      ),
      { code: "ENVIRONMENT_CONFLICT" }
    )
    await assert.rejects(
      saveServiceEnvironment(
        project.id,
        service.id,
        "DEVELOPMENT",
        {
          revision: locked.revision,
          rows: [
            {
              id: development.rows[0].id,
              key: "PROFILE",
              locked: false,
              sensitive: false,
            },
          ],
        },
        database
      ),
      { code: "LOCKED_ROW" }
    )
    const unlocked = await setServiceEnvironmentLock(
      project.id,
      service.id,
      "DEVELOPMENT",
      secret.id,
      false,
      locked.revision,
      database
    )
    const saved = await saveServiceEnvironment(
      project.id,
      service.id,
      "DEVELOPMENT",
      {
        revision: unlocked.revision,
        rows: [
          {
            id: development.rows[0].id,
            key: "PROFILE",
            locked: false,
            sensitive: false,
          },
          { id: secret.id, key: "SECRET", locked: false, sensitive: true },
        ],
      },
      database
    )
    assert.equal(saved.rows[0].id, development.rows[0].id)
    assert.equal(
      (
        await listServiceEnvironment(
          project.id,
          service.id,
          "DEVELOPMENT",
          database
        )
      ).rows.length,
      2
    )
    await database.service.delete({ where: { id: service.id } })
    assert.equal(
      await database.serviceEnvironmentVariable.count({
        where: { serviceId: service.id },
      }),
      0
    )
  })
})

test("rejects duplicate normalized paths and invalid or blank project fields", async () => {
  await withProject(async (project) => {
    const alternate = project.rootPath.toLowerCase().replaceAll("\\", "/") + "/"
    const input = { name: "Duplicate project", rootPath: alternate }
    await assert.rejects(
      async () => {
        const duplicate = await createProject(input, database)
        await database.project.delete({ where: { id: duplicate.id } })
      },
      { code: "PROJECT_ALREADY_EXISTS" }
    )
    for (const rootPath of [" ", "relative/project"]) {
      await assert.rejects(
        createProject({ ...input, rootPath }, database),
        /Project root/
      )
    }
    for (const data of [
      { name: "" },
      { name: "   " },
      { name: "\t\n" },
      { rootPath: "" },
      { rootPath: "\t" },
      { normalizedRootPath: "" },
      { normalizedRootPath: "\n" },
    ]) {
      await assert.rejects(
        database.project.update({ where: { id: project.id }, data }),
        /Project_(name|root_paths)_not_blank/
      )
    }
  })
})

test("lists, retrieves, updates, and removes registrations through application persistence", async () => {
  await withProject(async (project) => {
    assert.ok(
      (await listProjects(database)).some(({ id }) => id === project.id)
    )
    assert.equal((await getProject(project.id, database))?.id, project.id)
    const updated = await updateProject(
      project.id,
      { name: "Application update", description: null },
      database
    )
    assert.equal(updated.name, "Application update")
    assert.equal(updated._count.services, 0)
    await removeProject(project.id, database)
    assert.equal(await getProject(project.id, database), null)
    await assert.rejects(removeProject(project.id, database), {
      code: "PROJECT_NOT_FOUND",
    })
  })
})

test("protects root relocation and removal when services are configured", async () => {
  await withProject(async (project) => {
    await database.service.create({ data: serviceInput(project.id) })
    await assert.rejects(
      updateProject(
        project.id,
        { rootPath: `C:\\Other\\${randomUUID()}` },
        database
      ),
      { code: "PROJECT_HAS_SERVICES" }
    )
    await assert.rejects(removeProject(project.id, database), {
      code: "PROJECT_HAS_SERVICES",
    })
  })
})

test("protects concurrent registration with the database uniqueness constraint", async () => {
  const input = projectInput()
  const results = await Promise.allSettled([
    createProject(input, database),
    createProject(
      {
        ...input,
        rootPath: input.rootPath.toUpperCase().replaceAll("\\", "/"),
      },
      database
    ),
  ])
  const created = results.filter(
    (result): result is PromiseFulfilledResult<Project> =>
      result.status === "fulfilled"
  )
  try {
    assert.equal(created.length, 1)
    const rejected = results.find((result) => result.status === "rejected")
    assert.ok(rejected && rejected.status === "rejected")
    assert.equal(rejected.reason.code, "PROJECT_ALREADY_EXISTS")
  } finally {
    await database.project.deleteMany({
      where: { id: { in: created.map((result) => result.value.id) } },
    })
  }
})

test("loads all service categories through the parent and preserves argument order", async () => {
  await withProject(async (project) => {
    const args = ["--label", "two words", "", "--label", "last"]
    const categories = Object.values(ServiceCategory)
    await database.service.createMany({
      data: categories.map((category) => ({
        ...serviceInput(project.id),
        name: category,
        category,
        arguments: args,
      })),
    })

    const stored = await findProjectWithServices(project.id, database)
    assert.ok(stored)
    assert.deepEqual(
      stored.services.map(({ category }) => category).sort(),
      categories.sort()
    )
    for (const service of stored.services) {
      assert.deepEqual(service.arguments, args)
      assert.equal(service.configuredPort, null)
      assert.equal(service.portStrategy, PortStrategy.MONITOR_ONLY)
    }
  })
})

test("persists valid port boundaries and each port configuration strategy", async () => {
  await withProject(async (project) => {
    const settings = [
      {
        configuredPort: 1,
        portStrategy: PortStrategy.ENVIRONMENT_VARIABLE,
        portEnvironmentVariable: "PORT",
        portArguments: [],
      },
      {
        configuredPort: 65535,
        portStrategy: PortStrategy.COMMAND_ARGUMENT,
        portEnvironmentVariable: null,
        portArguments: ["--", "--port", "{{port}}"],
      },
      {
        configuredPort: 3000,
        portStrategy: PortStrategy.MONITOR_ONLY,
        portEnvironmentVariable: null,
        portArguments: [],
      },
    ]
    for (const setting of settings) {
      const { id } = await database.service.create({
        data: {
          ...serviceInput(project.id),
          name: setting.portStrategy,
          ...setting,
        },
      })
      const stored = await database.service.findUniqueOrThrow({ where: { id } })
      for (const key of Object.keys(setting) as (keyof typeof setting)[]) {
        assert.deepEqual(stored[key], setting[key])
      }
    }
  })
})

test("rejects out-of-range ports, inconsistent settings, and blank service fields", async () => {
  await withProject(async (project) => {
    const { id } = await database.service.create({
      data: serviceInput(project.id),
    })
    const env = {
      portStrategy: PortStrategy.ENVIRONMENT_VARIABLE,
      configuredPort: 3000,
      portEnvironmentVariable: "PORT",
    }
    const arg = {
      portStrategy: PortStrategy.COMMAND_ARGUMENT,
      configuredPort: 3000,
      portArguments: ["--port", "{{port}}"],
    }
    const invalidConfigurations = [
      { portEnvironmentVariable: "PORT" },
      { portArguments: ["--port", "{{port}}"] },
      { ...env, configuredPort: null },
      { ...env, portEnvironmentVariable: null },
      { ...env, portEnvironmentVariable: " " },
      { ...env, portEnvironmentVariable: "\t" },
      { ...env, portArguments: ["{{port}}"] },
      { ...arg, configuredPort: null },
      { ...arg, portArguments: [] },
      { ...arg, portEnvironmentVariable: "PORT" },
    ]

    for (const configuredPort of [-1, 0, 65536]) {
      await assert.rejects(
        database.service.update({ where: { id }, data: { configuredPort } }),
        /Service_configured_port_range/
      )
    }
    for (const data of invalidConfigurations) {
      await assert.rejects(
        database.service.update({ where: { id }, data }),
        /Service_port_configuration/
      )
    }
    for (const data of [
      { name: " " },
      { name: "\t" },
      { workingDirectory: "" },
      { workingDirectory: "\n" },
      { executable: " " },
      { executable: "\r\n" },
    ]) {
      await assert.rejects(
        database.service.update({ where: { id }, data }),
        /Service_required_text_not_blank/
      )
    }
  })
})

test("enforces service name uniqueness per project and rejects a missing parent", async () => {
  await withProject(async (first) => {
    await withProject(async (second) => {
      const firstService = await database.service.create({
        data: serviceInput(first.id),
      })
      const secondService = await database.service.create({
        data: serviceInput(second.id),
      })
      await assert.rejects(
        database.service.update({
          where: { id: secondService.id },
          data: { projectId: first.id },
        }),
        { code: "P2002" }
      )
      try {
        await assert.rejects(
          database.service.update({
            where: { id: firstService.id },
            data: { projectId: randomUUID() },
          }),
          { code: "P2003" }
        )
      } finally {
        await database.service.deleteMany({ where: { id: firstService.id } })
      }
    })
  })
})

test("cascades project deletion to its services", async () => {
  await withProject(async (project) => {
    const service = await database.service.create({
      data: serviceInput(project.id),
    })
    try {
      await database.project.delete({ where: { id: project.id } })
      assert.equal(
        await database.service.findUnique({ where: { id: service.id } }),
        null
      )
    } finally {
      await database.service.deleteMany({ where: { id: service.id } })
    }
  })
})

test("reuses the process-scoped Prisma client", async () => {
  const originalUrl = process.env.DATABASE_URL
  process.env.DATABASE_URL = "postgresql://127.0.0.1:1/devstation"
  try {
    const client = getDatabaseClient()
    try {
      assert.strictEqual(getDatabaseClient(), client)
    } finally {
      await client.$disconnect()
    }
  } finally {
    if (originalUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = originalUrl
  }
})

test("manages project-scoped services through application persistence", async () => {
  await withProject(async (first) => {
    await withProject(async (second) => {
      const created = await createService(
        first.id,
        {
          name: "Web",
          category: ServiceCategory.FRONTEND,
          workingDirectory: first.rootPath,
          executable: "npm",
          arguments: ["run", "dev", "two words"],
          configuredPort: 4000,
          portStrategy: PortStrategy.COMMAND_ARGUMENT,
          portEnvironmentVariable: null,
          portArguments: ["--", "--port", "{{port}}"],
        },
        database
      )
      assert.equal(
        (await getService(first.id, created.id, database)).id,
        created.id
      )
      assert.deepEqual((await listServices(first.id, database))[0]?.arguments, [
        "run",
        "dev",
        "two words",
      ])
      const updated = await updateService(
        first.id,
        created.id,
        { name: "Web updated", configuredPort: 4100 },
        database
      )
      assert.equal(updated.configuredPort, 4100)
      await assert.rejects(getService(second.id, created.id, database), {
        code: "SERVICE_NOT_FOUND",
      })
      await assert.rejects(
        createService(
          first.id,
          { ...created, id: undefined, name: "Web updated" },
          database
        ),
        { code: "SERVICE_ALREADY_EXISTS" }
      )
      await removeService(first.id, created.id, database)
      await assert.rejects(getService(first.id, created.id, database), {
        code: "SERVICE_NOT_FOUND",
      })
      assert.equal((await getProject(first.id, database))?._count.services, 0)
    })
  })
})

test("persists ordered pre-commands atomically with stable service-scoped identities", async () => {
  await withProject(async (project) => {
    const base = {
      name: "Ordered commands",
      category: ServiceCategory.CUSTOM,
      workingDirectory: project.rootPath,
      executable: "node",
      arguments: ["main"],
      configuredPort: null,
      portStrategy: PortStrategy.MONITOR_ONLY,
      portEnvironmentVariable: null,
      portArguments: [],
    }
    const legacy = await database.service.create({
      data: { ...base, name: "Legacy", projectId: project.id },
    })
    assert.deepEqual(
      (await getService(project.id, legacy.id, database)).preCommands,
      []
    )
    const duplicate = { executable: "npm.cmd", arguments: ["run", "build"] }
    const custom = {
      executable: "C:\\Program Files\\Fixture\\custom.exe",
      arguments: ["", "two words", '"quoted"', "C:\\path\\", "日本語"],
    }
    const created = await createService(
      project.id,
      {
        ...base,
        preCommands: [duplicate, custom, duplicate],
      },
      database
    )
    const [first, second, third] = created.preCommands
    assert.notEqual(first.id, third.id)
    assert.deepEqual(
      created.preCommands.map(({ executable, arguments: args }) => ({
        executable,
        arguments: args,
      })),
      [duplicate, custom, duplicate]
    )
    assert.deepEqual(
      (await getService(project.id, created.id, database)).preCommands,
      [first, second, third]
    )
    const other = await createService(
      project.id,
      { ...base, name: "Other", preCommands: [duplicate] },
      database
    )
    await assert.rejects(
      updateService(
        project.id,
        created.id,
        {
          name: "Must roll back",
          preCommands: [other.preCommands[0], first],
        },
        database
      ),
      { code: "INVALID_PRE_COMMANDS" }
    )
    await assert.rejects(
      updateService(
        project.id,
        created.id,
        {
          name: other.name,
          preCommands: [third, second],
        },
        database
      ),
      { code: "SERVICE_ALREADY_EXISTS" }
    )
    const unchanged = await getService(project.id, created.id, database)
    assert.equal(unchanged.name, base.name)
    assert.deepEqual(unchanged.preCommands, [first, second, third])
    await assert.rejects(
      database.servicePreCommand.create({
        data: { ...duplicate, serviceId: created.id, position: 1 },
      }),
      { code: "P2002" }
    )
    await assert.rejects(
      database.servicePreCommand.create({
        data: { ...duplicate, serviceId: created.id, position: -1 },
      })
    )
    assert.deepEqual(
      (
        await updateService(
          project.id,
          created.id,
          { name: "Renamed" },
          database
        )
      ).preCommands,
      [first, second, third]
    )
    assert.deepEqual(
      (
        await updateService(
          project.id,
          created.id,
          {
            preCommands: [third, first, second],
          },
          database
        )
      ).preCommands,
      [third, first, second]
    )
    assert.deepEqual(
      (
        await updateService(
          project.id,
          created.id,
          {
            preCommands: [third, second],
          },
          database
        )
      ).preCommands,
      [third, second]
    )
    assert.deepEqual(
      (
        await updateService(
          project.id,
          created.id,
          { preCommands: [] },
          database
        )
      ).preCommands,
      []
    )
    assert.deepEqual(
      (await getService(project.id, created.id, database)).arguments,
      base.arguments
    )
    await removeService(project.id, other.id, database)
    assert.equal(
      await database.servicePreCommand.count({
        where: { serviceId: other.id },
      }),
      0
    )
  })
})

test("standalone verification exits promptly on a failed connection without printing credentials", () => {
  const password = randomUUID()
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/verify-database.ts"],
    {
      env: {
        ...process.env,
        DATABASE_URL: `postgresql://verification:${password}@127.0.0.1:1/devstation`,
      },
      encoding: "utf8",
      timeout: 10000,
    }
  )
  assert.ifError(result.error)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Database verification failed/)
  assert.equal((result.stdout + result.stderr).includes(password), false)
})
