import { useable, type Detector } from "../evidence.ts"
import { parse, record } from "../parsers.ts"

export const detectPhp: Detector = async (evidence) => {
  const { reader } = evidence
  const directory = reader.service
  const manifest = await reader.read(
    directory,
    "composer.json",
    "Composer package",
    true
  )
  const lock = await reader.read(
    directory,
    "composer.lock",
    "Composer lockfile"
  )
  await reader.read(directory, "artisan", "Laravel console entry point")
  await reader.read(directory, "symfony.lock", "Symfony Flex lockfile")
  for (const file of [manifest, lock]) {
    if (!useable(file)) continue
    evidence.technology(["PHP", "language"], file)
    evidence.technology(["Composer", "package-manager"], file)
  }
  const data = parse(reader, manifest, "json")
  if (!manifest || !data) return
  evidence.package(manifest, data.name, data.version)
  for (const section of ["require", "require-dev"]) {
    const dependencies = record(data[section])
    if (typeof dependencies.php === "string")
      evidence.technology(
        ["PHP", "runtime", "php-runtime"],
        manifest,
        dependencies.php,
        section + ".php"
      )
    for (const [key, name] of [
      ["laravel/framework", "Laravel"],
      ["symfony/framework-bundle", "Symfony"],
      ["symfony/symfony", "Symfony"],
    ]) {
      if (typeof dependencies[key] === "string")
        evidence.technology(
          [name, "framework"],
          manifest,
          dependencies[key],
          section
        )
    }
  }
  for (const [name, value] of Object.entries(record(data.scripts))) {
    if (
      (typeof value === "string" && value.trim()) ||
      (Array.isArray(value) &&
        value.length &&
        value.every((line) => typeof line === "string" && line.trim()))
    ) {
      evidence.declared(
        manifest,
        reader.relative(directory),
        name,
        "composer",
        true
      )
    } else reader.warn("INVALID_COMMAND_DECLARATION", manifest.file.path)
  }
  evidence.suggested(manifest, "composer", ["validate"], "composer")
}
