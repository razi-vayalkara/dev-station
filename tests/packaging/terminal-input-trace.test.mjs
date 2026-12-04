import assert from "node:assert/strict"
import { test } from "node:test"
import { terminalOutputSummary } from "../../scripts/verify-terminal-input-trace.mjs"

const marker = "SECOND_0123456789ab:"
const pid = 24680
const prompt = "PS C:\\fixture\\installé 日本語>"

test("PowerShell result survives a ConPTY redraw before the next prompt", () => {
  const output = terminalOutputSummary(marker)
  output.observe(Buffer.from(prompt))
  output.markEnter()

  // Reproduce the carriage return without LF and split the CSI and UTF-8 bytes.
  const capture = Buffer.from(`\r\n${marker}${pid}\r\x1b[32m${prompt}`)
  for (const byte of capture.subarray(0, -1))
    output.observe(Buffer.from([byte]))
  assert.equal(output.hasPowerShellResult(pid), false)
  output.observe(capture.subarray(-1))

  assert.equal(output.summary.result, true)
  assert.equal(output.summary.promptAfterEnter, true)
  assert.equal(output.matchSuffix(marker, /^24680(?=\r?\n)/), undefined)
  assert.equal(output.hasPowerShellResult(pid), true)
})

test("PowerShell verification requires the exact post-Enter PID and a following prompt", () => {
  const echo = "Write-Output ('SECOND_'+'0123456789ab:'+$PID)"
  const cases = [
    [`${marker}${pid}\r\n${prompt}`, "", false],
    [prompt, `${echo}\r\n${prompt}`, false],
    ["", `FIRST_0123456789ab:${pid}\r${prompt}`, false],
    ["", `${marker}${pid}9\r${prompt}`, false],
    ["", `${marker}13579\r\n${prompt}`, false],
    ["", `${prompt}\r\n${marker}${pid}\r\n`, false],
    ["", `${marker}${pid}\r\n${prompt}`, true],
  ]

  for (const [beforeEnter, afterEnter, expected] of cases) {
    const output = terminalOutputSummary(marker, echo)
    output.observe(Buffer.from(beforeEnter))
    output.markEnter()
    output.observe(Buffer.from(afterEnter))
    assert.equal(output.hasPowerShellResult(pid), expected)
  }
})
