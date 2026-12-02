import { useable, type Detector } from "../evidence.ts"
import { parse, record } from "../parsers.ts"

export const detectDocker: Detector = async (evidence) => {
  const { reader } = evidence
  const directory = reader.service
  const dockerfile = await reader.read(directory, "Dockerfile", "Dockerfile")
  if (useable(dockerfile))
    evidence.technology(["Docker", "container"], dockerfile)
  for (const name of [
    "compose.yaml",
    "compose.yml",
    "docker-compose.yaml",
    "docker-compose.yml",
  ]) {
    const file = await reader.read(
      directory,
      name,
      "Compose configuration",
      true
    )
    if (!useable(file)) continue
    evidence.technology(["Docker Compose", "container"], file)
    const data = parse(reader, file, "yaml")
    if (!data) continue
    for (const [service, definition] of Object.entries(record(data.services))) {
      if (
        /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(service) &&
        definition &&
        typeof definition === "object"
      ) {
        evidence.composeService(file, service)
      }
    }
    // No config preview since Compose resolves external files and environment values.
  }
}
