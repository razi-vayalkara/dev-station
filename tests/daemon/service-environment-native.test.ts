import "dotenv/config"
import assert from "node:assert/strict"
import { rm } from "node:fs/promises"
import test from "node:test"
import { createTemporaryProjectDirectory } from "./project-fixture.ts"

import { ProcessManager } from "../../daemon/src/process/manager.ts"
import { createDatabaseClient } from "../../lib/persistence/client.ts"
import { validateDatabaseUrl } from "../../lib/persistence/environment.ts"
import {
  loadServiceEnvironment,
  saveServiceEnvironment,
} from "../../lib/persistence/service-environments.ts"

async function eventually(check: () => boolean, timeoutMs = 3_000) {
  const end = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > end)
      throw new Error("Timed out waiting for the native child output.")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test(
  "persisted PostgreSQL profiles reach a real managed Windows child",
  { timeout: 30_000 },
  async () => {
    const root = await createTemporaryProjectDirectory(
      "devstation-persisted-env-fixture-"
    )
    const database = createDatabaseClient(
      validateDatabaseUrl(process.env.TEST_DATABASE_URL, "devstation_test")
    )
    const projectId = crypto.randomUUID()
    const serviceId = crypto.randomUUID()
    const secondServiceId = crypto.randomUUID()
    const program =
      "setInterval(() => console.log(process.env.DEVSTATION_TEST_PROFILE + ':' + process.env.FIXTURE_MARKER), 60)"
    let processes: ProcessManager | undefined
    try {
      await database.project.create({
        data: {
          id: projectId,
          name: "Environment process fixture",
          rootPath: root,
          normalizedRootPath: root.toLowerCase(),
        },
      })
      await database.service.create({
        data: {
          id: serviceId,
          projectId,
          name: "Native child",
          category: "CUSTOM",
          workingDirectory: root,
          executable: process.execPath,
          arguments: ["-e", program],
        },
      })
      await database.service.create({
        data: {
          id: secondServiceId,
          projectId,
          name: "Second native child",
          category: "CUSTOM",
          workingDirectory: root,
          executable: process.execPath,
          arguments: ["-e", program],
        },
      })
      await saveServiceEnvironment(
        projectId,
        serviceId,
        "DEVELOPMENT",
        {
          revision: 0,
          rows: [
            {
              key: "DEVSTATION_TEST_PROFILE",
              value: "development",
              locked: false,
              sensitive: false,
            },
            {
              key: "FIXTURE_MARKER",
              value: "db-one",
              locked: false,
              sensitive: false,
            },
          ],
        },
        database
      )
      await saveServiceEnvironment(
        projectId,
        secondServiceId,
        "TESTING",
        {
          revision: 0,
          rows: [
            {
              key: "DEVSTATION_TEST_PROFILE",
              value: "testing",
              locked: false,
              sensitive: false,
            },
            {
              key: "FIXTURE_MARKER",
              value: "second-child",
              locked: false,
              sensitive: false,
            },
          ],
        },
        database
      )
      await saveServiceEnvironment(
        projectId,
        serviceId,
        "TESTING",
        {
          revision: 0,
          rows: [
            {
              key: "DEVSTATION_TEST_PROFILE",
              value: "testing",
              locked: false,
              sensitive: false,
            },
            {
              key: "FIXTURE_MARKER",
              value: "db-two",
              locked: false,
              sensitive: false,
            },
          ],
        },
        database
      )
      processes = new ProcessManager({
        getProject: async (id) =>
          id === projectId
            ? {
                ...(await database.project.findUniqueOrThrow({
                  where: { id },
                })),
                _count: { services: 2 },
              }
            : null,
        getService: async (owner, id) =>
          database.service.findFirstOrThrow({
            where: { id, projectId: owner },
          }),
        listServices: async (owner) =>
          database.service.findMany({ where: { projectId: owner } }),
        loadEnvironment: (owner, id, profile) =>
          loadServiceEnvironment(owner, id, profile, database),
      })
      assert.equal(
        (await processes.start(projectId, serviceId, "DEVELOPMENT"))
          .launchEnvironment,
        "DEVELOPMENT"
      )
      await eventually(
        () =>
          processes?.registry
            .get(serviceId)
            ?.output.text()
            .includes("development:db-one") ?? false
      )
      await processes.stop(projectId, serviceId)
      assert.equal(
        (await processes.start(projectId, serviceId, "TESTING"))
          .launchEnvironment,
        "TESTING"
      )
      await eventually(
        () =>
          processes?.registry
            .get(serviceId)
            ?.output.text()
            .includes("testing:db-two") ?? false
      )
      const runningExecutionId = processes.registry.get(serviceId)?.executionId
      const testing = await database.serviceEnvironmentVariable.findMany({
        where: { serviceId, environment: "TESTING" },
        orderBy: { position: "asc" },
      })
      await saveServiceEnvironment(
        projectId,
        serviceId,
        "TESTING",
        {
          revision: 1,
          rows: testing.map((row) => ({
            id: row.id,
            key: row.key,
            value: row.key === "FIXTURE_MARKER" ? "db-new" : "testing",
            locked: false,
            sensitive: false,
          })),
        },
        database
      )
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.equal(
        processes.registry.get(serviceId)?.executionId,
        runningExecutionId
      )
      assert.doesNotMatch(
        processes.registry.get(serviceId)?.output.text() ?? "",
        /testing:db-new/
      )
      assert.equal(
        (await processes.restart(projectId, serviceId)).launchEnvironment,
        "TESTING"
      )
      await eventually(
        () =>
          processes?.registry
            .get(serviceId)
            ?.output.text()
            .includes("testing:db-new") ?? false
      )
      assert.notEqual(
        processes.registry.get(serviceId)?.executionId,
        runningExecutionId
      )
      await processes.stop(projectId, serviceId)

      const bulk = await processes.operateProject(projectId, "start", "TESTING")
      assert.equal(bulk.results.length, 2)
      assert.ok(
        bulk.results.every(
          (result) =>
            result.ok && result.runtime?.launchEnvironment === "TESTING"
        )
      )
      await eventually(
        () =>
          (processes?.registry
            .get(serviceId)
            ?.output.text()
            .includes("testing:db-new") ??
            false) &&
          (processes?.registry
            .get(secondServiceId)
            ?.output.text()
            .includes("testing:second-child") ??
            false)
      )
      const firstBulkExecutionId =
        processes.registry.get(serviceId)?.executionId
      await processes.operateProject(projectId, "start", "DEVELOPMENT")
      assert.equal(
        processes.registry.get(serviceId)?.executionId,
        firstBulkExecutionId
      )
      await processes.operateProject(projectId, "stop")
    } finally {
      await processes?.shutdown()
      await database.project.deleteMany({ where: { id: projectId } })
      await database.$disconnect()
      await rm(root, { recursive: true, force: true })
    }
  }
)
