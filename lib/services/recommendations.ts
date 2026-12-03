import type { DirectoryDiscoveryEvidence } from "../contracts/discovery.ts"
import {
  executableSchema,
  type ServiceCategory,
} from "../contracts/services.ts"

export type CommandChoice = {
  id: string
  label: string
  executable: string
  args: string[]
  group: "Declared project commands" | "Suggested commands"
}

export function configurationCommands(
  discovery: DirectoryDiscoveryEvidence | undefined,
  preparation = false
): CommandChoice[] {
  if (!discovery) return []
  const options = discovery.commands.flatMap<CommandChoice>((command) => {
    const invocation = command.invocation
    if (
      command.cwd !== discovery.cwd ||
      command.category === "configured" ||
      command.confidence === "ambiguous" ||
      !invocation ||
      !executableSchema.safeParse(invocation.executable).success
    )
      return []
    return [
      {
        id: command.id,
        label: invocation.args.join(" ") || command.name,
        executable: invocation.executable,
        args: invocation.args,
        group:
          command.category === "declared"
            ? "Declared project commands"
            : "Suggested commands",
      },
    ]
  })
  const manager = discovery.packageManagers.find(
    ({ cwd, status }) => cwd === discovery.cwd && status !== "ambiguous"
  )?.manager
  if (preparation && manager)
    options.push({
      id: "package-install",
      label: "install",
      executable: manager,
      args: ["install"],
      group: "Suggested commands",
    })
  return options
}

const frontendFrameworks = new Set([
  "nextjs",
  "nuxt",
  "vue",
  "svelte",
  "sveltekit",
  "angular",
  "astro",
  "remix",
  "vite",
])
const backendFrameworks = new Set([
  "nestjs",
  "express",
  "fastify",
  "koa",
  "hono",
])
const incompleteEvidence = new Set([
  "RESPONSE_LIMIT",
  "COMMAND_LIMIT",
  "ANCESTOR_LIMIT",
  "WARNING_LIMIT",
  "PACKAGE_MANAGER_CONFLICT",
])

export function recommendRunCommand(
  discovery: DirectoryDiscoveryEvidence | undefined,
  category: ServiceCategory
) {
  if (
    !discovery ||
    category === "DATABASE" ||
    discovery.warnings.some(({ code }) => incompleteEvidence.has(code))
  )
    return
  const available = new Set<string>(
    discovery.executables
      .filter(({ status }) => status === "resolvable")
      .map(({ executable }) => executable)
  )
  const localEvidence = discovery.technologies.filter(
    ({ source }) =>
      (source.includes("/")
        ? source.slice(0, source.lastIndexOf("/"))
        : ".") === discovery.cwd
  )
  const frontend = localEvidence.some(({ id }) => frontendFrameworks.has(id))
  const backend = localEvidence.some(({ id }) => backendFrameworks.has(id))
  const nodeTasks =
    category === "WORKER"
      ? ["worker:dev", "start:worker", "worker"]
      : category === "FRONTEND" && !frontend && backend
        ? []
        : category === "BACKEND" && frontend && !backend
          ? []
          : backend && !(frontend && category === "FRONTEND")
            ? ["start:dev", "dev", "start"]
            : ["dev", "start"]
  const manager = discovery.packageManagers.find(
    ({ cwd, status }) => cwd === discovery.cwd && status !== "ambiguous"
  )?.manager
  const options = configurationCommands(discovery).filter(({ executable }) =>
    available.has(executable)
  )
  const declared = nodeTasks
    .map((task) =>
      options.find(
        ({ executable, args, group }) =>
          executable === manager &&
          group === "Declared project commands" &&
          args.length === 2 &&
          args[0] === "run" &&
          args[1] === task
      )
    )
    .find((command) => command !== undefined)
  const flutter =
    category === "CUSTOM" || category === "FRONTEND"
      ? options.find(
          ({ executable, args }) =>
            executable === "flutter" && args.length === 1 && args[0] === "run"
        )
      : undefined
  const cargo =
    category === "CUSTOM" || category === "BACKEND"
      ? options.find(
          ({ executable, args }) =>
            executable === "cargo" && args.length === 1 && args[0] === "run"
        )
      : undefined
  const choices = [declared, flutter, cargo].filter(Boolean)
  return choices.length === 1 ? choices[0] : undefined
}
