import { useable, type Detector, type Mapping } from "../evidence.ts"
import { plain } from "../parsers.ts"

const frameworks: Record<string, Mapping> = {
  "github.com/gin-gonic/gin": ["Gin", "framework"],
  "github.com/gofiber/fiber": ["Fiber", "framework"],
  "github.com/labstack/echo": ["Echo", "framework"],
}

export const detectGo: Detector = async (evidence) => {
  const { reader } = evidence
  const moduleFile = await reader.read(
    reader.service,
    "go.mod",
    "Go module",
    true
  )
  const workspace = await reader.read(
    reader.service,
    "go.work",
    "Go workspace",
    true
  )
  const sum = await reader.read(reader.service, "go.sum", "Go checksums")
  for (const file of [moduleFile, workspace, sum]) {
    if (!useable(file)) continue
    evidence.technology(["Go", "language"], file)
    const data = plain(file)
    if (data === null) continue
    const runtime = data.match(
      /^[ \t]*go[ \t]+(\d+\.\d+(?:\.\d+)?)[ \t]*(?:\/\/.*)?\r?$/m
    )
    if (runtime)
      evidence.technology(
        ["Go toolchain", "runtime"],
        file,
        runtime[1],
        "go directive"
      )
    const name = data.match(
      /^[ \t]*module[ \t]+"?([\w./+-]+)"?[ \t]*(?:\/\/.*)?\r?$/m
    )
    if (file !== moduleFile) continue
    if (!name) {
      file.file.status = "malformed"
      reader.warn("MALFORMED_MANIFEST", file.file.path)
      continue
    }
    evidence.package(file, name[1])
    let inRequirements = false
    for (const line of data.split(/\r?\n/)) {
      const entry = line.trim()
      if (/^require\s+\($/.test(entry)) {
        inRequirements = true
        continue
      }
      if (entry === ")") {
        inRequirements = false
        continue
      }
      const declaration = (
        inRequirements ? entry : entry.replace(/^require\s+/, "")
      ).match(/^([\w./-]+)\s+(v[\w.+-]+)(?:\s*\/\/.*)?$/)
      if (!declaration || (!inRequirements && !/^require\s/.test(entry)))
        continue
      const mapping = frameworks[declaration[1].replace(/\/v\d+$/, "")]
      if (Array.isArray(mapping))
        evidence.technology(mapping, file, declaration[2], "require")
    }
    evidence.suggested(file, "go", ["build", "./..."])
    evidence.suggested(file, "go", ["test", "./..."])
  }
}
