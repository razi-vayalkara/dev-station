import assert from "node:assert/strict"
import test from "node:test"

import {
  MAX_PRE_COMMANDS,
  serviceCreateSchema,
  serviceUpdateSchema,
} from "../../lib/contracts/services.js"
import {
  createCommandPreview,
  resolveServiceArguments,
} from "../../lib/services/configuration.js"

function configuration(overrides: Record<string, unknown> = {}) {
  return {
    name: "Web",
    category: "FRONTEND",
    workingDirectory: "C:\\Work Space\\日本語",
    executable: "npm",
    arguments: ["run", "dev"],
    configuredPort: null,
    portStrategy: "MONITOR_ONLY",
    portEnvironmentVariable: null,
    portArguments: [],
    ...overrides,
  }
}

test("accepts executable names and absolute paths while rejecting shell expressions", () => {
  for (const executable of [
    "npm",
    "npm.cmd",
    "C:\\Program Files\\nodejs\\node.exe",
  ])
    assert.equal(
      serviceCreateSchema.safeParse(configuration({ executable })).success,
      true
    )
  for (const executable of ["", "npm run dev", "npm|more", "node\n.exe"])
    assert.equal(
      serviceCreateSchema.safeParse(configuration({ executable })).success,
      false
    )
})

test("preserves ordered arguments containing spaces, quotes, paths, and empty values", () => {
  const arguments_ = [
    "--label",
    "two words",
    'say "hello"',
    "C:\\Program Files\\App",
    "",
  ]
  const parsed = serviceCreateSchema.parse(
    configuration({ arguments: arguments_ })
  )
  assert.deepEqual(parsed.arguments, arguments_)
  assert.match(createCommandPreview(parsed), /"two words"/)
})

test("validates port bounds and each consistent strategy", () => {
  assert.equal(
    serviceCreateSchema.safeParse(configuration({ configuredPort: 1 })).success,
    true
  )
  assert.equal(
    serviceCreateSchema.safeParse(configuration({ configuredPort: 65535 }))
      .success,
    true
  )
  for (const port of [0, 65536, 1.5])
    assert.equal(
      serviceCreateSchema.safeParse(configuration({ configuredPort: port }))
        .success,
      false
    )
  assert.equal(
    serviceCreateSchema.safeParse(
      configuration({
        configuredPort: 4000,
        portStrategy: "ENVIRONMENT_VARIABLE",
        portEnvironmentVariable: "PORT",
      })
    ).success,
    true
  )
  assert.equal(
    serviceCreateSchema.safeParse(
      configuration({
        configuredPort: 4000,
        portStrategy: "COMMAND_ARGUMENT",
        portArguments: ["--", "--port", "{{port}}"],
      })
    ).success,
    true
  )
  for (const portArguments of [[], ["--port"], ["{{port}}", "{{port}}"]])
    assert.equal(
      serviceCreateSchema.safeParse(
        configuration({
          configuredPort: 4000,
          portStrategy: "COMMAND_ARGUMENT",
          portArguments,
        })
      ).success,
      false
    )
})

test("resolves command-port arguments deterministically without mutation or duplication", () => {
  const parsed = serviceCreateSchema.parse(
    configuration({
      configuredPort: 4000,
      portStrategy: "COMMAND_ARGUMENT",
      portArguments: ["--", "--port={{port}}"],
    })
  )
  const first = resolveServiceArguments(parsed)
  const second = resolveServiceArguments(parsed)
  assert.deepEqual(first, ["run", "dev", "--", "--port=4000"])
  assert.deepEqual(second, first)
  assert.deepEqual(parsed.arguments, ["run", "dev"])
  assert.deepEqual(parsed.portArguments, ["--", "--port={{port}}"])
})

test("bounds argument counts and lengths without executing commands", () => {
  assert.equal(
    serviceCreateSchema.safeParse(
      configuration({ arguments: Array(129).fill("x") })
    ).success,
    false
  )
  assert.equal(
    serviceCreateSchema.safeParse(
      configuration({ arguments: ["x".repeat(4097)] })
    ).success,
    false
  )
  assert.equal(
    serviceCreateSchema.safeParse(configuration({ arguments: ["\0"] })).success,
    false
  )
})

test("validates command rows and transport size while preserving omitted and empty updates", () => {
  const command = { executable: "npm", arguments: ["run", "build"] }
  assert.deepEqual(serviceCreateSchema.parse(configuration()).preCommands, [])
  assert.deepEqual(serviceUpdateSchema.parse({ name: "New" }), { name: "New" })
  assert.deepEqual(serviceUpdateSchema.parse({ preCommands: [] }), {
    preCommands: [],
  })
  assert.ok(
    serviceCreateSchema.safeParse(
      configuration({ preCommands: [command, command] })
    ).success
  )
  for (const preCommands of [
    [{ ...command, executable: "npm run build" }],
    [{ ...command, arguments: ["a".repeat(4097)] }],
    [{ ...command, arguments: Array(8).fill("日".repeat(1024)) }],
    [{ ...command, arguments: ["\0"] }],
    [{ ...command, workingDirectory: "C:\\Overrides" }],
    Array(MAX_PRE_COMMANDS + 1).fill(command),
  ])
    assert.equal(
      serviceCreateSchema.safeParse(configuration({ preCommands })).success,
      false
    )
  const id = crypto.randomUUID()
  assert.equal(
    serviceCreateSchema.safeParse(
      configuration({ preCommands: [{ ...command, id }] })
    ).success,
    false
  )
  assert.equal(
    serviceUpdateSchema.safeParse({
      preCommands: [
        { ...command, id },
        { ...command, id: id.toUpperCase() },
      ],
    }).success,
    false
  )
})
