export function parseEnvironmentImport(text: string) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n?|\n/)
  const rows: { key: string; value: string }[] = []

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trimStart()
    if (!line || line.startsWith("#")) continue

    const lineNumber = index + 1
    const assignment = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=/.exec(
      line
    )
    if (!assignment) {
      throw new Error(`Invalid environment assignment on line ${lineNumber}.`)
    }

    const [prefix, key] = assignment
    let rest = line.slice(prefix.length).trimStart()
    const quote = rest[0]
    if (quote !== '"' && quote !== "'" && quote !== "`") {
      rows.push({ key, value: rest.split("#", 1)[0].trimEnd() })
      continue
    }

    rest = rest.slice(1)
    const parts: string[] = []
    let end = rest.indexOf(quote)
    while (end < 0 && index + 1 < lines.length) {
      parts.push(rest)
      rest = lines[++index]
      end = rest.indexOf(quote)
    }
    if (end < 0 || !/^[ \t]*(?:#.*)?$/.test(rest.slice(end + 1))) {
      throw new Error(`Invalid quoted environment value on line ${lineNumber}.`)
    }
    parts.push(rest.slice(0, end))
    const value = parts.join("\n")
    rows.push({
      key,
      value:
        quote === '"'
          ? value.replace(/\\n/g, "\n").replace(/\\r/g, "\r")
          : value,
    })
  }

  return rows
}
