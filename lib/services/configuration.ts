import {
  PORT_PLACEHOLDER,
  serviceConfigurationSchema,
  type ServiceConfiguration,
} from "../contracts/services.ts"

export function resolveServiceArguments(
  configuration: Pick<
    ServiceConfiguration,
    "arguments" | "configuredPort" | "portStrategy" | "portArguments"
  >
): string[] {
  const base = [...configuration.arguments]
  if (configuration.portStrategy !== "COMMAND_ARGUMENT") return base
  if (configuration.configuredPort === null)
    throw new Error("A configured port is required.")
  return base.concat(
    configuration.portArguments.map((argument) =>
      argument.replace(PORT_PLACEHOLDER, String(configuration.configuredPort))
    )
  )
}

function previewArgument(argument: string): string {
  return argument === "" || /[\s"]/u.test(argument)
    ? JSON.stringify(argument)
    : argument
}

export function createCommandPreview(
  configuration: Pick<
    ServiceConfiguration,
    | "executable"
    | "arguments"
    | "configuredPort"
    | "portStrategy"
    | "portArguments"
  >
): string {
  return previewStructuredCommand(
    configuration.executable,
    resolveServiceArguments(configuration)
  )
}

export function previewStructuredCommand(
  executable: string,
  args: readonly string[]
): string {
  return [executable, ...args].map(previewArgument).join(" ")
}

export function parseServiceConfiguration(
  value: unknown
): ServiceConfiguration {
  return serviceConfigurationSchema.parse(value)
}
