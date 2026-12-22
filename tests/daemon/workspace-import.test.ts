import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import {
  workspaceScanSchema,
  workspacePreviewSchema,
  workspaceImportSchema,
} from "../../lib/contracts/workspace-import.ts"

const rootPath = "C:\\Dév Space\\金"
const review = { scanId: randomUUID(), revision: "a".repeat(64) }
const project = { name: "Gold Store", rootPath }
const configuration = {
  name: "API",
  category: "BACKEND",
  workingDirectory: rootPath,
  executable: "npm",
  arguments: ["run", "dev"],
}
const app = {
  id: randomUUID(),
  name: "API",
  directory: "apps/api",
  repositoryId: null,
  kind: "application",
  confidence: "declared",
  technologies: [],
  commands: [],
  packageManagers: [],
  suggestions: [],
}
const preview = {
  ...review,
  ...project,
  structure: "single",
  status: "complete",
  warnings: [],
  applications: [app],
  repositories: [],
}

test("scan accepts local Unicode paths and bounds recursion", () => {
  assert.equal(workspaceScanSchema.parse({ rootPath }).depth, 6)
  for (const input of [
    { rootPath, depth: 17 },
    { rootPath: "\\\\server\\share" },
    { rootPath, execute: true },
  ])
    assert.equal(workspaceScanSchema.safeParse(input).success, false)
})

test("preview requires coherent references and explains incomplete results", () => {
  workspacePreviewSchema.parse(preview)
  for (const change of [
    { status: "partial" },
    { applications: [app, app] },
    ...[
      { directory: "../api" },
      { directory: "apps\\api" },
      { repositoryId: randomUUID() },
      { environmentValues: {} },
      {
        suggestions: [
          { id: randomUUID(), commandId: review.revision, configuration },
        ],
      },
    ].map((fields) => ({ applications: [{ ...app, ...fields }] })),
  ])
    assert.equal(
      workspacePreviewSchema.safeParse({ ...preview, ...change }).success,
      false
    )
})

test("import validates edits and detects collisions across manual and suggested services", () => {
  const service = { suggestionId: randomUUID(), configuration }
  const selection = { applicationId: app.id, services: [service] }
  const input = {
    ...review,
    requestId: randomUUID(),
    project,
    applications: [selection],
    manualServices: [],
  }
  workspaceImportSchema.parse(input)
  for (const change of [
    { applications: [selection, selection] },
    { manualServices: [{ ...configuration, name: "api" }] },
    {
      manualServices: [
        { ...configuration, name: "Web", portStrategy: "COMMAND_ARGUMENT" },
      ],
    },
    { revision: "stale" },
    { install: true },
  ])
    assert.equal(
      workspaceImportSchema.safeParse({ ...input, ...change }).success,
      false
    )
})
