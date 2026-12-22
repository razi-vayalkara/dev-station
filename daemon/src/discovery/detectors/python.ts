import { setImmediate } from "node:timers/promises"
import { useable, type Detector, type Evidence } from "../evidence.ts"
import type { Manifest } from "../manifest-reader.ts"
import { parseToml, plain, record } from "../parsers.ts"

const frameworks: Record<string, string> = {
  django: "Django",
  flask: "Flask",
  fastapi: "FastAPI",
  streamlit: "Streamlit",
  uvicorn: "Uvicorn",
}

function framework(
  evidence: Evidence,
  file: Manifest,
  name: string,
  constraint: unknown,
  provenance: string
) {
  const label = frameworks[name.toLowerCase()]
  if (typeof label === "string")
    evidence.technology([label, "framework"], file, constraint, provenance)
}

function requirement(line: string) {
  // Consume each token once. Whitespace between tokens belongs to neither token.
  const trimmed = line.trim()
  const name = /^[a-z][\w.-]*/i.exec(trimmed)?.[0]
  if (!name) return null
  let rest = trimmed.slice(name.length)
  if (rest.startsWith("[")) {
    const end = rest.indexOf("]")
    if (end === -1) return null
    const extras = rest.slice(1, end).split(",")
    if (!extras.every((extra) => /^[a-z0-9][\w.-]*$/i.test(extra.trim())))
      return null
    rest = rest.slice(end + 1)
  }
  const marker = rest.indexOf(";")
  const comment = rest.indexOf("#")
  if (
    comment !== -1 &&
    (marker === -1 || comment < marker) &&
    !/\s/.test(rest[comment - 1] ?? "")
  )
    return null
  const suffix = Math.min(
    marker === -1 ? rest.length : marker,
    comment === -1 ? rest.length : comment
  )
  const constraint = rest.slice(0, suffix).trim()
  if (
    marker === suffix &&
    !rest.slice(marker + 1, comment > marker ? comment : undefined).trim()
  )
    return null
  if (
    constraint &&
    !constraint
      .split(",")
      .every((part) =>
        /^(?:===|==|!=|~=|<=|>=|<|>)[ \t]*[a-z0-9.*+!_-]+$/i.test(part.trim())
      )
  )
    return null
  return { name, constraint: constraint || undefined }
}

async function requirements(
  evidence: Evidence,
  file: Manifest,
  list: unknown[],
  provenance: string
) {
  const { check } = evidence.reader
  check()
  for (const [index, line] of list.entries()) {
    if (index > 0 && index % 256 === 0) await setImmediate()
    check()
    if (typeof line !== "string") continue
    const parsed = requirement(line)
    if (parsed)
      framework(evidence, file, parsed.name, parsed.constraint, provenance)
  }
}

export const detectPython: Detector = async (evidence) => {
  const { reader } = evidence
  const directory = reader.service
  const project = await reader.read(
    directory,
    "pyproject.toml",
    "Python project",
    true
  )
  const pip = await reader.read(
    directory,
    "requirements.txt",
    "pip requirements",
    true
  )
  const pipfile = await reader.read(
    directory,
    "Pipfile",
    "Pipenv manifest",
    true
  )
  const pythonVersion = await reader.read(
    directory,
    ".python-version",
    "Python version",
    true
  )
  const entries = [
    [project, null, null],
    [pip, "pip", "pip"],
    [pipfile, "Pipenv", "pipenv"],
    [
      await reader.read(directory, "poetry.lock", "Poetry lockfile"),
      "Poetry",
      "poetry",
    ],
    [await reader.read(directory, "uv.lock", "uv lockfile"), "uv", "uv"],
    [
      await reader.read(directory, "Pipfile.lock", "Pipenv lockfile"),
      "Pipenv",
      "pipenv",
    ],
    [pythonVersion, null, null],
  ] as const
  for (const [manifest, manager, id] of entries) {
    if (!useable(manifest)) continue
    evidence.technology(["Python", "language"], manifest)
    if (manager && id)
      evidence.technology([manager, "package-manager", id], manifest)
  }
  const python = plain(pythonVersion)?.trim()
  if (python && pythonVersion)
    evidence.technology(
      ["Python", "runtime", "python-runtime"],
      pythonVersion,
      python,
      ".python-version"
    )
  const pipRequirements = plain(pip)
  if (pip && pipRequirements !== null)
    await requirements(
      evidence,
      pip,
      pipRequirements.split(/\r?\n/),
      "requirements.txt"
    )
  const pipenv = await parseToml(reader, pipfile)
  if (pipenv && pipfile) {
    for (const section of ["packages", "dev-packages"]) {
      for (const [name, value] of Object.entries(record(pipenv[section])))
        framework(evidence, pipfile, name, value, section)
    }
    const required = record(pipenv.requires)
    if (required.python_full_version || required.python_version)
      evidence.technology(
        ["Python", "runtime", "python-runtime"],
        pipfile,
        required.python_full_version ?? required.python_version,
        "Pipfile requires"
      )
  }
  const toml = await parseToml(reader, project)
  if (!toml || !project) return
  const metadata = record(toml.project)
  const tool = record(toml.tool)
  const poetry = record(tool.poetry)
  evidence.package(
    project,
    metadata.name ?? poetry.name,
    metadata.version ?? poetry.version
  )
  if (Object.hasOwn(tool, "poetry")) {
    evidence.technology(
      ["Poetry", "package-manager"],
      project,
      undefined,
      "tool.poetry"
    )
    evidence.suggested(project, "poetry", ["check"], "poetry")
  }
  if (Object.hasOwn(tool, "uv"))
    evidence.technology(
      ["uv", "package-manager"],
      project,
      undefined,
      "tool.uv"
    )
  const runtime =
    metadata["requires-python"] ?? record(poetry.dependencies).python
  if (runtime)
    evidence.technology(
      ["Python", "runtime", "python-runtime"],
      project,
      runtime,
      "Python requirement"
    )
  if (Array.isArray(metadata.dependencies))
    await requirements(
      evidence,
      project,
      metadata.dependencies,
      "project.dependencies"
    )
  for (const dependencies of Object.values(
    record(metadata["optional-dependencies"])
  )) {
    if (Array.isArray(dependencies))
      await requirements(
        evidence,
        project,
        dependencies,
        "project.optional-dependencies"
      )
  }
  for (const [name, value] of Object.entries(record(poetry.dependencies)))
    framework(evidence, project, name, value, "tool.poetry.dependencies")
  const scripts = { ...record(poetry.scripts), ...record(metadata.scripts) }
  for (const [name, value] of Object.entries(scripts)) {
    if (typeof value === "string" && /^[\w.]+:[\w.]+$/.test(value))
      evidence.declared(project, reader.relative(directory), name, null, false)
    else reader.warn("INVALID_COMMAND_DECLARATION", project.file.path)
  }
}
