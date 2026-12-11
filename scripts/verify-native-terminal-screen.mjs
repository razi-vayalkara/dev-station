import xterm from "@xterm/xterm"

const prompt = /^PS [^>\r\n]{1,512}>$/
const maxBytes = 128 * 1024

export function nativeTerminalScreen(columns, rows) {
  // The same VT parser used by the terminal UI can consume bytes without a DOM.
  const terminal = new xterm.Terminal({
    cols: columns,
    rows,
    scrollback: 128,
    allowProposedApi: true,
  })
  let bytes = 0
  let pending = 0
  let marker
  let result
  let capture = Buffer.alloc(0)

  function lines(includeBelowCursor = false) {
    const buffer = terminal.buffer.active
    const last = includeBelowCursor
      ? buffer.length - 1
      : buffer.baseY + buffer.cursorY
    const logical = []
    let text = ""
    for (let i = 0; i <= last; i++) {
      const line = buffer.getLine(i)
      const wraps = i < last && buffer.getLine(i + 1)?.isWrapped
      text += line.translateToString(!wraps)
      if (!wraps) {
        logical.push(text.trimEnd())
        text = ""
      }
    }
    while (logical.at(-1) === "") logical.pop()
    return logical
  }

  return {
    observe(chunk) {
      bytes += chunk.length
      if (bytes > maxBytes) return
      if (result) {
        capture = Buffer.concat([capture, chunk.subarray(-2048)]).subarray(
          -2048
        )
      }
      pending++
      terminal.write(chunk, () => pending--)
    },
    ready() {
      if (bytes > maxBytes)
        throw new Error("Native terminal output exceeded the inspection limit")
      return pending === 0
    },
    /** @param {string} [expected] */
    hasPrompt(expected) {
      if (!this.ready()) return false
      const last = lines().at(-1) ?? ""
      return expected === undefined ? prompt.test(last) : last === expected
    },
    /** @param {string} expected */
    hasText(expected) {
      return this.ready() && lines().some((line) => line.includes(expected))
    },
    markEnter(expectedMarker, pid) {
      const expected = expectedMarker + pid
      if (!this.ready() || lines(true).includes(expected))
        throw new Error("Native terminal output was not fresh at Enter")
      marker = expectedMarker
      result = expected
      capture = Buffer.alloc(0)
    },
    hasResult() {
      if (!result || !this.ready() || !capture.length) return false
      const visible = lines()
      if (!prompt.test(visible.pop() ?? "")) return false
      while (visible.at(-1) === "") visible.pop()
      return visible.at(-1) === result
    },
    diagnostics() {
      const visible = lines()
      const raw = capture.toString("utf8")
      const flat = raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      const markerOffset = marker ? flat.lastIndexOf(marker) : -1
      const pidText =
        markerOffset < 0
          ? undefined
          : /^\d+/.exec(flat.slice(markerOffset + marker.length))?.[0]
      const tokens = []
      const token = /\x1b\[[0-9;? ]{0,24}[A-Za-z@]|\r\n|[\r\n\x1b]/g
      const clean = (value) =>
        value === result
          ? "<RESULT>"
          : prompt.test(value)
            ? "<PROMPT>"
            : `<text:${value.length}>`
      function text(value) {
        if (!value) return
        const offset = result ? value.indexOf(result) : -1
        if (offset < 0) tokens.push(clean(value))
        else {
          if (offset) tokens.push(clean(value.slice(0, offset)))
          tokens.push("<RESULT>")
          if (offset + result.length < value.length)
            tokens.push(clean(value.slice(offset + result.length)))
        }
      }
      let offset = 0
      for (const match of raw.matchAll(token)) {
        text(raw.slice(offset, match.index))
        tokens.push(match[0])
        offset = match.index + match[0].length
      }
      text(raw.slice(offset))
      return {
        columns,
        rows,
        bytes,
        pending,
        rawMarkerSeen: markerOffset >= 0,
        rawPidAfterMarker: !pidText
          ? "absent"
          : marker + pidText === result
            ? "expected"
            : "different",
        markerVisible: Boolean(result && visible.includes(result)),
        completePromptVisible: prompt.test(visible.at(-1) ?? ""),
        screen: visible.slice(-5).map(clean),
        postEnterTail: tokens.slice(-40),
      }
    },
    dispose() {
      terminal.dispose()
    },
  }
}
