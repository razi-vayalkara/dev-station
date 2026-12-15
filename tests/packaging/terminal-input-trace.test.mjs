import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { nativeTerminalScreen } from "../../scripts/verify-native-terminal-screen.mjs"
import { terminalOutputSummary } from "../../scripts/verify-terminal-input-trace.mjs"

const marker = "SECOND_0123456789ab:"
const pid = 24680
const result = marker + pid
const prompt = "PS C:\\fixture\\installé 日本語>"
const echo = "Write-Output ('SECOND_'+'0123456789ab:'+$PID)"

function fixture(t, columns = 101) {
  const screen = nativeTerminalScreen(columns, 11)
  t.after(() => screen.dispose())
  async function write(text, size = Infinity) {
    const bytes = Buffer.from(text)
    for (let i = 0; i < bytes.length; i += size)
      screen.observe(bytes.subarray(i, i + size))
    while (!screen.ready()) await delay(1)
  }
  return { screen, write }
}

test("exact PowerShell result survives cursor positioning and a redrawn prompt", async (t) => {
  const { screen, write } = fixture(t)
  await write(prompt)
  assert(screen.hasPrompt())
  assert(screen.hasPrompt(prompt))
  const recoveryPrompt = "PS interrupt_0123456789ab>"
  assert.equal(screen.hasPrompt(recoveryPrompt), false)
  screen.markEnter(marker, pid)
  // Paint a wrong last digit, correct it in place, and move to the next
  // row with CUP. There is no literal newline between result and prompt.
  const redraw = `\x1b[2;1H${marker}24689\x1b[1D0\x1b[3;1H\x1b[32m`
  await write(redraw + prompt.slice(0, -1), 1)
  assert.equal(screen.hasResult(), false)
  await write(">")
  assert.equal(screen.hasResult(), true)
  assert(screen.hasText(result))
  const old = terminalOutputSummary(marker)
  old.markEnter()
  old.observe(Buffer.from(redraw + prompt))
  assert.equal(old.matchSuffix(marker, /^24680(?=\r?\n)/), undefined)
  const evidence = JSON.stringify(screen.diagnostics())
  assert(evidence.includes("RESULT"))
  assert(evidence.includes("[3;1H"))
  assert(!evidence.includes("fixture"))
  await write(`\r\n\x1b[32m${recoveryPrompt.slice(0, -1)}`, 1)
  assert.equal(screen.hasPrompt(recoveryPrompt), false)
  await write("\x1b[0m>", 1)
  assert(screen.hasPrompt(recoveryPrompt))
})

test("soft wraps and split UTF-8 or ANSI bytes preserve both logical lines", async (t) => {
  const { screen, write } = fixture(t, 18)
  screen.markEnter(marker, pid)
  await write(`\x1b[31m${result}\r\n\x1b[0m${prompt}`, 1)
  assert(screen.hasResult())
})

test("a stale result cannot be used for a new command", async (t) => {
  const { screen, write } = fixture(t)
  await write(`\r\n${result}\r\n${prompt}\x1b[1;1H`)
  assert.throws(() => screen.markEnter(marker, pid), /not fresh at Enter/)
})

test("echo, wrong result, unrelated intervening output and incomplete prompt fail", async (t) => {
  for (const text of [
    `${echo}\r\n${prompt}`,
    `FIRST_0123456789ab:${pid}\r\n${prompt}`,
    `${result}9\r\n${prompt}`,
    `${marker}13579\r\n${prompt}`,
    `prefix${result}\r\n${prompt}`,
    `${result}\r\nunrelated\r\n${prompt}`,
    `${prompt}\r\n${result}\r\n`,
    `${result}\r\n${prompt.slice(0, -1)}`,
    `${result}\r${prompt}`,
  ]) {
    const { screen, write } = fixture(t)
    screen.markEnter(marker, pid)
    await write(text)
    assert.equal(screen.hasResult(), false)
  }
})
