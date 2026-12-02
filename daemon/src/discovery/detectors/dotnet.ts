import { useable, type Detector } from "../evidence.ts"
import { parse, record } from "../parsers.ts"

export const detectDotnet: Detector = async (evidence) => {
  const { reader } = evidence
  const directory = reader.service
  const sdk = await reader.read(
    directory,
    "global.json",
    ".NET SDK settings",
    true
  )
  if (useable(sdk)) {
    const data = parse(reader, sdk, "json")
    const runtime = record(data?.sdk).version
    evidence.technology(
      [".NET SDK", "runtime", "dotnet-sdk"],
      sdk,
      runtime,
      runtime ? "sdk.version" : undefined
    )
  }
  for (const name of [
    "Directory.Build.props",
    "Directory.Build.targets",
    "Directory.Packages.props",
  ]) {
    await reader.read(directory, name, "MSBuild configuration")
  }
  const targets = []
  for (const name of await reader.listProjects(directory)) {
    const language = /\.csproj$/i.test(name)
      ? "C#"
      : /\.fsproj$/i.test(name)
        ? "F#"
        : null
    const file = await reader.read(
      directory,
      name,
      language ? language + " project" : ".NET solution"
    )
    if (!useable(file)) continue
    evidence.technology([".NET", "runtime", "dotnet"], file)
    if (language)
      evidence.technology(
        [language, "language", language === "C#" ? "csharp" : "fsharp"],
        file
      )
    targets.push({ name, file })
  }
  if (targets.length > 1)
    reader.warn("MULTIPLE_DOTNET_TARGETS", reader.relative(directory))
  if (targets.length !== 1) return
  const [{ name, file }] = targets
  if (/^[\w.][\w.-]{0,240}$/.test(name)) {
    for (const action of ["build", "test"])
      evidence.suggested(file, "dotnet", [action, "./" + name])
  }
}
