import { useable, type Detector, type Mapping } from "../evidence.ts"
import { parseToml, plain, record } from "../parsers.ts"

const frameworks: Record<string, Mapping> = {
  "actix-web": ["Actix Web", "framework"],
  axum: ["Axum", "framework"],
  rocket: ["Rocket", "framework"],
  tokio: ["Tokio", "library"],
  serde: ["Serde", "library"],
}

export const detectRust: Detector = async (evidence) => {
  const { reader } = evidence
  const directory = reader.service
  const manifest = await reader.read(
    directory,
    "Cargo.toml",
    "Cargo manifest",
    true
  )
  const lock = await reader.read(directory, "Cargo.lock", "Cargo lockfile")
  const toolchain = await reader.read(
    directory,
    "rust-toolchain.toml",
    "Rust toolchain",
    true
  )
  const legacy = await reader.read(
    directory,
    "rust-toolchain",
    "Rust toolchain",
    true
  )
  for (const file of [manifest, lock, toolchain, legacy]) {
    if (useable(file)) evidence.technology(["Rust", "language"], file)
  }
  const tool = await parseToml(reader, toolchain)
  const channel = record(tool?.toolchain).channel
  if (toolchain && channel)
    evidence.technology(
      ["Rust toolchain", "runtime"],
      toolchain,
      channel,
      "toolchain.channel"
    )
  const legacyChannel = plain(legacy)?.trim()
  if (legacy && legacyChannel)
    evidence.technology(
      ["Rust toolchain", "runtime"],
      legacy,
      legacyChannel,
      "rust-toolchain"
    )
  if (!useable(manifest)) return
  evidence.technology(["Cargo", "package-manager"], manifest)
  const data = await parseToml(reader, manifest)
  if (!data) return
  const pkg = record(data.package)
  evidence.package(manifest, pkg.name, pkg.version)
  if (pkg["rust-version"])
    evidence.technology(
      ["Rust toolchain", "runtime"],
      manifest,
      pkg["rust-version"],
      "package.rust-version"
    )
  for (const section of [
    "dependencies",
    "dev-dependencies",
    "build-dependencies",
  ]) {
    for (const [name, declaration] of Object.entries(record(data[section]))) {
      const mapping = frameworks[name]
      if (Array.isArray(mapping))
        evidence.technology(
          mapping,
          manifest,
          typeof declaration === "string"
            ? declaration
            : record(declaration).version,
          section
        )
    }
  }
  if (!Object.hasOwn(data, "package") && !Object.hasOwn(data, "workspace"))
    return
  if (Object.hasOwn(data, "workspace"))
    manifest.file.type = "Cargo workspace manifest"
  for (const task of ["build", "test", "check"])
    evidence.suggested(manifest, "cargo", [task], "cargo")
  const hasMain =
    Object.hasOwn(data, "package") &&
    useable(
      await reader.read(directory, "src/main.rs", "Rust binary entry point")
    )
  if (
    (Array.isArray(data.bin) && data.bin.length === 1) ||
    (hasMain && !data.bin && pkg.autobins !== false)
  ) {
    evidence.suggested(manifest, "cargo", ["run"], "cargo")
  }
}
