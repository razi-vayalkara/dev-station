import { useable, type Detector } from "../evidence.ts"
import { parse, record } from "../parsers.ts"

export const detectFlutter: Detector = async (evidence) => {
  const { reader } = evidence
  const manifest = await reader.read(
    reader.service,
    "pubspec.yaml",
    "Dart package",
    true
  )
  for (const [name, type] of [
    ["pubspec.lock", "Pub lockfile"],
    ["analysis_options.yaml", "Dart analysis configuration"],
    [".metadata", "Flutter metadata"],
  ])
    await reader.read(reader.service, name, type)
  if (!useable(manifest)) return
  const data = parse(reader, manifest, "yaml")
  evidence.technology(["Dart", "language"], manifest)
  if (!data) return
  evidence.package(manifest, data.name, data.version)
  const environment = record(data.environment)
  if (typeof environment.sdk === "string")
    evidence.technology(
      ["Dart SDK", "runtime", "dart-sdk"],
      manifest,
      environment.sdk,
      "environment.sdk"
    )
  const flutter =
    record(record(data.dependencies).flutter).sdk === "flutter" ||
    record(record(data.dev_dependencies).flutter_test).sdk === "flutter" ||
    typeof environment.flutter === "string" ||
    Object.hasOwn(data, "flutter")
  if (flutter)
    evidence.technology(
      ["Flutter", "framework"],
      manifest,
      environment.flutter,
      typeof environment.flutter === "string"
        ? "environment.flutter"
        : undefined
    )
  for (const section of ["dependencies", "dev_dependencies"]) {
    const entries = record(data[section])
    for (const [key, name] of [
      ["riverpod", "Riverpod"],
      ["flutter_riverpod", "Flutter Riverpod"],
      ["provider", "Provider"],
      ["dio", "Dio"],
      ["go_router", "GoRouter"],
    ]) {
      if (Object.hasOwn(entries, key))
        evidence.technology([name, "library"], manifest, entries[key], section)
    }
  }
  const cli = flutter ? "flutter" : "dart"
  evidence.suggested(manifest, cli, ["pub", "get"], "pub")
  evidence.suggested(manifest, cli, ["analyze"])
  if (flutter || Object.hasOwn(record(data.dev_dependencies), "test"))
    evidence.suggested(manifest, cli, ["test"])
  if (
    flutter &&
    useable(
      await reader.read(reader.service, "lib/main.dart", "Flutter entry point")
    )
  ) {
    evidence.suggested(manifest, cli, ["run"])
  }
}
