import "dotenv/config"

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import Database from "better-sqlite3"
import { initializeDevelopmentSqlite } from "../lib/persistence/sqlite-development.mjs"
import { nativeBinding } from "../lib/persistence/sqlite-runtime.mjs"

const browserPath =
  process.env.DEVSTATION_BROWSER ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
const nextMode = process.env.DEVSTATION_NEXT_MODE === "dev" ? "dev" : "start"
const headed = process.argv.includes("--headed")
const smartServiceOnly = process.argv.includes("--smart-service")
const token = randomBytes(32).toString("base64url")
const children = new Set()
const fixture = await mkdtemp(join(await realpath(tmpdir()), "devstation-project-ui-"))
const sqliteFile = initializeDevelopmentSqlite(join(fixture, "application.sqlite"), nativeBinding)
const database = new Database(sqliteFile, { fileMustExist: true, timeout: 100, nativeBinding })
database.pragma("foreign_keys = ON")
const encryptionKey = randomBytes(32).toString("base64")
const first = join(fixture, "First Project 日本語")
const serviceChild = join(first, "web app")
const second = join(fixture, "Second Project")
const moved = join(fixture, "Long folder " + "x".repeat(100))
const large = join(fixture, "Large")
const name = "Browser project " + randomUUID().slice(0, 8)
let socket
let daemon
let isolatedNextDir
let originalClipboard
const screenshots = process.env.DEVSTATION_WORKSPACE_SCREENSHOTS
const serviceScreenshots =
  process.env.DEVSTATION_SERVICE_CONFIGURATION_SCREENSHOTS
const welcome = "[data-home-workspace]"
const recentLinks = "[aria-labelledby=home-recent-heading] a"
const management = "[data-project-management-dialog]"
const overview = "[aria-labelledby=service-overview-heading]"
const overviewLabels = [
  "Start",
  "Stop",
  "Restart",
  "View logs",
  "Environment variables",
  "Edit service",
  "Remove service",
]
const viewportMatrix = [
  [320, 500],
  [375, 667],
  [768, 600],
  [1023, 768],
  [1024, 768],
  [1440, 900],
  [1920, 1080],
]

async function measureHome(label) {
  const { actions, ...bounds } = await evaluate(`(() => {
    const group = document.querySelector('${welcome}')
    const main = group.closest('main')
    const a = main.getBoundingClientRect(), b = group.getBoundingClientRect()
    const style = getComputedStyle(main)
    return {
      workspace: a.height, content: b.height,
      above: b.top - a.top, below: a.bottom - b.bottom,
      left: b.left - a.left, right: a.left + main.clientWidth - b.right,
      width: b.width, maxWidth: parseFloat(getComputedStyle(group).maxWidth),
      availableWidth: main.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      overflow: main.scrollHeight - main.clientHeight,
      viewportOverflow: document.documentElement.scrollWidth - innerWidth,
      actions: [...group.querySelectorAll('button')].map(button => button.textContent.trim()),
    }
  })()`)
  assert.deepEqual(actions, ["Create Project...", "Add Existing Project..."])
  assert.equal(bounds.viewportOverflow, 0, label)
  assert.ok(
    Math.abs(bounds.left - bounds.right) <= 1,
    JSON.stringify({ label, ...bounds })
  )
  assert.ok(
    Math.abs(bounds.width - Math.min(bounds.maxWidth, bounds.availableWidth)) <=
      1,
    label
  )
  if (bounds.overflow <= 1) {
    assert.ok(
      Math.abs(bounds.above - bounds.below) <= 1,
      JSON.stringify({ label, ...bounds })
    )
  } else {
    assert.ok(bounds.above >= 0, label)
    const reachable = await evaluate(`(() => {
      const group = document.querySelector('${welcome}')
      const main = group.closest('main')
      main.scrollTop = main.scrollHeight
      const visible = main.scrollTop > 0 &&
        group.getBoundingClientRect().bottom <= main.getBoundingClientRect().bottom + 1
      main.scrollTop = 0
      return visible
    })()`)
    assert.ok(reachable, label)
  }
  console.log("Home geometry " + label + " " + JSON.stringify(bounds))
  return bounds
}

async function verifyBreadcrumb(labels, projectHref, expectTruncation = false) {
  const crumbs = await waitFor(
    async () => {
      const info = await evaluate(`(() => {
      const nav = document.querySelector('header nav[aria-label=breadcrumb]')
      if (!nav) return null
      const items = [...nav.querySelectorAll('[data-slot=breadcrumb-item]')].map(item => {
        const el = item.querySelector('[data-slot=breadcrumb-link], [data-slot=breadcrumb-page]') ?? item
        const style = getComputedStyle(el)
        return { label: el.textContent.trim(), size: style.fontSize, weight: style.fontWeight,
          href: el.getAttribute('href'), current: el.getAttribute('aria-current'),
          color: style.color, truncated: el.scrollWidth > el.clientWidth && style.textOverflow === 'ellipsis' }
      })
      return { items, separators: [...nav.querySelectorAll('[data-slot=breadcrumb-separator]')].map(el => [el.textContent.trim(), el.getAttribute('aria-hidden')]) }
    })()`)
      return (
        info &&
        JSON.stringify(info.items.map((item) => item.label)) ===
          JSON.stringify(labels) &&
        info
      )
    },
    "breadcrumb " + labels.join(" / ")
  )
  for (const item of crumbs.items) {
    assert.equal(item.size, "14px")
    assert.equal(item.weight, "400")
  }
  assert.deepEqual(
    crumbs.items.map((item) => item.current),
    labels.map((_, index) => (index === labels.length - 1 ? "page" : null))
  )
  assert.deepEqual(
    crumbs.items.map((item) => item.href).filter(Boolean),
    projectHref ? [projectHref] : []
  )
  assert.deepEqual(
    crumbs.separators,
    labels.slice(1).map(() => ["/", "true"])
  )
  if (labels.length > 1)
    assert.notEqual(crumbs.items[0].color, crumbs.items.at(-1).color)
  if (expectTruncation) assert.ok(crumbs.items.at(-1).truncated)
  console.log(
    "Breadcrumb " +
      JSON.stringify(
        crumbs.items.map(({ label, size, weight, truncated }) => ({
          label,
          size,
          weight,
          truncated,
        }))
      )
  )
}

async function verifySidebar(mode) {
  const scope = `[data-sidebar-mode=${mode}]`
  const rows = await waitFor(
    () =>
      evaluate(`(() => {
      const sidebar = document.querySelector(${literal(scope)})
      const links = [...sidebar?.querySelectorAll('[data-project-navigation-item] > a') ?? []]
      if (!links.length) return null
      const animation = sidebar.closest('[role=dialog]')?.getAnimations()
      if (animation?.some(item => item.playState === 'running')) return null
      const scroller = sidebar.querySelector('[data-project-sidebar-scroll]')
      const buttons = [...sidebar.querySelectorAll('button')].filter(button => ['Create Project', 'Add Project'].includes(button.textContent.trim()))
      const measure = el => {
        const style = getComputedStyle(el)
        const icon = el.querySelector('svg').getBoundingClientRect()
        return {
          height: el.getBoundingClientRect().height,
          icon: [icon.width, icon.height],
          padding: [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft],
          text: [style.fontSize, style.fontWeight],
          radius: style.borderRadius,
        }
      }
      return {
        labels: buttons.map(button => button.textContent.trim()),
        links: links.map(measure),
        actions: buttons.map(measure),
        horizontalOverflow: scroller.scrollWidth - scroller.clientWidth,
      }
    })()`),
    mode + " sidebar project rows"
  )
  assert.deepEqual(rows.labels, ["Create Project", "Add Project"])
  assert.equal(rows.horizontalOverflow, 0)
  assert.equal(rows.links[0].height, 36)
  for (const row of [...rows.links, ...rows.actions])
    assert.deepEqual(row, rows.links[0])
  console.log(
    mode + " sidebar project/Create/Add: " + JSON.stringify(rows.links[0])
  )
}

async function verifyLongProjectAction(mode, name) {
  const scope = `[data-sidebar-mode=${mode}]`
  const geometry = await evaluate(`(() => {
    const sidebar = document.querySelector(${literal(scope)})
    const scroller = sidebar.querySelector('[data-project-sidebar-scroll]')
    const link = [...scroller.querySelectorAll('[data-project-navigation-item] > a')]
      .find(link => link.title === ${literal(name)})
    const label = link.querySelector('.truncate')
    const action = link.parentElement.querySelector('button').getBoundingClientRect()
    const bounds = scroller.getBoundingClientRect()
    return {
      truncated: label.scrollWidth > label.clientWidth && label.textContent === link.title,
      actionVisible: action.left >= bounds.left && action.right <= bounds.right + 1,
      documentOverflow: document.documentElement.scrollWidth - innerWidth,
    }
  })()`)
  assert.deepEqual(geometry, {
    truncated: true,
    actionVisible: true,
    documentOverflow: 0,
  })
  await openMenu("Actions for " + name)
  await see("Open Project", "[role=menu]")
  await key("Escape", 27)
  await waitFor(
    () => evaluate("!document.querySelector('[role=menu]')"),
    "long project menu closes"
  )
  console.log(mode + " long project action stayed in view")
}

async function waitForRecentVisit(projectPath) {
  const projectId = projectPath.split("/").at(-1)
  await waitFor(
    () =>
      evaluate(
        `JSON.parse(localStorage.getItem("devstation.preferences.v1"))?.recentProjects?.[0]?.id === ${literal(projectId)}`
      ),
    "resolved project visit recorded"
  )
}

async function verifyRegistrationAction(
  label,
  scope,
  expectedFocus,
  restoreFocus
) {
  await evaluate(control(label, scope) + ".focus()")
  await key("Enter", 13)
  await waitFor(
    () =>
      evaluate(
        `document.activeElement.matches(${literal(expectedFocus)}) && !!document.querySelector('${management}')`
      ),
    label + " dialog initial focus"
  )
  await key("Escape", 27)
  await waitFor(
    () =>
      evaluate(
        `!document.querySelector('${management}') && document.activeElement === (${restoreFocus})`
      ),
    label + " dialog focus restoration"
  )
}

async function waitFor(
  check,
  label,
  timeout = nextMode === "dev" ? 45_000 : 12_000
) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const result = await check()
    if (result) return result
    await delay(50)
  }
  throw new Error("Timed out waiting for " + label)
}

async function port() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const { port } = server.address()
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  )
  return port
}

function start(executable, args, env) {
  const child = spawn(executable, args, {
    env,
    windowsHide: true,
    stdio: "ignore",
  })
  child.on("error", () => {})
  children.add(child)
  return child
}

async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null)
    return
  child.kill()
  await waitFor(
    () => child.exitCode !== null || child.signalCode !== null,
    "child shutdown",
    5_000
  )
}

async function json(url) {
  try {
    return await fetch(url, { signal: AbortSignal.timeout(1000) }).then(
      (response) => response.json()
    )
  } catch {
    return undefined
  }
}

const app = new URL("http://127.0.0.1")
const upstream = new URL(app)
let nextId = 0
const pending = new Map()
const errors = []
const requests = new Map()
const failures = []
const responses = []
let tokenSeen = false

function command(method, params = {}) {
  const id = ++nextId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => {
        pending.delete(id)
        reject(new Error("DevTools command timed out: " + method))
      },
      nextMode === "dev" ? 60_000 : 15_000
    )
    pending.set(id, (message) => {
      clearTimeout(timer)
      pending.delete(id)
      if (message.error) reject(new Error("DevTools command failed: " + method))
      else resolve(message.result)
    })
    socket.send(JSON.stringify({ id, method, params }))
  })
}

async function evaluate(expression) {
  const result = await command("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  assert.ok(!result.exceptionDetails, "Browser evaluation failed")
  return result.result.value
}

const literal = JSON.stringify
const selector = (value) => "document.querySelector(" + literal(value) + ")"
const control = (label, scope = "body") =>
  "[...document.querySelectorAll(" +
  literal(scope + " :is(button,a,[role=menuitem],[role=menuitemradio])") +
  ")].find(el=>el.getClientRects().length&&(el.textContent.trim()===" +
  literal(label) +
  "||el.getAttribute('aria-label')===" +
  literal(label) +
  "))"

async function click(expression, label) {
  let point
  let previous
  await waitFor(async () => {
    point = await evaluate(
      "(()=>{const el=" +
        expression +
        ";if(!el||el.disabled)return;el.scrollIntoView({block:'nearest'});const r=el.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;if(!el.contains(document.elementFromPoint(x,y)))return;return {x,y}})()"
    )
    const stable =
      point &&
      previous &&
      Math.abs(point.x - previous.x) < 0.5 &&
      Math.abs(point.y - previous.y) < 0.5
    previous = point
    return stable
  }, label)
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", ...point })
  await command("Input.dispatchMouseEvent", {
    type: "mousePressed",
    button: "left",
    clickCount: 1,
    ...point,
  })
  await command("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    button: "left",
    clickCount: 1,
    ...point,
  })
}

const press = (label, scope) => click(control(label, scope), label)
async function openMenu(label) {
  await waitFor(
    () => evaluate("!document.querySelector('[role=menu]')"),
    "previous menu closes"
  )
  const trigger = control(label, "body")
  await waitFor(() => evaluate("!!(" + trigger + ")"), label)
  await evaluate("(" + trigger + ").focus()")
  await key("ArrowDown", 40)
  await waitFor(
    () => evaluate("!!document.querySelector('[role=menu][data-state=open]')"),
    label + " opens"
  )
}
async function chooseMenuItem(label) {
  const item = control(label, '[role="menu"]')
  await waitFor(() => evaluate("!!(" + item + ")"), label + " menu item")
  await evaluate("(" + item + ").focus()")
  await key("Enter", 13)
}
async function key(key, code, modifiers = 0) {
  const params = {
    key,
    code: key,
    windowsVirtualKeyCode: code,
    modifiers,
    ...(key === "Enter" ? { text: "\r" } : {}),
  }
  await command("Input.dispatchKeyEvent", { ...params, type: "keyDown" })
  await command("Input.dispatchKeyEvent", { ...params, type: "keyUp" })
}

async function fill(css, value) {
  await click(selector(css), css)
  await evaluate(selector(css) + ".select()")
  if (value) await command("Input.insertText", { text: value })
  else await key("Backspace", 8)
}

const hasText = (value, scope = "main") =>
  "(" + selector(scope) + "?.innerText ?? '').includes(" + literal(value) + ")"
async function see(value, scope) {
  try {
    await waitFor(() => evaluate(hasText(value, scope)), value)
  } catch (error) {
    console.error("Rendered text assertion failed:", value, scope ?? "main")
    console.error(
      "Main text:",
      await evaluate("document.querySelector('main')?.innerText.slice(0, 400)")
    )
    const alert = await evaluate(
      "document.querySelector('[role=alert]')?.innerText"
    )
    if (alert)
      console.error("Rendered alert:", alert.replaceAll(token, "[redacted]"))
    console.error(
      "Recent browser HTTP statuses:",
      responses.slice(-8).map(([status, path]) => [status, path])
    )
    throw error
  }
}
const valueOf = (css) => evaluate(selector(css) + "?.value")

function measureContrast(foreground, background) {
  const canvas = document.createElement("canvas")
  canvas.width = canvas.height = 1
  const context = canvas.getContext("2d")
  const luminance = (color) => {
    context.clearRect(0, 0, 1, 1)
    context.fillStyle = color
    context.fillRect(0, 0, 1, 1)
    const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data).map(
      (channel) => {
        const value = channel / 255
        return value <= 0.04045
          ? value / 12.92
          : ((value + 0.055) / 1.055) ** 2.4
      }
    )
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const pair = [
    luminance(getComputedStyle(document.querySelector(foreground)).color),
    luminance(
      getComputedStyle(document.querySelector(background)).backgroundColor
    ),
  ].sort((a, b) => b - a)
  return (pair[0] + 0.05) / (pair[1] + 0.05)
}

const contrast = (foreground, background) =>
  evaluate(
    "(" +
      measureContrast +
      ")(" +
      literal(foreground) +
      "," +
      literal(background) +
      ")"
  )

async function navigate(path) {
  await command("Page.navigate", { url: new URL(path, app).href })
  await waitFor(
    () =>
      evaluate(
        "location.pathname===" +
          literal(path) +
          " && !!document.querySelector('main')"
      ).catch(() => false),
    path
  )
}

async function setViewport(width, height) {
  await command("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await evaluate(
    "new Promise(resolve => { const timer = setTimeout(() => resolve(true), 100); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(true) })); })"
  )
}

async function capture(name) {
  const destination = name.startsWith("pre-commands-")
    ? (serviceScreenshots ?? screenshots)
    : screenshots
  if (!destination) return
  await evaluate(`Promise.allSettled(
    [...document.querySelectorAll('[data-slot="dialog-content"], [data-slot="dropdown-menu-content"]')]
      .flatMap(el => el.getAnimations().map(animation => animation.finished))
  ).then(() => true)`)
  await mkdir(destination, { recursive: true })
  const { data } = await command("Page.captureScreenshot", { format: "png" })
  await writeFile(
    join(destination, nextMode + "-" + name + ".png"),
    Buffer.from(data, "base64")
  )
}

async function chooseCommand(label, query, choice, keyboard = false) {
  await press(label)
  const search =
    '[role="combobox"][aria-label=' +
    literal("Search " + label.toLowerCase()) +
    "]"
  await fill(search, query)
  const option = control(choice, '[role="listbox"]')
  await waitFor(() => evaluate("!!(" + option + ")"), choice)
  if (keyboard) await key("Enter", 13)
  else await click(option, choice)
  await waitFor(
    () => evaluate("!(" + selector(search) + ")"),
    "selector closes"
  )
}

async function measurePreCommands(state) {
  const measurements = []
  for (const theme of ["light", "dark", "system"]) {
    await evaluate(`(() => {
      localStorage.setItem('theme', ${literal(theme)})
      window.dispatchEvent(new StorageEvent('storage', { key: 'theme', newValue: ${literal(theme)} }))
    })()`)
    await waitFor(
      () =>
        evaluate(
          `document.documentElement.classList.contains(${literal(theme === "dark" ? "dark" : "light")})`
        ),
      theme + " form theme"
    )
    for (const [width, height] of viewportMatrix) {
      await setViewport(width, height)
      const result = await evaluate(`(() => {
        const editor = document.querySelector('[data-pre-command-editor]')
        const dialog = editor.closest('[role=dialog]')
        const rows = [...editor.querySelectorAll('[data-pre-command-row]')]
        const add = [...editor.querySelectorAll('button')].find(el => el.innerText === 'Add pre-command')
        const rect = el => el.getBoundingClientRect()
        const borders = el => ['Top','Right','Bottom','Left'].map(side => parseFloat(getComputedStyle(el)['border' + side + 'Width']))
        const within = (child, parent) => rect(child).left >= rect(parent).left - 0.5 && rect(child).right <= rect(parent).right + 0.5
        return {
          dialog: [rect(dialog).left, rect(dialog).top, rect(dialog).width, rect(dialog).height],
          viewport: [innerWidth, innerHeight, visualViewport.width, visualViewport.height, devicePixelRatio],
          dialogMaxHeight: getComputedStyle(dialog).maxHeight,
          dialogScrolls: dialog.scrollHeight > dialog.clientHeight,
          editor: rect(editor).width,
          editorBorders: borders(editor),
          rows: rows.length,
          rowGap: parseFloat(getComputedStyle(editor).rowGap),
          rowBorders: rows.map(borders),
          rowBackgrounds: rows.map(row => getComputedStyle(row).backgroundColor),
          selectorContainment: rows.every(row =>
            [...row.querySelectorAll('[aria-label$=" executable"],[aria-label$=" command"]')].every(el => within(el, row))
          ),
          handleAlignment: rows.map(row => rect(row.firstElementChild).top - rect(row).top),
          removeAlignment: rows.map(row => rect(row.lastElementChild).top - rect(row).top),
          addBorders: borders(add),
          addCenter: (rect(add).left + rect(add).width / 2) - (rect(editor).left + rect(editor).width / 2),
          contained: within(editor, dialog) && rect(dialog).top >= 0 && rect(dialog).bottom <= innerHeight + 1,
          overflow: document.documentElement.scrollWidth - innerWidth,
        }
      })()`)
      assert.ok(
        result.contained && result.selectorContainment,
        JSON.stringify({ theme, width, ...result })
      )
      assert.equal(result.rows, state)
      assert.ok(
        result.editorBorders.every((border) => border >= 0.75 && border <= 1.25)
      )
      assert.deepEqual(
        result.rowBorders,
        Array.from({ length: state }, () => [0, 0, 0, 0])
      )
      assert.deepEqual(
        result.rowBackgrounds,
        Array(state).fill("rgba(0, 0, 0, 0)")
      )
      assert.ok(result.rowGap > 0 && Math.abs(result.addCenter) <= 1)
      assert.ok(result.handleAlignment.every((offset) => Math.abs(offset) <= 1))
      assert.ok(result.removeAlignment.every((offset) => Math.abs(offset) <= 1))
      assert.deepEqual(result.addBorders, [0, 0, 0, 0])
      assert.equal(result.overflow, 0)
      if (
        state === 3 &&
        ((width === 375 && theme === "dark") ||
          (width === 1440 && theme === "light"))
      ) {
        await evaluate(
          "document.querySelector('[data-pre-command-editor]').scrollIntoView({block:'center'})"
        )
        await capture(`pre-commands-${theme}-${width}`)
      }
      measurements.push({ theme, width, height, ...result })
    }
  }
  console.log("Pre-command layout:", JSON.stringify({ state, measurements }))
  await setViewport(1440, 900)
}

async function measureOverview() {
  const measurement = await evaluate(`(() => {
    const overview = document.querySelector(${literal(overview)})
    const group = overview.querySelector('[role=group]')
    const buttons = [...group.querySelectorAll('button')]
    const bounds = overview.getBoundingClientRect()
    const groupBounds = group.getBoundingClientRect()
    const divider = group.previousElementSibling
    return {
      workspace: document.querySelector('[data-main-workspace]').clientWidth,
      overview: bounds.width,
      border: getComputedStyle(overview).borderTopWidth,
      divider: divider.tagName === 'HR' && overview.querySelectorAll('hr').length === 1 &&
        getComputedStyle(divider).borderTopWidth === '1px' &&
        divider.previousElementSibling.matches('dl') &&
        divider.previousElementSibling.querySelector('dt').textContent === 'Working directory',
      fields: [...overview.querySelectorAll('dt')].map(field => field.textContent),
      controls: document.querySelectorAll('[data-service-details] [aria-label^="Actions for "]').length,
      headingControls: [...overview.parentElement.firstElementChild.querySelectorAll('button,a')].map(el => el.textContent.trim()),
      gap: getComputedStyle(group).gap,
      rows: [...new Set(buttons.map(button => button.offsetTop))].length,
      overflow: document.documentElement.scrollWidth - innerWidth,
      contained: groupBounds.left >= bounds.left && groupBounds.right <= bounds.right &&
        buttons.every(button => {
          const rect = button.getBoundingClientRect()
          return rect.left >= groupBounds.left && rect.right <= groupBounds.right &&
            rect.top >= groupBounds.top && rect.bottom <= groupBounds.bottom
        }),
      buttons: buttons.map(button => {
        const style = getComputedStyle(button)
        const icon = button.querySelector('svg')?.getBoundingClientRect()
        return {
          label: button.textContent.trim(), variant: button.dataset.variant,
          size: button.dataset.size, height: button.getBoundingClientRect().height,
          icon: icon && [icon.width, icon.height], font: [style.fontSize, style.fontWeight],
          surface: [style.backgroundColor, style.borderTopColor],
          padding: [style.paddingLeft, style.paddingRight], radius: style.borderTopLeftRadius,
          whiteSpace: style.whiteSpace,
        }
      }),
    }
  })()`)
  assert.equal(measurement.border, "1px")
  assert.equal(measurement.divider, true)
  assert.equal(measurement.controls, 1)
  assert.deepEqual(measurement.headingControls, ["Back to project services"])
  assert.deepEqual(measurement.fields, [
    "Category",
    "Status",
    "Process ID",
    "Launch environment",
    "Uptime",
    "Directory availability",
    "Exit code",
    "Termination reason",
    "Resolved executable",
    "Started",
    "Stopped",
    "Working directory",
  ])
  assert.equal(measurement.gap, "4px")
  assert.equal(measurement.overflow, 0)
  assert.equal(measurement.contained, true)
  assert.deepEqual(
    measurement.buttons.map(({ label }) => label),
    overviewLabels
  )
  const { label, ...style } = measurement.buttons[0]
  assert.equal(style.variant, "ghost", label)
  assert.equal(style.size, "default")
  assert.equal(style.height, 32)
  assert.deepEqual(style.icon, [16, 16])
  assert.deepEqual(style.surface, Array(2).fill("rgba(0, 0, 0, 0)"))
  assert.equal(style.whiteSpace, "nowrap")
  for (const button of measurement.buttons)
    assert.deepEqual(button, { ...style, label: button.label })
  const { workspace, overview: width, rows, overflow } = measurement
  return { workspace, overview: width, rows, overflow, style }
}

async function inspectLayout(label) {
  for (const [width, height] of [
    [320, 500],
    [375, 667],
    [768, 600],
    [1023, 768],
    [1024, 768],
    [1440, 900],
    [1920, 1080],
  ]) {
    await command("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await evaluate(`Promise.allSettled(
      [...document.querySelectorAll('[role=dialog],[role=alertdialog]')]
        .flatMap(element => element.getAnimations().map(animation => animation.finished))
    ).then(() => true)`)
    assert.equal(
      await evaluate("document.documentElement.scrollWidth <= innerWidth"),
      true,
      label + " overflow at " + width
    )
    for (const box of await evaluate(
      "[...document.querySelectorAll('[role=dialog],[role=alertdialog]')].map(el=>{const r=el.getBoundingClientRect();return {title:el.querySelector('h2')?.innerText, contained:r.left>=-1&&r.right<=innerWidth+1&&r.top>=-1&&r.bottom<=innerHeight+1, rect:[r.left,r.top,r.right,r.bottom],viewport:[innerWidth,innerHeight]}})"
    )) {
      assert.equal(
        box.contained,
        true,
        label + " dialog outside viewport " + JSON.stringify(box)
      )
    }
  }
}

async function verifySmartService(id, projectPath, dialog, manual) {
  await see("Available")
  await see("No services configured")
  await press("Add Service", "main")
  await see("Add service", dialog)
  assert.equal(await valueOf("#service-directory"), first)
  await see("Next.js", dialog)
  await see("npm run dev", dialog)
  await command("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "light" }],
  })
  await measurePreCommands(0)
  await setViewport(375, 667)
  await press("Run executable", dialog)
  const executablePopup = '[role="dialog"][aria-label="Run executable options"]'
  await waitFor(
    () =>
      evaluate(`(() => {
    const options = ${selector(executablePopup)}
    if (!options) return false
    const bounds = options.getBoundingClientRect()
    return bounds.width > 0 && bounds.height > 0 && bounds.left >= 0 &&
      bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight &&
      options.contains(document.activeElement)
  })()`),
    "narrow executable popover containment and focus"
  )
  await key("Escape", 27)
  await waitFor(
    () => evaluate("!" + selector(executablePopup)),
    "narrow popover Escape"
  )
  await setViewport(1440, 900)
  await evaluate(`(() => {
    const original = window.fetch
    window.fetch = (input, init) => {
      if (typeof input === 'string' && input.endsWith('/services/discovery') &&
          JSON.parse(init.body).workingDirectory === ${literal(first)}) {
        window.fetch = original
        return original(input, {...init, signal: undefined}).then(response => new Promise(resolve => {
          window.releaseOldDiscovery = () => resolve(response)
        }))
      }
      return original(input, init)
    }
  })()`)
  await press("Rescan", dialog)
  await waitFor(
    () => evaluate("typeof window.releaseOldDiscovery === 'function'"),
    "old discovery response held"
  )
  await press("Browse", dialog)
  await see("Select project folder", "body")
  await fill(manual, serviceChild)
  await key("Enter", 13)
  await see("No child directories", "body")
  assert.equal(
    await evaluate("document.querySelectorAll('[role=dialog]').length"),
    2
  )
  await press("Select Folder", "body")
  await waitFor(
    () => evaluate("document.activeElement.textContent.trim()==='Browse'"),
    "service folder focus restoration"
  )
  assert.equal(await valueOf("#service-directory"), serviceChild)
  await see("npm run dev", dialog)
  await evaluate("window.releaseOldDiscovery()")
  await chooseCommand("Run executable", "npm", "npm", true)
  await chooseCommand("Run command", "build", "run build")
  await see("npm run build", dialog)
  await fill("#service-directory", first)
  await see("npm run build", dialog)
  await see("Your configured run command has been kept.", dialog)
  await fill("#service-directory", serviceChild)
  await see("Technology detected.", dialog)
  await press("Apply recommendation", dialog)
  await see("npm run dev", dialog)

  await evaluate(`(() => {
    const original = window.fetch
    window.fetch = (input, init) => {
      if (typeof input !== 'string' || !input.endsWith('/services/discovery')) return original(input, init)
      window.fetch = original
      return Promise.resolve(new Response(JSON.stringify({ ok: false, error: { code: 'DAEMON_UNAVAILABLE', message: 'Discovery unavailable.' } }), { status: 503 }))
    }
  })()`)
  await press("Rescan", dialog)
  await see(
    "Discovery unavailable. You can configure the command manually.",
    dialog
  )
  await chooseCommand(
    "Run executable",
    "custom executable",
    "Custom executable"
  )
  await fill("#service-executable", process.execPath)
  await chooseCommand("Run command", "custom command", "Custom command")
  await press("Add argument", dialog)
  await fill("#base-argument-0", "two words")
  await see('"two words"', dialog)
  await press("Rescan", dialog)
  await see("Technology detected.", dialog)
  assert.equal(await valueOf("#service-executable"), process.execPath)
  assert.equal(await valueOf("#base-argument-0"), "two words")
  await press("Apply recommendation", dialog)

  await press("Add pre-command", dialog)
  await chooseCommand("Pre-command 1 executable", "npm", "npm")
  await chooseCommand("Pre-command 1 command", "build", "run build")
  await measurePreCommands(1)
  await press("Add pre-command", dialog)
  await chooseCommand("Pre-command 2 executable", "npm", "npm")
  await chooseCommand("Pre-command 2 command", "build", "run build")
  await press("Add pre-command", dialog)
  await chooseCommand(
    "Pre-command 3 executable",
    "custom executable",
    "Custom executable"
  )
  const thirdRow = '[aria-label="Pre-command 3"]'
  await fill(thirdRow + ' input[id$="-executable"]', process.execPath)
  await chooseCommand(
    "Pre-command 3 command",
    "custom command",
    "Custom command"
  )
  await press("Add argument", thirdRow)
  await fill(thirdRow + ' input[id$="-argument-0"]', 'quoted "argument"')
  await measurePreCommands(3)

  const rowKeys = () =>
    evaluate(
      "[...document.querySelectorAll('[data-pre-command-row]')].map(el => el.dataset.preCommandRow)"
    )
  const keys = await rowKeys()
  await evaluate(control("Reorder pre-command 3", dialog) + ".focus()")
  await key("ArrowUp", 38)
  await waitFor(
    () =>
      evaluate(
        "document.activeElement.getAttribute('aria-label') === 'Reorder pre-command 2'"
      ),
    "move retains keyboard focus"
  )
  assert.deepEqual(await rowKeys(), [keys[0], keys[2], keys[1]])
  const dragPoints = await evaluate(`(() => {
    const editor = document.querySelector('[data-pre-command-editor]')
    editor.scrollIntoView({block:'center'})
    const rows = editor.querySelectorAll('[data-pre-command-row]')
    return [rows[0].firstElementChild, rows[2].firstElementChild].map(el => {
      const r = el.getBoundingClientRect()
      return {x: r.left + r.width / 2, y: r.top + r.height / 2}
    })
  })()`)
  await command("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    ...dragPoints[0],
  })
  await command("Input.dispatchMouseEvent", {
    type: "mousePressed",
    button: "left",
    buttons: 1,
    clickCount: 1,
    ...dragPoints[0],
  })
  await command("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    button: "left",
    buttons: 1,
    ...dragPoints[1],
  })
  await command("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    button: "left",
    clickCount: 1,
    ...dragPoints[1],
  })
  assert.deepEqual(await rowKeys(), [keys[2], keys[1], keys[0]])
  assert.equal(
    await evaluate(
      "document.body.innerText.includes('Pre-command execution is not available yet.')"
    ),
    false
  )
  assert.equal(
    await evaluate(
      selector('[aria-label="Pre-command order"]') + ".children.length"
    ),
    3
  )
  await fill("#service-name", "Browser UI service")
  await press("Create service", dialog)
  await see("Browser UI service")
  await waitFor(
    () => evaluate("!document.querySelector('[role=dialog]')"),
    "service creation dismissal"
  )
  await press("View details for Browser UI service", "main")
  await waitFor(
    () =>
      evaluate(
        `location.pathname === ${literal(`/projects/${id}/services/`)} + document.querySelector('[data-service-details]')?.dataset.serviceDetails`
      ),
    "service details route"
  )
  await see("Working directory")
  await see("Command preview")
  await see("Pre-commands")
  const detailWithPreCommands = await evaluate("location.pathname")
  const savedUrl = new URL("/api" + detailWithPreCommands, app)
  const saved = await waitFor(
    async () => (await json(savedUrl))?.data,
    "persisted service configuration"
  )
  assert.deepEqual(saved.arguments, ["run", "dev"])
  assert.deepEqual(
    saved.preCommands.map(({ executable, arguments: args }) => [
      executable,
      args,
    ]),
    [
      [process.execPath, ['quoted "argument"']],
      ["npm", ["run", "build"]],
      ["npm", ["run", "build"]],
    ]
  )
  await navigate(detailWithPreCommands)
  await see("Pre-commands")
  const runtimeOperation = (url) =>
    fetch(url, { method: "POST", headers: { "X-DevStation-CSRF": "1" } })
  const runtime = async () =>
    (await json(new URL(savedUrl.href + "/runtime")))?.data
  const currentExecution = () =>
    waitFor(
      async () => (await runtime())?.executionId,
      "current execution identity"
    )
  const output = '[aria-label="Service log output"]'
  const patch = async (data) => {
    const response = await fetch(savedUrl, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-DevStation-CSRF": "1" },
      body: JSON.stringify(data),
    })
    assert.equal(response.status, 200)
  }
  const release = join(serviceChild, "release-preparation")
  const held = [
    ["-e", "console.log('browser preparation first')"],
    [
      "-e",
      "const fs=require('node:fs'); console.log('browser preparation ready'); const t=setInterval(()=>{if(fs.existsSync(process.argv[1]))clearInterval(t)},20)",
      release,
    ],
    ["-e", "console.log('browser preparation third')"],
  ].map((args, index) => ({
    id: saved.preCommands[index].id,
    executable: process.execPath,
    arguments: args,
  }))
  await patch({
    executable: process.execPath,
    arguments: [
      "-e",
      "console.log('browser main ready'); setInterval(()=>{},1000)",
    ],
    preCommands: held,
  })
  await navigate(detailWithPreCommands)
  await press("Start", overview)
  await see("Pre-command 2 of 3 (1 complete)", overview)
  const firstExecution = await currentExecution()
  assert.ok(
    await evaluate(
      `["Start","Restart","Edit service","Remove service"].every(label => [...document.querySelectorAll(${literal(overview + " button")})].find(el => el.innerText === label)?.disabled)`
    )
  )
  await press("Stop", overview)
  await waitFor(
    async () => (await runtime())?.status === "STOPPED",
    "Stop during preparation"
  )
  await press("Start", overview)
  await see("Pre-command 2 of 3 (1 complete)", overview)
  const secondExecution = await currentExecution()
  assert.notEqual(firstExecution, secondExecution)
  await navigate(projectPath)
  await see("Pre-command 2 of 3 (1 complete)", "main")
  assert.equal(
    (await json(new URL("/api/daemon/status", app)))?.data.state,
    "connected"
  )
  const measureRuntimeStatus = async (status, state) => {
    for (const theme of ["light", "dark", "system"]) {
      await evaluate(`(() => {
      localStorage.setItem('theme', ${literal(theme)})
      window.dispatchEvent(new StorageEvent('storage', { key: 'theme', newValue: ${literal(theme)} }))
    })()`)
      await waitFor(
        () =>
          evaluate(
            `document.documentElement.classList.contains(${literal(theme === "dark" ? "dark" : "light")})`
          ),
        theme + " preparation theme"
      )
      for (const [width, height] of viewportMatrix) {
        await setViewport(width, height)
        assert.equal(
          await evaluate("document.documentElement.scrollWidth - innerWidth"),
          0
        )
        const row = '[data-service-id="' + saved.id + '"]'
        await see(status, row)
        const contained = await evaluate(`(() => {
        const row = document.querySelector(${literal(row)})
        const status = row.querySelector('[role=status]')
        const rect = row.getBoundingClientRect()
        const bounds = status.getBoundingClientRect()
        return bounds.left >= rect.left && bounds.right <= rect.right
      })()`)
        assert.equal(contained, true)
        if (
          (theme === "light" && width === 1440) ||
          (theme === "dark" && width === 375)
        ) {
          await evaluate(selector(row) + ".scrollIntoView({block:'center'})")
          await capture(`${state}-${theme}-${width}`)
        }
      }
    }
  }
  await measureRuntimeStatus("Pre-command 2 of 3 (1 complete)", "preparation")
  await setViewport(1440, 900)
  await press("View logs for Browser UI service", "main")
  await see("browser preparation first", output)
  await see("browser preparation ready", output)
  await writeFile(release, "")
  await see("browser preparation third", output)
  await see("browser main ready", output)
  assert.equal(await currentExecution(), secondExecution)
  await navigate(detailWithPreCommands)
  await see("Running", overview)
  await capture("preparation-running")
  await rm(release)
  await press("Restart", overview)
  await see("Pre-command 2 of 3 (1 complete)", overview)
  assert.notEqual(await currentExecution(), secondExecution)
  await navigate(projectPath)
  await press("Stop All", "main")
  await waitFor(
    async () => (await runtime())?.status === "STOPPED",
    "Stop All during preparation"
  )
  await patch({
    preCommands: [
      held[0],
      {
        ...held[1],
        arguments: [
          "-e",
          "console.error('browser preparation failure'); process.exitCode=27",
        ],
      },
      held[2],
    ],
  })
  const eligible = await fetch(new URL(`/api/projects/${id}/services`, app), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-DevStation-CSRF": "1" },
    body: JSON.stringify({
      name: "Eligible service fixture",
      category: "CUSTOM",
      workingDirectory: serviceChild,
      executable: process.execPath,
      arguments: ["-e", "setInterval(() => {}, 1000)"],
    }),
  })
  assert.equal(eligible.status, 201)
  const eligibleId = (await eligible.json()).data.id
  const eligibleUrl = new URL(`/api/projects/${id}/services/${eligibleId}`, app)
  await navigate(projectPath)
  await see("Eligible service fixture")
  await press("Start All", "main")
  await see("Pre-command 2 of 3 failed. Exited with code 27.", "main")
  await measureRuntimeStatus("Failed", "preparation-failed")
  await setViewport(1440, 900)
  await capture("preparation-failed")
  await waitFor(async () => {
    const ordinary = await json(new URL(eligibleUrl.href + "/runtime"))
    return ordinary?.data.status === "RUNNING"
  }, "Start All started the eligible service")
  await waitFor(
    async () => (await runtime())?.status === "FAILED",
    "failed runtime"
  )
  await press("View logs for Browser UI service", "main")
  await see("browser preparation failure", output)
  assert.equal(
    await evaluate(
      selector(output) + ".innerText.includes('browser main ready')"
    ),
    false
  )
  await patch({
    executable: saved.executable,
    arguments: saved.arguments,
    preCommands: saved.preCommands.map(
      ({ id, executable, arguments: args }) => ({
        id,
        executable,
        arguments: args,
      })
    ),
  })
  assert.equal(
    (await runtimeOperation(new URL(eligibleUrl.href + "/stop"))).status,
    200
  )
  assert.equal(
    (
      await fetch(eligibleUrl, {
        method: "DELETE",
        headers: { "X-DevStation-CSRF": "1" },
      })
    ).status,
    200
  )
  await navigate(detailWithPreCommands)
  await see("Pre-commands")
  const editOverview = control("Edit service", overview)
  await press("Edit service", overview)
  await see("Edit service", dialog)
  assert.equal(await valueOf("#service-name"), "Browser UI service")
  assert.deepEqual(
    await rowKeys(),
    saved.preCommands.map(({ id }) => "pre-" + id)
  )
  await evaluate(control("Reorder pre-command 1", dialog) + ".focus()")
  await key("ArrowDown", 40)
  await press("Save changes", dialog)
  await waitFor(async () => {
    const current = (await json(savedUrl))?.data
    return current?.preCommands[1]?.id === saved.preCommands[0].id
  }, "reordered command persistence")
  await press("Edit service", overview)
  await see("Edit service", dialog)
  for (let index = 3; index > 0; index--)
    await press(`Remove pre-command ${index}`, dialog)
  await waitFor(
    () => evaluate("document.activeElement.innerText === 'Add pre-command'"),
    "removed row restores Add button focus"
  )
  await press("Save changes", dialog)
  await waitFor(
    () => evaluate("!document.querySelector('[role=dialog]')"),
    "service edit dismissal"
  )
  assert.deepEqual((await json(savedUrl)).data.preCommands, [])
  await waitFor(
    () => evaluate(`document.activeElement === (${editOverview})`),
    "overview edit focus restoration"
  )
  return savedUrl
}

async function verifyBrowser() {
  if (!smartServiceOnly)
    assert.equal(
      database.prepare('SELECT COUNT(*) FROM "Project"').pluck().get(),
      0,
      "Empty test database required for empty-state assertion"
    )
  await Promise.all([first, second, moved, large].map((dir) => mkdir(dir)))
  await mkdir(serviceChild)
  await Promise.all(
    Array.from({ length: 201 }, (_, index) =>
      mkdir(join(large, "Folder " + String(index).padStart(3, "0")))
    )
  )
  await writeFile(join(first, "fixture.txt"), "keep this file")
  await writeFile(
    join(first, "package.json"),
    JSON.stringify({
      name: "service-root-fixture",
      packageManager: "npm@11.0.0",
      dependencies: { next: "16.0.0" },
      scripts: { dev: "fixture body", lint: "fixture body" },
    })
  )
  await writeFile(
    join(serviceChild, "package.json"),
    JSON.stringify({
      name: "service-child-fixture",
      packageManager: "npm@11.0.0",
      dependencies: { next: "16.0.0" },
      scripts: { dev: "fixture body", build: "fixture body" },
    })
  )

  app.port = String(await port())
  upstream.port = String(await port())
  isolatedNextDir =
    nextMode === "dev" ? `.next/verification-${app.port}` : undefined
  const env = {
    ...process.env,
    DEVSTATION_SQLITE_FILE: sqliteFile,
    DEVSTATION_ENV_ENCRYPTION_KEY: encryptionKey,
    DAEMON_HOST: "127.0.0.1",
    DAEMON_PORT: upstream.port,
    DAEMON_URL: upstream.origin,
    DAEMON_AUTH_TOKEN: token,
    DEVSTATION_WEB_PORT: app.port,
    ...(isolatedNextDir ? { DEVSTATION_NEXT_DIST_DIR: isolatedNextDir } : {}),
  }
  const startDaemon = () =>
    start(process.execPath, ["dist/daemon/src/index.js"], {
      ...env,
      NODE_ENV: "test",
    })
  daemon = startDaemon()
  start(
    process.execPath,
    nextMode === "dev" || smartServiceOnly
      ? [
          "--experimental-transform-types",
          "scripts/web-server.mjs",
          nextMode,
          "--hostname",
          "127.0.0.1",
          "--port",
          app.port,
        ]
      : [
          "node_modules/next/dist/bin/next",
          "start",
          "--hostname",
          "127.0.0.1",
          "--port",
          app.port,
        ],
    { ...env, NODE_ENV: nextMode === "dev" ? "development" : "production" }
  )
  const status = () => json(new URL("/api/daemon/status", app))
  await waitFor(
    async () => (await status())?.data?.state === "connected",
    "healthy production runtimes",
    20_000
  )
  const liveUrl = new URL("/health/live", upstream)
  const unauthorized = await fetch(liveUrl, {
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(unauthorized.status, 401)
  assert.equal((await unauthorized.json()).ok, false)
  const authorized = await fetch(liveUrl, {
    headers: { Authorization: "Bearer " + token },
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(authorized.status, 200)
  assert.equal((await authorized.json()).ok, true)
  console.log("Compiled daemon liveness and browser gateway readiness passed")

  const profile = join(fixture, "browser-profile")
  const browserEnv = { ...process.env }
  for (const key of [
    "DATABASE_URL",
    "TEST_DATABASE_URL",
    "DAEMON_AUTH_TOKEN",
    "DEVSTATION_ENV_ENCRYPTION_KEY",
  ])
    delete browserEnv[key]
  start(
    browserPath,
    [
      ...(headed ? [] : ["--headless=new"]),
      ...(process.env.DEVSTATION_BROWSER_NO_SANDBOX === "1"
        ? ["--no-sandbox"]
        : []),
      "--disable-gpu",
      "--force-device-scale-factor=1",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      "--user-data-dir=" + profile,
      "about:blank",
    ],
    browserEnv
  )
  let target
  await waitFor(async () => {
    const file = await readFile(
      join(profile, "DevToolsActivePort"),
      "utf8"
    ).catch(() => "")
    if (!file) return false
    target = (
      await json("http://127.0.0.1:" + file.split(/\r?\n/)[0] + "/json/list")
    )?.find((entry) => entry.type === "page")
    return target
  }, "Edge DevTools")
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await waitFor(
    () => socket.readyState === WebSocket.OPEN,
    "DevTools connection"
  )
  socket.onmessage = ({ data }) => {
    if (data.includes(token)) tokenSeen = true
    const { id, method, params } = JSON.parse(data)
    if (id) pending.get(id)?.(JSON.parse(data))
    if (method === "Page.javascriptDialogOpening")
      void command("Page.handleJavaScriptDialog", {
        accept: false,
      }).catch((error) => errors.push(error.message))
    if (method === "Runtime.exceptionThrown")
      errors.push("Uncaught browser exception")
    if (method === "Runtime.consoleAPICalled" && params.type === "error")
      errors.push(
        params.args
          .map((arg) => arg.value ?? arg.description)
          .join(" ")
          .replaceAll(token, "[redacted]")
      )
    if (method === "Network.requestWillBeSent")
      requests.set(params.requestId, params.request)
    if (
      method === "Network.responseReceived" &&
      params.response.url.startsWith(app.origin)
    )
      responses.push([
        params.response.status,
        new URL(params.response.url).pathname,
        params.requestId,
      ])
    if (
      method === "Network.loadingFailed" &&
      !params.canceled &&
      requests.get(params.requestId)?.url.startsWith(app.origin)
    )
      failures.push(params.errorText)
  }
  for (const domain of ["Page", "Runtime", "Network"])
    await command(domain + ".enable")
  console.log("Browser:", (await command("Browser.getVersion")).product)
  if (process.argv.includes("--workspace")) {
    const manifest = join(first, "package.json")
    const pkg = JSON.parse(await readFile(manifest, "utf8"))
    pkg.scripts.dev = "next dev"
    await writeFile(manifest, JSON.stringify(pkg))
    await command("Page.addScriptToEvaluateOnNewDocument", {
      source: `const originalFetch = window.fetch.bind(window)
        window.fetch = (input, init) =>
          input === "/api/application-update"
            ? Promise.resolve(Response.json({ update: null }))
            : originalFetch(input, init)`,
    })
    await setViewport(1280, 800)
    await navigate("/projects/new")
    await fill("#project-path", first)
    await fill("#project-name", "Workspace fixture")
    await see("Environment & dependencies", "body")
    await press("Import project")
    await see("Rescan Project", "body")
    pkg.scripts.test = "node test.js"
    await writeFile(manifest, JSON.stringify(pkg))
    await press("Rescan Project")
    await see("New command · . · test", "body")
    await press("Apply review (0 new)")
    await waitFor(
      () => evaluate("!document.querySelector('[role=dialog]')"),
      "review saved"
    )
    await press("Rescan Project")
    await see("No changes detected.", "body")
    await verifyBrowserTraffic()
    console.log("Workspace import and repeat rescan passed")
    return
  }
  if (smartServiceOnly) {
    const response = await fetch(new URL("/api/projects", app), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-DevStation-CSRF": "1" },
      body: JSON.stringify({ name, rootPath: first }),
    })
    assert.equal(response.status, 201)
    const { id } = (await response.json()).data
    const projectPath = "/projects/" + id
    await setViewport(1440, 900)
    await navigate(projectPath)
    const serviceUrl = await verifySmartService(
      id,
      projectPath,
      '[role="dialog"]',
      '[aria-label="Absolute directory path"]'
    )
    const configured = await fetch(serviceUrl, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-DevStation-CSRF": "1" },
      body: JSON.stringify({
        executable: process.execPath,
        arguments: ["-e", "setInterval(() => {}, 1000)"],
      }),
    })
    assert.equal(configured.status, 200)
    await press("Start", overview)
    await waitFor(
      async () =>
        (await json(new URL(serviceUrl.href + "/runtime")))?.data.status ===
        "RUNNING",
      "ordinary managed startup"
    )
    await press("Stop", overview)
    await waitFor(
      async () =>
        (await json(new URL(serviceUrl.href + "/runtime")))?.data.status ===
        "STOPPED",
      "ordinary managed stop"
    )
    await verifyBrowserTraffic()
    console.log("Smart service configuration verified in " + nextMode + " mode")
    return
  }
  await command("Network.emulateNetworkConditions", {
    offline: false,
    latency: 280,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await navigate("/projects")
  await waitFor(
    () => evaluate("!!document.querySelector('[data-home-workspace]')"),
    "initial loading state"
  )
  await see("No recently opened projects")
  await measureHome("empty registry")
  await verifyBreadcrumb(["Home"])
  await capture("home-navigation-empty")
  await command("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await press("Create Project...", "main")
  await see("Create project", "[data-project-management-dialog]")
  assert.equal(await evaluate("location.pathname"), "/projects")
  assert.ok(await evaluate(selector("form button[type=submit]") + ".disabled"))
  await press("Cancel", "[data-project-management-dialog]")
  await see("No recently opened projects")
  await waitFor(
    () =>
      evaluate(
        `document.activeElement === (${control("Create Project...", "main")})`
      ),
    "Home create focus restored"
  )
  await verifyRegistrationAction(
    "Add Existing Project...",
    "main",
    "#project-path",
    control("Add Existing Project...", "main")
  )
  await press("Create Project...", "main")
  await press("Browse")
  const dialog = '[role="dialog"]'
  const pickerDialog =
    '[role="dialog"]:has([aria-label="Absolute directory path"])'
  const manual = '[aria-label="Absolute directory path"]'
  await see("Select project folder", pickerDialog)
  const roots = await json(new URL("/api/filesystem/roots", app))
  assert.ok(roots.data.roots.length >= 1)
  for (const root of roots.data.roots.slice(0, 2)) {
    await press(root.path, pickerDialog)
    await waitFor(
      async () => (await valueOf(manual)) === root.path,
      "drive selection " + root.path
    )
  }
  console.log(
    "Drive buttons exercised: " + Math.min(roots.data.roots.length, 2)
  )
  const go = async (path) => {
    await waitFor(
      () => evaluate("Boolean(" + selector(manual) + ")"),
      "manual directory input"
    )
    await evaluate(
      selector(manual) + ".focus();" + selector(manual) + ".select()"
    )
    await command("Input.insertText", { text: path })
    await key("Enter", 13)
  }
  await go(join(fixture, "missing"))
  await see("This directory is unavailable", pickerDialog)
  await command("Network.emulateNetworkConditions", {
    offline: false,
    latency: 600,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await go(large)
  await see("Loading directories", pickerDialog)
  await see("Only the first 200 directories", pickerDialog)
  await command("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  assert.equal(
    await evaluate(
      "document.querySelectorAll('[aria-label=Directories] button').length"
    ),
    200
  )
  await press("Folder 199", pickerDialog)
  await see("No child directories", pickerDialog)
  await go(moved)
  await see("No child directories", pickerDialog)
  await inspectLayout("long-path folder dialog")
  await go(fixture)
  await see("First Project 日本語", pickerDialog)
  await press("First Project 日本語", pickerDialog)
  await see("web app", pickerDialog)
  await press("Go to parent directory", pickerDialog)
  await see("First Project 日本語", pickerDialog)
  for (const modifiers of [0, 1]) {
    for (let index = 0; index < 15; index++) {
      await key("Tab", 9, modifiers)
      assert.ok(
        await evaluate(
          selector(pickerDialog) + ".contains(document.activeElement)"
        ),
        "Focus escaped folder dialog"
      )
    }
  }
  await key("Escape", 27)
  await waitFor(
    () => evaluate("!document.querySelector(" + literal(pickerDialog) + ")"),
    "Escape dismissal"
  )
  await waitFor(
    () => evaluate("document.activeElement.textContent.trim()==='Browse'"),
    "focus restored to Browse"
  )
  assert.equal(await valueOf("#project-path"), "")
  await press("Browse")
  await go(second)
  await see("No child directories", pickerDialog)
  await press("Cancel", pickerDialog)
  await waitFor(
    () => evaluate("document.activeElement.textContent.trim()==='Browse'"),
    "Cancel restores focus"
  )
  assert.equal(await valueOf("#project-path"), "")
  await press("Browse")
  await go(first)
  await see("web app", pickerDialog)
  await press("Select Folder", pickerDialog)
  await waitFor(
    async () => (await valueOf("#project-name")) === "First Project 日本語",
    "suggested project name"
  )
  assert.equal(await valueOf("#project-path"), first)
  await fill("#project-name", name)
  await press("Browse")
  await go(first)
  await see("web app", pickerDialog)
  await press("Select Folder", pickerDialog)
  assert.equal(await valueOf("#project-name"), name)
  await fill("#project-description", "Persisted browser description")
  await fill("#project-path", join(fixture, "missing"))
  await press("Create Project", management)
  await see("The directory does not exist.", "[role=alert]")
  assert.equal(
    await valueOf("#project-description"),
    "Persisted browser description"
  )
  await fill("#project-path", first)
  await command("Network.emulateNetworkConditions", {
    offline: false,
    latency: 280,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await press("Create Project", management)
  assert.ok(await evaluate(selector("form button[type=submit]") + ".disabled"))
  await key("Enter", 13)
  await see("Persisted browser description")
  await waitFor(
    () =>
      evaluate(
        "/^\\/projects\\/[^/]+$/.test(location.pathname) && location.pathname !== '/projects/new'"
      ),
    "registration redirect"
  )
  const projectPath = await evaluate("location.pathname")
  const id = projectPath.split("/").at(-1)
  assert.equal(
    [...requests.values()].filter(
      ({ method, url }) =>
        method === "POST" && url === app.origin + "/api/projects"
    ).length,
    1
  )
  assert.equal(
    [...requests.values()].filter(
      ({ method, url }) =>
        method === "POST" && url === app.origin + "/api/filesystem/validate"
    ).length,
    2
  )
  await command("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await verifySmartService(id, projectPath, dialog, manual)
  const environmentLabel = "Environment variables"
  const compactEnvironmentLabel = "Environment Variables for Browser UI service"
  const browserServiceId = await evaluate(
    "document.querySelector('[data-service-details]').dataset.serviceDetails"
  )
  const environmentUrl = (profile) =>
    new URL(
      `/api/projects/${id}/services/${browserServiceId}/environments/${profile}`,
      app
    )
  const fetchProfile = async (name) => {
    let result
    await waitFor(async () => {
      result = (await json(environmentUrl(name)))?.data
      return result
    }, name + " environment API response")
    return result
  }
  const variableKey = (index) => `[aria-label="Variable key ${index}"]`
  const variableValue = (index) => `[aria-label="Variable value ${index}"]`
  const waitForValue = (index, value) =>
    waitFor(
      async () => (await valueOf(variableValue(index))) === value,
      `variable ${index} value state`
    )
  const chooseProfile = (label) =>
    click(
      `[...document.querySelectorAll('[role=tab]')].find(tab => tab.textContent.startsWith(${literal(label)}))`,
      label
    )
  const closeEnvironment = async () => {
    await press("Cancel", dialog)
    await waitFor(
      () => evaluate("!document.querySelector('[role=dialog]')"),
      "environment dismissal"
    )
  }
  const environmentControl = control(environmentLabel, overview)
  await waitFor(
    () =>
      evaluate(`(() => {
      const trigger = ${environmentControl}
      if (!trigger || trigger.disabled || document.body.style.pointerEvents === 'none') return false
      trigger.focus()
      return document.activeElement === trigger
    })()`),
    "environment trigger keyboard focus after editing"
  )
  await key("Enter", 13)
  await see("Environment Variables", dialog)
  await waitFor(
    () =>
      evaluate(
        "document.querySelector('[role=dialog] table')?.rows.length === 2"
      ),
    "empty environment table with Add variable"
  )
  await press("Add variable", dialog)
  assert.equal(
    await evaluate("document.activeElement.getAttribute('aria-label')"),
    "Variable key 1"
  )
  await fill(variableKey(1), "BROWSER_MARKER")
  await fill(variableValue(1), "development")
  await press("Hide BROWSER_MARKER", dialog)
  await press("Reveal BROWSER_MARKER", dialog)
  await waitForValue(1, "development")
  await press("Add variable", dialog)
  await fill(variableKey(2), "browser_marker")
  await see("Variable names must be unique", "[role=alert]")
  assert.equal(
    await evaluate(control("Save Changes", dialog) + ".disabled"),
    true
  )
  await press("Remove browser_marker", dialog)
  await press("Import variables", dialog)
  const pastedEnvironment =
    '# Import a quoted value\nBROWSER_PASTED="one=two # three"'
  await fill("#environment-import textarea", pastedEnvironment)
  await press("Add pasted variables", dialog)
  await press("Reveal BROWSER_PASTED", dialog)
  await waitForValue(2, "one=two # three")
  await fill("#environment-import textarea", "browser_marker=duplicate")
  await press("Add pasted variables", dialog)
  await see("already exists in this environment", "[role=alert]")
  assert.equal(await evaluate(selector(variableKey(3)) + " === null"), true)
  await press("Remove BROWSER_PASTED", dialog)
  await press("Import variables", dialog)
  await chooseProfile("Testing")
  await press("Add variable", dialog)
  await fill(variableKey(1), "PATH")
  await fill(variableValue(1), "testing")
  await press("Save Changes", dialog)
  await see("This variable name is reserved.", "[role=alert]")
  assert.equal(
    await evaluate(
      selector(variableKey(1)) + ".getAttribute('aria-describedby')"
    ),
    "environment-editor-error"
  )
  await chooseProfile("Development")
  await waitForValue(1, "development")
  assert.equal(
    await evaluate("!!document.querySelector('#environment-editor-error')"),
    false
  )
  await chooseProfile("Testing")
  await waitForValue(1, "testing")
  await see("This variable name is reserved.", "[role=alert]")
  await press("Remove PATH", dialog)
  await press("Import variables", dialog)
  const environmentFile = join(fixture, ".env.testing")
  await writeFile(
    environmentFile,
    "\uFEFF# Test profile\r\nexport BROWSER_MARKER=testing\r\n"
  )
  const { result: fileInput } = await command("Runtime.evaluate", {
    expression: selector('#environment-import input[type="file"]'),
  })
  await command("DOM.setFileInputFiles", {
    files: [environmentFile],
    objectId: fileInput.objectId,
  })
  await press("Reveal BROWSER_MARKER", dialog)
  await waitForValue(1, "testing")
  await press("Save Changes", dialog)
  await waitFor(
    () => evaluate("!document.querySelector('[role=dialog]')"),
    "both profiles saved"
  )
  for (const name of ["DEVELOPMENT", "TESTING"]) {
    const { rows } = await fetchProfile(name)
    assert.equal(rows[0].key, "BROWSER_MARKER")
    assert.equal(rows[0].sensitive, true)
    assert.equal(Object.hasOwn(rows[0], "value"), false)
  }

  // Seed a legacy non-sensitive row through the real API.
  const development = await fetchProfile("DEVELOPMENT")
  const legacySave = await fetch(environmentUrl("DEVELOPMENT"), {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-DevStation-CSRF": "1" },
    body: JSON.stringify({
      revision: development.revision,
      rows: [
        {
          id: development.rows[0].id,
          key: "BROWSER_MARKER",
          sensitive: true,
          locked: false,
        },
        {
          key: "LEGACY_MARKER",
          value: "legacy",
          sensitive: false,
          locked: false,
        },
      ],
    }),
  })
  assert.equal(legacySave.status, 200)
  await legacySave.body.cancel()
  const revealResponses = () =>
    responses.filter(
      ([status, path]) => status === 200 && path.endsWith("/reveal")
    )
  const beforeReveal = revealResponses().length
  await press(environmentLabel, overview)
  await see("Environment Variables", dialog)
  await waitForValue(2, "legacy")
  await waitForValue(1, "")
  assert.equal(revealResponses().length, beforeReveal)
  assert.equal(
    await evaluate(
      "!!document.querySelector('[role=dialog] input[type=checkbox]')"
    ),
    false
  )
  assert.deepEqual(
    await evaluate(
      "[...document.querySelectorAll('[role=dialog] th')].map(th=>th.textContent)"
    ),
    ["Variable", "Value", "Actions"]
  )
  assert.equal(
    await evaluate(
      "getComputedStyle(document.querySelector('[role=dialog] td input')).borderTopWidth"
    ),
    "0px"
  )
  await press("Reveal BROWSER_MARKER", dialog)
  await waitForValue(1, "development")
  assert.ok(
    revealResponses()
      .at(-1)[1]
      .endsWith("/DEVELOPMENT/" + development.rows[0].id + "/reveal")
  )
  await press("Hide BROWSER_MARKER", dialog)
  await waitForValue(1, "")
  await chooseProfile("Testing")
  await waitForValue(1, "")
  assert.equal(await valueOf(variableKey(2)), undefined)
  await press("Lock BROWSER_MARKER", dialog)
  await waitFor(
    async () => (await fetchProfile("TESTING")).rows[0].locked,
    "stored Testing lock"
  )
  assert.equal(await evaluate(selector(variableKey(1)) + ".disabled"), true)
  assert.equal(await evaluate(selector(variableValue(1)) + ".disabled"), true)
  assert.equal(
    await evaluate(control("Remove BROWSER_MARKER", dialog) + ".disabled"),
    true
  )
  await press("Reveal BROWSER_MARKER", dialog)
  await waitForValue(1, "testing")
  await chooseProfile("Development")
  await waitForValue(1, "")
  assert.equal(await evaluate(selector(variableKey(1)) + ".disabled"), false)
  await fill(variableValue(2), "legacy-edited")
  await press("Save Changes", dialog)
  await waitFor(
    () => evaluate("!document.querySelector('[role=dialog]')"),
    "legacy edit saved"
  )
  assert.deepEqual(
    (await fetchProfile("DEVELOPMENT")).rows.map(({ sensitive, value }) => [
      sensitive,
      value,
    ]),
    [
      [true, undefined],
      [false, "legacy-edited"],
    ]
  )

  await press(environmentLabel, overview)
  await chooseProfile("Testing")
  await waitForValue(1, "")
  await press("Unlock BROWSER_MARKER", dialog)
  await waitFor(
    async () => !(await fetchProfile("TESTING")).rows[0].locked,
    "stored Testing unlock"
  )
  await fill(variableValue(1), "cancelled")
  await press("Cancel", dialog)
  await see("Discard unsaved environment changes?", "[role=alertdialog]")
  await press("Keep editing", "[role=alertdialog]")
  await press("Cancel", dialog)
  await see("Discard unsaved environment changes?", "[role=alertdialog]")
  await press("Discard changes", "[role=alertdialog]")
  await waitFor(
    () => evaluate("!document.querySelector('[role=dialog]')"),
    "dirty environment discard"
  )
  await press(environmentLabel, overview)
  await chooseProfile("Testing")
  await waitForValue(1, "")
  await press("Reveal BROWSER_MARKER", dialog)
  await waitForValue(1, "testing")
  await press("Hide BROWSER_MARKER", dialog)
  await waitForValue(1, "")
  await closeEnvironment()
  await waitFor(
    () => evaluate(`document.activeElement === (${environmentControl})`),
    "overview environment focus restoration"
  )
  const backToProject = control(
    "Back to project services",
    "[data-service-details] > div:first-child"
  )
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 })
  assert.deepEqual(
    await evaluate(`(() => {
      const link = ${backToProject}
      const style = getComputedStyle(link)
      return {
        tag: link.tagName,
        href: link.getAttribute('href'),
        variant: link.dataset.variant,
        controls: link.parentElement.querySelectorAll('a, button').length,
        surface: [style.backgroundColor, style.borderTopColor],
      }
    })()`),
    {
      tag: "A",
      href: projectPath,
      variant: "ghost",
      controls: 1,
      surface: Array(2).fill("rgba(0, 0, 0, 0)"),
    }
  )
  await evaluate(`${backToProject}.focus()`)
  await key("Tab", 9)
  await key("Tab", 9, 8)
  assert.ok(
    await evaluate(`(() => {
      const link = ${backToProject}
      return document.activeElement === link && link.matches(':focus-visible') &&
        getComputedStyle(link).boxShadow !== 'none'
    })()`),
    "back link keyboard focus"
  )
  await key("Enter", 13)
  await waitFor(
    () => evaluate(`location.pathname === ${literal(projectPath)}`),
    "back link keyboard navigation to owning project"
  )
  await see("Browser UI service")
  const firstServiceId = (
    await json(new URL(`/api/projects/${id}/services`, app))
  ).data.services[0].id
  const markerFile = join(serviceChild, "environment-marker.txt")
  const launchScript =
    "require('node:fs').writeFileSync(process.argv[1], process.env.BROWSER_MARKER); setInterval(() => {}, 1000)"
  const runnable = await fetch(
    new URL(`/api/projects/${id}/services/${firstServiceId}`, app),
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-DevStation-CSRF": "1" },
      body: JSON.stringify({
        executable: process.execPath,
        arguments: ["-e", launchScript, markerFile],
      }),
    }
  )
  assert.equal(runnable.status, 200)
  await click(
    selector('[aria-label="Execution environment"]'),
    "execution environment selector"
  )
  await click(
    "[...document.querySelectorAll('[role=option]')].find(item => item.textContent.trim() === 'Testing')",
    "Testing option"
  )
  await waitFor(
    () =>
      evaluate(
        "document.querySelector('[aria-label=\"Execution environment\"]')?.innerText.includes('Testing')"
      ),
    "Testing selection"
  )
  await press("Start Browser UI service", "main")
  await waitFor(
    async () =>
      (await readFile(markerFile, "utf8").catch(() => "")) === "testing",
    "Testing process environment"
  )
  await waitFor(
    async () =>
      (
        await json(
          new URL(`/api/projects/${id}/services/${firstServiceId}/runtime`, app)
        )
      )?.data?.launchEnvironment === "TESTING",
    "Testing runtime metadata"
  )
  await click(
    selector('[aria-label="Execution environment"]'),
    "execution environment selector"
  )
  await click(
    "[...document.querySelectorAll('[role=option]')].find(item => item.textContent.trim() === 'Development')",
    "Development option"
  )
  assert.equal(
    (
      await json(
        new URL(`/api/projects/${id}/services/${firstServiceId}/runtime`, app)
      )
    ).data.launchEnvironment,
    "TESTING"
  )
  await press("Stop Browser UI service", "main")
  try {
    await waitFor(
      async () =>
        (
          await json(
            new URL(
              `/api/projects/${id}/services/${firstServiceId}/runtime`,
              app
            )
          )
        )?.data?.status === "STOPPED",
      "Testing process stop",
      20_000
    )
  } catch (error) {
    console.error(
      "Testing stop runtime:",
      JSON.stringify(
        await json(
          new URL(`/api/projects/${id}/services/${firstServiceId}/runtime`, app)
        )
      )
    )
    console.error(
      "Testing stop UI alert:",
      await evaluate("document.querySelector('main [role=alert]')?.innerText")
    )
    throw error
  }
  const detailPath = `/projects/${id}/services/${firstServiceId}`
  const readRuntime = async () =>
    (await json(new URL("/api" + detailPath + "/runtime", app)))?.data
  const assertAvailability = (status, enabled) =>
    waitFor(
      () =>
        evaluate(`(() => {
        const section = document.querySelector(${literal(overview)})
        const buttons = section?.querySelectorAll('[role=group] button')
        return section?.querySelector('[role=status]')?.textContent === ${literal(status)} &&
          JSON.stringify([...buttons].filter(button => !button.disabled).map(button => button.textContent)) ===
            ${literal(literal(enabled))}
      })()`),
      status + " overview action availability"
    )
  await navigate(detailPath)
  const stoppedActions = [
    "Start",
    "View logs",
    "Environment variables",
    "Edit service",
    "Remove service",
  ]
  const runningActions = [
    "Stop",
    "Restart",
    "View logs",
    "Environment variables",
  ]
  await assertAvailability("Stopped", stoppedActions)
  await evaluate(`(() => {
    const group = document.querySelector(${literal(overview)}).querySelector('[role=group]')
    const buttons = [...group.querySelectorAll('button')]
    const observer = new MutationObserver(() => {
      if (buttons.slice(0, 3).every(button => button.disabled) &&
          buttons[0].querySelector('.animate-spin')) {
        group.dataset.observedPendingStart = 'true'
        observer.disconnect()
      }
    })
    observer.observe(group, { attributes: true, childList: true, subtree: true })
  })()`)
  await press("Start", overview)
  await waitFor(
    async () =>
      (await readFile(markerFile, "utf8").catch(() => "")) === "development",
    "Development process environment"
  )
  await assertAvailability("Running", runningActions)
  assert.ok(
    await evaluate(
      `!!document.querySelector(${literal(overview + " [data-observed-pending-start]")})`
    )
  )
  const started = await readRuntime()
  assert.equal(started.launchEnvironment, "DEVELOPMENT")
  await press("Restart", overview)
  await waitFor(async () => {
    const runtime = await readRuntime()
    return (
      runtime?.status === "RUNNING" &&
      runtime.executionId !== started.executionId
    )
  }, "overview restart creates a new managed execution")
  assert.equal((await readRuntime()).launchEnvironment, "DEVELOPMENT")
  await assertAvailability("Running", runningActions)
  await press("Stop", overview)
  await waitFor(
    async () =>
      (
        await json(
          new URL(`/api/projects/${id}/services/${firstServiceId}/runtime`, app)
        )
      )?.data?.status === "STOPPED",
    "Development process stop"
  )
  await assertAvailability("Stopped", stoppedActions)
  await press("Back to project services", "main")
  await waitFor(
    () => evaluate(`location.pathname === ${literal(projectPath)}`),
    "return to compact services before reloading"
  )
  const secondServiceId = randomUUID()
  const longServiceName = "Second browser service " + "x".repeat(88)
  database.prepare(
    'INSERT INTO "Service" ("id","projectId","name","category","workingDirectory","executable","updatedAt") VALUES (?,?,?,?,?,?,CURRENT_TIMESTAMP)'
  ).run(...[
      secondServiceId,
      id,
      longServiceName,
      "CUSTOM",
      serviceChild,
      join(serviceChild, "missing.exe"),
    ])
  await command("Page.reload", { ignoreCache: true })
  await see("2 configured")
  const flatRows = await evaluate(`(() => {
    const rows = [...document.querySelectorAll('[data-service-id]')]
    const section = document.querySelector('[aria-labelledby=project-services]')
    const root = document.querySelector('[aria-labelledby=project-root-directory]')
    const border = element => { const style = getComputedStyle(element); return { top: parseFloat(style.borderTopWidth), right: parseFloat(style.borderRightWidth), bottom: parseFloat(style.borderBottomWidth), left: parseFloat(style.borderLeftWidth) } }
    const appearance = el => { const style = getComputedStyle(el); return [style.borderColor, style.borderRadius, style.backgroundColor] }
    const header = section.firstElementChild
    return { count: rows.length, section: border(section), root: border(root), surfaces: [appearance(section), appearance(root)], header: border(header), headerTouchesFirstRow: header.getBoundingClientRect().bottom === rows[0].getBoundingClientRect().top, rows: rows.map(border), names: rows.map(row => row.querySelector('h3')?.textContent), actions: rows.map(row => [...row.querySelectorAll('button')].map(button => button.getAttribute('aria-label')).filter(Boolean)), detailsLinks: rows.map(row => row.querySelector('a[href*="/services/"]')?.getAttribute('href')) }
  })()`)
  assert.equal(flatRows.count, 2)
  assert.deepEqual(flatRows.names, ["Browser UI service", longServiceName])
  assert.deepEqual(flatRows.section, { top: 1, right: 1, bottom: 1, left: 1 })
  assert.deepEqual(flatRows.section, flatRows.root)
  assert.deepEqual(flatRows.surfaces[0], flatRows.surfaces[1])
  assert.equal(flatRows.header.bottom, 1)
  assert.equal(flatRows.headerTouchesFirstRow, true)
  assert.equal(flatRows.rows[0].top, 0)
  assert.equal(flatRows.rows[0].right, 0)
  assert.ok(flatRows.rows[0].bottom > 0)
  assert.equal(flatRows.rows[0].left, 0)
  assert.equal(flatRows.rows[1].top, 0)
  assert.equal(flatRows.rows[1].right, 0)
  assert.equal(flatRows.rows[1].bottom, 0)
  assert.equal(flatRows.rows[1].left, 0)
  for (const actions of flatRows.actions) {
    for (const label of [
      "Start",
      "Stop",
      "Restart",
      "View logs",
      "Environment Variables",
      "Edit",
      "Remove",
    ])
      assert.ok(
        actions.some((action) =>
          action.toLowerCase().startsWith(label.toLowerCase())
        ),
        label
      )
  }
  assert.ok(flatRows.detailsLinks.every((link) => link?.includes("/services/")))
  console.log(
    "Flat two-service listing bounds and actions:",
    JSON.stringify(flatRows)
  )
  assert.deepEqual(
    await evaluate(`[...document.querySelectorAll('[data-service-id] [aria-label^="Actions for "]')].map(group =>
      [...group.querySelectorAll('button,a')].map(el => [el.textContent.trim(), el.dataset.variant, el.dataset.size]))`),
    Array.from({ length: 2 }, () =>
      Array.from({ length: 8 }, () => ["", "ghost", "icon"])
    )
  )
  const serviceTitle = (await json(new URL("/api" + detailPath, app))).data.name
  const populatedBounds = []
  const overviewBounds = []
  await command("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "light" }],
  })
  for (const theme of ["Light", "Dark", "System"]) {
    await openMenu("Change theme")
    await chooseMenuItem(theme)
    for (const [width, height] of viewportMatrix) {
      await command("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      })
      for (const [path, selectorName] of [
        [projectPath, "[data-service-id]"],
        [detailPath, "[data-service-details]"],
      ]) {
        await navigate(path)
        await waitFor(
          () => evaluate(`!!document.querySelector(${literal(selectorName)})`),
          `${theme} ${path} content`
        )
        const bounds = await evaluate(`(() => {
          const main = document.querySelector('[data-app-scroll-container]')
          const content = main.firstElementChild
          const a = main.getBoundingClientRect(), b = content.getBoundingClientRect()
          return { documentWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth, mainLeft: a.left, mainWidth: a.width, contentLeft: b.left, contentWidth: b.width, paddingLeft: parseFloat(getComputedStyle(main).paddingLeft), paddingRight: parseFloat(getComputedStyle(main).paddingRight), scrollWidth: main.scrollWidth, clientWidth: main.clientWidth, sidebarWidth: document.querySelector('[data-inline-projects-sidebar]')?.getBoundingClientRect().width ?? 0 }
        })()`)
        assert.ok(
          bounds.documentWidth <= width,
          `${theme} ${path} document overflow at ${width}`
        )
        assert.ok(
          bounds.scrollWidth <= bounds.clientWidth,
          `${theme} ${path} main overflow at ${width}`
        )
        assert.ok(
          Math.abs(bounds.contentLeft - bounds.mainLeft - bounds.paddingLeft) <
            1,
          `${theme} ${path} left padding at ${width}`
        )
        assert.ok(
          Math.abs(
            bounds.contentWidth -
              (bounds.clientWidth - bounds.paddingLeft - bounds.paddingRight)
          ) < 1,
          `${theme} ${path} full width at ${width}`
        )
        assert.equal(bounds.sidebarWidth, width >= 1024 ? 256 : 0)
        await verifyBreadcrumb(
          path === projectPath
            ? ["Projects", name]
            : ["Projects", name, serviceTitle],
          path === detailPath ? projectPath : undefined
        )
        populatedBounds.push({
          theme,
          path: path === projectPath ? "project" : "service",
          width,
          ...bounds,
        })
        if (path === detailPath) {
          const expectedTheme = theme === "Dark" ? "dark" : "light"
          await waitFor(
            () =>
              evaluate(
                `localStorage.getItem('theme') === ${literal(theme.toLowerCase())} &&
              document.documentElement.classList.contains(${literal(expectedTheme)})`
              ),
            theme + " service overview theme"
          )
          await command("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: 0,
            y: 0,
          })
          const measured = await measureOverview()
          assert.equal(measured.workspace, width - 56 - bounds.sidebarWidth)
          assert.equal(measured.overview, bounds.contentWidth)
          if (width === 320) assert.ok(measured.rows > 1)
          if (width >= 1440) assert.equal(measured.rows, 1)
          overviewBounds.push({ theme, width, height, ...measured })
          if (
            (theme === "Light" && width === 1440) ||
            (theme === "Dark" && width === 320)
          ) {
            if (width === 320)
              await evaluate(
                `${selector(overview + " [role=group]")}.scrollIntoView({block:"end"})`
              )
            await capture(
              "service-overview-" + theme.toLowerCase() + "-" + width
            )
          }
        }
      }
    }
  }
  await command("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "dark" }],
  })
  await waitFor(
    () => evaluate("document.documentElement.classList.contains('dark')"),
    "System overview follows dark"
  )
  await measureOverview()
  console.log("Service Overview bounds:", JSON.stringify(overviewBounds))
  await setViewport(320, 500)
  await assertAvailability("Stopped", stoppedActions)
  await evaluate(control("Back to project services", "main") + ".focus()")
  for (const label of stoppedActions) {
    await key("Tab", 9)
    assert.ok(
      await evaluate(`(() => {
        const button = ${control(label, overview)}
        return document.activeElement === button && button.matches(':focus-visible') &&
          getComputedStyle(button).boxShadow !== 'none'
      })()`),
      "Overview keyboard focus for " + label
    )
  }
  const logsHover = control("View logs", overview)
  const hoverPoint = await evaluate(`(() => {
    document.activeElement.blur()
    const button = ${logsHover}
    button.scrollIntoView({block: 'center'})
    const rect = button.getBoundingClientRect()
    return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2}
  })()`)
  await command("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    ...hoverPoint,
  })
  await waitFor(
    () =>
      evaluate(
        `getComputedStyle(${logsHover}).backgroundColor !== 'rgba(0, 0, 0, 0)'`
      ),
    "overview ghost hover background"
  )
  await delay(550)
  assert.equal(
    await evaluate("document.querySelector('[role=tooltip]') === null"),
    true
  )
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 })
  await waitFor(
    () =>
      evaluate(
        `getComputedStyle(${logsHover}).backgroundColor === 'rgba(0, 0, 0, 0)'`
      ),
    "overview ghost hover clears"
  )
  await navigate(`/projects/${id}/services/${secondServiceId}`)
  await verifyBreadcrumb(["Projects", name, longServiceName], projectPath, true)
  await capture("home-navigation-breadcrumb-320")
  const parentCrumb = "[data-slot=breadcrumb-link]"
  await evaluate(selector(parentCrumb) + ".focus()")
  await key("Enter", 13)
  await waitFor(
    () => evaluate(`location.pathname === ${literal(projectPath)}`),
    "breadcrumb linked project"
  )
  await setViewport(1440, 900)
  await verifySidebar("desktop")
  await verifyRegistrationAction(
    "Create Project",
    "[data-sidebar-mode=desktop]",
    '[aria-label="Close create project dialog"]',
    control("Create Project", "[data-sidebar-mode=desktop]")
  )
  await verifyRegistrationAction(
    "Add Project",
    "[data-sidebar-mode=desktop]",
    "#project-path",
    control("Add Project", "[data-sidebar-mode=desktop]")
  )
  const rootSelector = "[aria-labelledby=project-root-directory]"
  const measureRoot = () =>
    evaluate(`(() => {
    const root = document.querySelector('${rootSelector}')
    const visible = label => [...document.querySelectorAll('main button')].filter(
      button => button.getAttribute('aria-label') === label && button.getClientRects().length && button.tabIndex >= 0
    )
    const metadata = [...root.querySelectorAll('span')].find(el => el.textContent === 'Modified')
    const terminal = [...root.querySelectorAll('button')].find(el => el.textContent === 'Open Terminal')
    const copy = [...root.querySelectorAll('button')].find(el => el.textContent === 'Copy Path')
    return {
      root: root.clientWidth + 2,
      content: root.clientWidth - 40,
      edit: visible('Edit Project').length,
      remove: visible('Remove Project').length,
      menu: visible('Project actions').length,
      inside: [...visible('Edit Project'), ...visible('Remove Project'), ...visible('Project actions')].every(el => root.contains(el)),
      utilityOrder: metadata.getBoundingClientRect().bottom < terminal.getBoundingClientRect().top && !!(terminal.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING),
      utilitiesAreGhost: terminal.dataset.variant === 'ghost' && copy.dataset.variant === 'ghost',
    }
  })()`)
  const layout = []
  await command("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "light" }],
  })
  await setViewport(1440, 900)
  await navigate(projectPath)
  await see("2 configured")
  for (const theme of ["Light", "Dark", "System"]) {
    await openMenu("Change theme")
    await chooseMenuItem(theme)
    await waitFor(
      () =>
        evaluate(
          `localStorage.getItem('theme') === ${literal(theme.toLowerCase())} && document.documentElement.classList.contains(${literal(theme === "Dark" ? "dark" : "light")})`
        ),
      theme + " applied"
    )
    for (const [width, height] of [
      [320, 500],
      [375, 667],
      [768, 600],
      [1023, 768],
      [1024, 768],
      [1440, 900],
      [1920, 1080],
    ]) {
      await setViewport(width, height)
      const root = await measureRoot()
      assert.equal(root.edit, root.content >= 360 ? 1 : 0)
      assert.equal(root.remove, root.edit)
      assert.equal(root.menu, 1 - root.edit)
      assert.ok(root.inside && root.utilityOrder && root.utilitiesAreGhost)
      if (
        (theme === "Light" && width === 1440) ||
        (theme === "Dark" && width === 320)
      )
        await capture("project-" + theme.toLowerCase() + "-" + width)
      await press(compactEnvironmentLabel, "main")
      await waitForValue(1, "")
      assert.equal(await valueOf(variableKey(1)), "BROWSER_MARKER")
      const table = await evaluate(`(() => {
        const table = document.querySelector('[role=dialog] table')
        const dialog = table.closest('[role=dialog]')
        const bounds = dialog.getBoundingClientRect()
        const frame = table.parentElement
        const button = table.tFoot.querySelector('button').getBoundingClientRect()
        const tableBounds = table.getBoundingClientRect()
        const body = dialog.querySelector('[role=tabpanel]')
        const footer = dialog.querySelector('[data-slot=dialog-footer]')
        const style = el => getComputedStyle(el)
        return {
          dialogWidth: dialog.offsetWidth, contained: bounds.left >= -1 && bounds.right <= innerWidth+1 && bounds.top >= -1 && bounds.bottom <= innerHeight+1,
          tableWidth: table.clientWidth, frameWidth: frame.clientWidth, tableOverflow: frame.scrollWidth - frame.clientWidth,
          documentWidth: document.documentElement.scrollWidth, workspace: document.querySelector('[data-main-workspace]').clientWidth,
          sidebar: document.querySelector('[data-inline-projects-sidebar]')?.clientWidth ?? 0,
          addCentered: Math.abs((button.left + button.right) - (tableBounds.left + tableBounds.right)) < 2,
          rowDivider: style(table.tBodies[0].rows[0]).borderBottomWidth,
          columnDivider: style(table.tBodies[0].rows[0].cells[0]).borderRightWidth,
          bodyScroll: style(body).overflowY === 'auto',
          footerContained: footer.getBoundingClientRect().bottom <= bounds.bottom + 1,
        }
      })()`)
      assert.ok(
        table.contained &&
          table.bodyScroll &&
          table.footerContained &&
          table.addCentered
      )
      assert.ok(table.documentWidth <= width)
      assert.ok(table.dialogWidth <= 820)
      assert.equal(table.rowDivider, "1px")
      assert.equal(table.columnDivider, "1px")
      layout.push({
        theme,
        width,
        height,
        document: table.documentWidth,
        workspace: table.workspace,
        sidebar: table.sidebar,
        root: root.root,
        actions: root.menu ? "menu" : "icons",
        dialog: table.dialogWidth,
        table: table.tableWidth,
        tableOverflow: table.tableOverflow,
      })
      if (
        (theme === "Dark" && width === 1440) ||
        (theme === "Light" && width === 320)
      )
        await capture("environment-" + theme.toLowerCase() + "-" + width)
      await closeEnvironment()
    }
  }
  console.log("Workspace refinement bounds:", JSON.stringify(layout))

  await setViewport(320, 500)
  await press(compactEnvironmentLabel, "main")
  await waitForValue(1, "")
  await press("Add variable", dialog)
  const longKey = "LONG_" + "K".repeat(115)
  const longValue = "Unicode-値-".repeat(70)
  await fill(variableKey(3), longKey)
  await fill(variableValue(3), longValue)
  assert.equal(await valueOf(variableKey(3)), longKey)
  await waitForValue(3, longValue)
  for (let index = 0; index < 9; index++) await press("Add variable", dialog)
  assert.equal(
    await evaluate(
      "(() => { const panel = document.querySelector('[role=tabpanel]'); return panel.scrollHeight > panel.clientHeight && panel.scrollTop > 0 })()"
    ),
    true
  )
  await setViewport(280, 500)
  const overflow = await evaluate(`(() => {
    const frame = document.querySelector('[role=dialog] table').parentElement
    return { table: frame.scrollWidth - frame.clientWidth, document: document.documentElement.scrollWidth - innerWidth }
  })()`)
  assert.ok(overflow.table > 0 && overflow.document === 0)
  console.log("Environment table overflow at 280:", JSON.stringify(overflow))
  discardEnvironment = true
  await closeEnvironment()
  discardEnvironment = false

  await setViewport(1024, 768)
  await press("Collapse projects sidebar")
  await waitFor(
    () => evaluate("!document.querySelector('[data-inline-projects-sidebar]')"),
    "sidebar collapse"
  )
  const collapsed = await measureRoot()
  assert.equal(collapsed.edit, 1)
  console.log("Collapsed sidebar at 1024:", JSON.stringify(collapsed))
  await press("Open projects navigation")
  await waitFor(
    () =>
      evaluate("!!document.querySelector('[data-inline-projects-sidebar]')"),
    "sidebar expansion"
  )

  await setViewport(375, 667)
  const narrowRoot = await measureRoot()
  const threshold = 375 + 360 - narrowRoot.content
  await setViewport(threshold - 1, 667)
  assert.equal((await measureRoot()).menu, 1)
  await setViewport(threshold, 667)
  assert.equal((await measureRoot()).edit, 1)
  console.log("Root directory action transition at viewport width:", threshold)
  await setViewport(375, 667)
  await openMenu("Project actions")
  const entries = await evaluate(
    "[...document.querySelectorAll('[role=menu]>[role=menuitem], [role=menu]>[role=separator]')].map(el=>[el.getAttribute('role'),el.textContent.trim(),el.dataset.variant])"
  )
  assert.deepEqual(entries, [
    ["menuitem", "Edit Project", "default"],
    ["separator", "", null],
    ["menuitem", "Remove Project", "destructive"],
  ])
  await key("Escape", 27)
  const menuFocused =
    "document.activeElement.getAttribute('aria-label') === 'Project actions'"
  await waitFor(() => evaluate(menuFocused), "menu trigger focus after Escape")
  await openMenu("Project actions")
  await capture("project-actions-375")
  await setViewport(768, 600)
  await waitFor(
    () =>
      evaluate(
        "!document.querySelector('[role=menu]') && document.activeElement.getAttribute('aria-label') === 'Edit Project'"
      ),
    "resize closes the narrow menu and focuses the visible action"
  )
  await setViewport(375, 667)
  await openMenu("Project actions")
  await chooseMenuItem("Edit Project")
  await see("Save changes", dialog)
  assert.equal(await valueOf("#project-name"), name)
  await press("Cancel", dialog)
  await waitFor(() => evaluate(menuFocused), "menu trigger focus after editing")
  await openMenu("Project actions")
  await chooseMenuItem("Remove Project")
  await see("Remove " + name + "?", '[role="alertdialog"]')
  await press("Cancel", '[role="alertdialog"]')
  await waitFor(
    () => evaluate(menuFocused),
    "menu trigger focus after removal cancellation"
  )

  await setViewport(1440, 900)
  const editControl = control("Edit Project", "main")
  const editPoint = await evaluate(`(() => {
    const element = ${editControl}
    element.scrollIntoView({ block: "nearest" })
    const rect = element.getBoundingClientRect()
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
  })()`)
  await command("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    ...editPoint,
  })
  await see("Edit Project", '[data-slot="tooltip-content"]')
  await command("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 })
  await waitFor(
    () => evaluate("!document.querySelector('[data-slot=tooltip-content]')"),
    "pointer tooltip exit"
  )
  await key("Tab", 9)
  await evaluate(editControl + ".focus()")
  await see("Edit Project", '[data-slot="tooltip-content"]')
  await key("Enter", 13)
  await see("Save changes", dialog)
  await waitFor(
    () =>
      evaluate(
        "document.querySelector('[role=dialog]')?.contains(document.activeElement)"
      ),
    "edit dialog autofocus"
  )
  await waitFor(
    () => evaluate("!document.querySelector('[data-slot=tooltip-content]')"),
    "activation dismisses tooltips"
  )
  await key("Escape", 27)
  try {
    await waitFor(
      () => evaluate("document.activeElement === " + editControl),
      "desktop edit focus restored"
    )
  } catch (error) {
    console.error(
      "Desktop edit focus:",
      await evaluate(
        "({ dialogs: document.querySelectorAll('[role=dialog],[role=alertdialog]').length, active: document.activeElement?.getAttribute('aria-label'), tag: document.activeElement?.tagName })"
      )
    )
    throw error
  }
  await waitFor(
    () => evaluate("!document.querySelector('[data-slot=tooltip-content]')"),
    "tooltip exit"
  )
  await delay(600)
  assert.equal(
    await evaluate("!!document.querySelector('[data-slot=tooltip-content]')"),
    false
  )

  console.log(
    "Populated project and service responsive bounds:",
    JSON.stringify(
      populatedBounds.filter(
        (item) => item.width === 320 || item.width === 1920
      )
    )
  )
  await navigate(`/projects/${id}/services/${randomUUID()}`)
  await see("Service unavailable", "main")
  await navigate(`/projects/${id}/services/${secondServiceId}`)
  await see(longServiceName, "main")
  await assertAvailability("Stopped", stoppedActions)
  await press("Start", overview)
  await see("The configured executable could not be found.", overview)
  await assertAvailability("Stopped", stoppedActions)
  await press("Remove service", overview)
  await see(longServiceName, '[role="alertdialog"]')
  await press("Cancel", '[role="alertdialog"]')
  await waitFor(
    () =>
      evaluate(
        `document.activeElement === (${control("Remove service", overview)})`
      ),
    "overview removal focus restoration"
  )
  await press("Remove service", overview)
  await see("does not delete source files", '[role="alertdialog"]')
  await press("Remove service", '[role="alertdialog"]')
  await waitFor(
    () => evaluate(`location.pathname === ${literal(projectPath)}`),
    "service removal returns to project"
  )
  await navigate(projectPath)
  await see("1 configured")
  await press("Remove Browser UI service", "main")
  await see("does not delete source files", '[role="alertdialog"]')
  await press("Remove service", '[role="alertdialog"]')
  await see("No services configured")
  assert.equal(
    await readFile(join(first, "fixture.txt"), "utf8"),
    "keep this file"
  )
  await command("Page.reload", { ignoreCache: true })
  await see("Persisted browser description")
  await command("Browser.grantPermissions", {
    origin: app.origin,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  })
  originalClipboard = await evaluate("navigator.clipboard.readText()")
  await press("Copy Path")
  await waitFor(
    () =>
      evaluate(
        "navigator.clipboard.readText().then(v=>v===" + literal(first) + ")"
      ),
    "detail copy"
  )

  await navigate("/projects/new")
  await fill("#project-name", "Duplicate")
  await fill("#project-path", first)
  await press("Create Project", management)
  await see("That directory is already registered.", "[role=alert]")
  assert.equal(await valueOf("#project-name"), "Duplicate")
  await fill("#project-name", "Second browser project")
  await fill("#project-path", second)
  await press("Create Project", management)
  await see("Second browser project", "body")
  await waitFor(
    () =>
      evaluate(
        "/^\\/projects\\/[^/]+$/.test(location.pathname) && location.pathname !== '/projects/new'"
      ),
    "second registration redirect"
  )
  const secondPath = await evaluate("location.pathname")
  await waitForRecentVisit(secondPath)
  await click(
    selector("[data-primary-navigation-rail] a[aria-label='Home']"),
    "Home navigation"
  )
  await waitFor(
    () =>
      evaluate(
        "document.querySelectorAll('[aria-labelledby=home-recent-heading] a').length === 2"
      ),
    "two recently opened projects"
  )
  assert.deepEqual(
    await evaluate(
      "[...document.querySelectorAll('[aria-labelledby=home-recent-heading] a')].map(a=>a.getAttribute('href'))"
    ),
    [secondPath, projectPath]
  )
  await measureHome("two recent projects")
  await press("Search projects", "[data-sidebar-mode=desktop]")
  await fill('[aria-label="Search registered projects"]', name)
  const filteredLink =
    "[data-project-navigation-item] a[href=" + literal(projectPath) + "]"
  await evaluate(selector(filteredLink) + ".focus()")
  await key("Enter", 13)
  await waitFor(
    () => evaluate("location.pathname===" + literal(projectPath)),
    "sidebar search keyboard navigation"
  )
  await waitForRecentVisit(projectPath)
  await click(
    selector("[data-primary-navigation-rail] a[aria-label='Home']"),
    "Home navigation"
  )
  await waitFor(
    () =>
      evaluate(
        "document.querySelectorAll('[aria-labelledby=home-recent-heading] a').length === 2"
      ),
    "recent reorder"
  )
  assert.deepEqual(
    await evaluate(
      "[...document.querySelectorAll('[aria-labelledby=home-recent-heading] a')].map(a=>a.getAttribute('href'))"
    ),
    [projectPath, secondPath]
  )
  await command("Page.reload", { ignoreCache: true })
  await waitFor(
    () =>
      evaluate(
        "document.querySelectorAll('[aria-labelledby=home-recent-heading] a').length === 2"
      ),
    "persisted recent projects"
  )
  await see(name)
  await inspectLayout("Home workspace")
  await press("Search projects", "[data-projects-contextual-sidebar]")
  await fill('input[placeholder="Search projects"]', "no matching fixture")
  await see(
    "No projects match this search.",
    "[data-projects-contextual-sidebar]"
  )
  for (const label of ["Create Project", "Add Project"])
    assert.ok(
      await evaluate(
        control(label, "[data-sidebar-mode=desktop]") +
          ".getClientRects().length"
      )
    )
  await fill(
    'input[placeholder="Search projects"]',
    "Persisted browser description"
  )
  assert.equal(
    await evaluate(
      "document.querySelectorAll('[data-projects-contextual-sidebar] a[href^=\"/projects/\"]').length"
    ),
    1
  )
  await openMenu("Actions for " + name)
  await chooseMenuItem("Open Project")
  await waitFor(
    () => evaluate("location.pathname===" + literal(projectPath)),
    "View project context action"
  )
  await press("Clear project search", "[data-projects-contextual-sidebar]")
  await see("Persisted browser description")
  await press("Edit Project")
  await see("Save changes", dialog)
  assert.equal(await valueOf("#project-name"), name)
  assert.equal(
    await valueOf("#project-description"),
    "Persisted browser description"
  )
  assert.equal(await valueOf("#project-path"), first)
  await fill("#project-name", name + " edited")
  await fill("#project-description", "Edited description")
  await fill("#project-path", second)
  await press("Save changes", dialog)
  await see("That directory is already registered.", "[role=alert]")
  assert.equal(await valueOf("#project-path"), second)
  assert.equal((await json(new URL("/api" + projectPath, app))).data.name, name)
  await fill("#project-path", moved)
  await press("Save changes", dialog)
  await see("Edited description")
  await waitFor(
    () => evaluate("!document.querySelector('[role=dialog]')"),
    "saved edit dismissal"
  )
  await see(moved)
  await press("Copy Path", "main")
  await waitFor(
    () =>
      evaluate(
        "navigator.clipboard.readText().then(v=>v===" + literal(moved) + ")"
      ),
    "full long path copied"
  )
  await click(
    selector("[data-primary-navigation-rail] a[aria-label='Home']"),
    "Home navigation"
  )
  await see(name + " edited", "[aria-labelledby=home-recent-heading]")
  await see(moved, "[aria-labelledby=home-recent-heading]")
  await click(
    selector(
      `[aria-labelledby=home-recent-heading] a[href=${literal(projectPath)}]`
    ),
    "renamed recent project"
  )
  await waitFor(
    () => evaluate("location.pathname===" + literal(projectPath)),
    "recent project navigation"
  )
  await inspectLayout("long-path project details")
  await rename(moved, moved + "-missing")
  await command("Page.reload", { ignoreCache: true })
  await see("Directory missing")

  database.prepare(
    'INSERT INTO "Service" ("id","projectId","name","category","workingDirectory","executable","updatedAt") VALUES (?,?,?,?,?,?,CURRENT_TIMESTAMP)'
  ).run(...[randomUUID(), id, "Browser fixture service", "CUSTOM", fixture, "unused"])
  await command("Page.reload", { ignoreCache: true })
  await see("1 configured ·")
  await press("Edit Project")
  await fill("#project-path", first)
  await press("Save changes", dialog)
  await see("Remove configured services", "[role=alert]")
  await press("Cancel", dialog)
  await see("Discard unsaved changes?", '[role="alertdialog"]')
  await press("Discard changes", '[role="alertdialog"]')
  await press("Remove Project")
  await see("does not delete its source files", '[role="alertdialog"]')
  await press("Remove registration", '[role="alertdialog"]')
  await see("Remove configured services", "[role=alert]")
  await press("Cancel", '[role="alertdialog"]')
  database.prepare(
    'DELETE FROM "Service" WHERE "projectId"=? AND "name"=?'
  ).run(...[id, "Browser fixture service"])
  await press("Remove Project")
  await press("Cancel", '[role="alertdialog"]')
  assert.equal((await json(new URL("/api" + projectPath, app))).data.id, id)
  await press("Remove Project")
  await press("Remove registration", '[role="alertdialog"]')
  await waitFor(
    () => evaluate("location.pathname==='/projects'"),
    "removal redirect"
  )
  await see("Second browser project")
  assert.equal(await evaluate(hasText(name)), false)
  assert.equal(
    await readFile(join(first, "fixture.txt"), "utf8"),
    "keep this file"
  )
  await navigate(projectPath)
  await see("Project not found")

  await navigate("/projects")
  await see("Second browser project")
  await openMenu("Actions for Second browser project")
  await chooseMenuItem("Edit Project")
  await see("Save changes", dialog)
  await press("Cancel", dialog)
  await navigate("/projects")
  await see("Second browser project")
  await openMenu("Actions for Second browser project")
  await chooseMenuItem("Remove Project")
  await see("Remove Second browser project?", '[role="alertdialog"]')
  await press("Remove registration", '[role="alertdialog"]')
  await see("No recently opened projects")
  assert.equal(
    (await json(new URL("/api" + secondPath, app))).error.code,
    "PROJECT_NOT_FOUND"
  )
  console.log(
    "Rendered Home, registration, sidebar keyboard navigation, editing, and removal passed"
  )

  for (const [label, expected] of [
    ["Light", "light"],
    ["Dark", "dark"],
    ["System", "light"],
  ]) {
    await command("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: "light" }],
    })
    await openMenu("Change theme")
    await press(label, '[role="menu"]')
    await waitFor(
      () =>
        evaluate(
          "localStorage.getItem('theme')===" +
            literal(label.toLowerCase()) +
            " && document.documentElement.classList.contains(" +
            literal(expected) +
            ")"
        ),
      label + " theme"
    )
    await navigate("/projects/new")
    await waitFor(
      () => evaluate("!!document.querySelector('#project-name')"),
      "legacy route create dialog in " + label
    )
    assert.ok(
      (await contrast("#project-name", "body")) >= 4.5,
      label + " input text contrast"
    )
    await press("Browse")
    await see("Select project folder", pickerDialog)
    assert.ok(
      (await contrast(
        pickerDialog + " [data-slot=dialog-description]",
        pickerDialog
      )) >= 4.5,
      label + " dialog description contrast"
    )
    await press("Cancel", pickerDialog)
    await waitFor(
      () => evaluate("!document.querySelector(" + literal(pickerDialog) + ")"),
      "theme dialog closes"
    )
    await press("Cancel", dialog)
    await waitFor(
      () =>
        evaluate(
          "location.pathname === '/projects' && !document.querySelector('[role=dialog]')"
        ),
      "legacy route closes before changing theme"
    )
  }
  await command("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "dark" }],
  })
  await waitFor(
    () => evaluate("document.documentElement.classList.contains('dark')"),
    "System follows dark preference"
  )
  await navigate("/projects")
  await see("No recently opened projects")
  await stop(daemon)
  await command("Page.reload", { ignoreCache: true })
  await see("Recent projects are temporarily unavailable")
  await measureHome("daemon unavailable")
  assert.equal(await evaluate(hasText("No recently opened projects")), false)
  await see("Daemon disconnected", "footer")
  daemon = startDaemon()
  await waitFor(
    async () => (await status())?.data?.state === "connected",
    "daemon recovery"
  )
  await press("Retry", "[data-projects-contextual-sidebar]")
  await see("No recently opened projects")
  await measureHome("daemon recovery")

  const layoutProjects = []
  const longProjectSuffix = "x".repeat(108)
  for (let index = 0; index < 6; index++) {
    const rootPath = join(fixture, `Layout ${index} ` + "x".repeat(100))
    await mkdir(rootPath)
    const response = await fetch(new URL("/api/projects", app), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-DevStation-CSRF": "1" },
      body: JSON.stringify({
        name: `Layout ${index} ` + longProjectSuffix,
        rootPath,
      }),
    })
    assert.equal(response.status, 201)
    layoutProjects.push((await response.json()).data.id)
  }
  await navigate("/projects")
  await see("No recently opened projects")
  await verifySidebar("desktop")
  await measureHome("registered without history")
  await navigate("/projects/" + layoutProjects[0])
  await waitForRecentVisit("/projects/" + layoutProjects[0])
  await navigate("/projects")
  await waitFor(
    () => evaluate(`document.querySelectorAll('${recentLinks}').length === 1`),
    "one recent project"
  )
  await measureHome("one recent project")
  await evaluate(`(() => {
    const storageKey = 'devstation.preferences.v1'
    const prefs = JSON.parse(localStorage.getItem(storageKey))
    prefs.recentProjects = ${literal(layoutProjects)}.map((id, index) => ({ id, openedAt: index }))
    localStorage.setItem(storageKey, JSON.stringify(prefs))
  })()`)
  await navigate("/projects")
  await waitFor(
    () => evaluate(`document.querySelectorAll('${recentLinks}').length === 5`),
    "five of six recent projects"
  )

  const navigationControl = 'button[aria-label="Open projects navigation"]'
  const drawerScope = "[data-sidebar-mode=drawer]"
  for (const theme of ["Light", "Dark", "System"]) {
    await openMenu("Change theme")
    await chooseMenuItem(theme)
    await waitFor(
      () =>
        evaluate(
          `localStorage.getItem('theme') === ${literal(theme.toLowerCase())} && document.documentElement.classList.contains(${literal(theme === "Light" ? "light" : "dark")})`
        ),
      theme + " Home theme applied"
    )
    for (const [width, height] of viewportMatrix) {
      await setViewport(width, height)
      await measureHome(`${theme} ${width}x${height} five recent`)
      await verifyBreadcrumb(["Home"])
      if (width < 1024) {
        await press("Open projects navigation")
        await verifySidebar("drawer")
        assert.equal(
          await evaluate(
            `[...document.querySelectorAll('[data-projects-contextual-sidebar] button')].filter(el => el.textContent.trim() === 'Create Project' && el.getClientRects().length).length`
          ),
          1
        )
        if (theme === "Dark" && width === 375) {
          await verifyLongProjectAction(
            "drawer",
            "Layout 0 " + longProjectSuffix
          )
          await capture("home-navigation-drawer-dark-375")
          await verifyRegistrationAction(
            "Create Project",
            drawerScope,
            '[aria-label="Close create project dialog"]',
            selector(navigationControl)
          )
          await press("Open projects navigation")
          await verifyRegistrationAction(
            "Add Project",
            drawerScope,
            "#project-path",
            selector(navigationControl)
          )
        } else {
          await press("Close projects navigation", drawerScope)
        }
      } else {
        await verifySidebar("desktop")
        if (theme === "Light" && width === 1440)
          await verifyLongProjectAction(
            "desktop",
            "Layout 0 " + longProjectSuffix
          )
      }
      if (
        (theme === "Light" && width === 1440) ||
        (theme === "Dark" && width === 320)
      )
        await capture("home-navigation-" + theme.toLowerCase() + "-" + width)
    }
  }
  await setViewport(320, 500)
  assert.ok(
    await evaluate(
      `[...document.querySelectorAll('${recentLinks} span.truncate')].every(el => el.scrollWidth > el.clientWidth)`
    )
  )
  await setViewport(1440, 900)
  const closed = await measureHome("terminal closed")
  await press("Open terminal workspace")
  const opened = await measureHome("terminal opened")
  assert.ok(opened.workspace < closed.workspace)
  const resizer = '[aria-label="Resize bottom workspace"]'
  await evaluate(selector(resizer) + ".focus()")
  await key("ArrowUp", 38)
  const resized = await measureHome("terminal resized")
  assert.ok(resized.workspace < opened.workspace)
  await press("Maximize workspace")
  assert.equal(
    await evaluate(
      "document.querySelector('main').getBoundingClientRect().height"
    ),
    0
  )
  await press("Restore workspace")
  assert.equal(
    (await measureHome("terminal restored")).workspace,
    resized.workspace
  )
  await press("Collapse panel")
  assert.equal(
    (await measureHome("terminal closed again")).workspace,
    closed.workspace
  )
  for (const label of ["Ports", "Settings"]) {
    await navigate("/" + label.toLowerCase())
    await verifyBreadcrumb([label])
  }
  await verifyBrowserTraffic()
  console.log(
    "Rendered registration, sidebar search, keyboard, Home, CRUD, service safeguards, themes, responsive widths, recovery, and runtime checks passed"
  )
}

async function verifyBrowserTraffic() {
  for (const [status, path, requestId] of responses) {
    if (path.startsWith("/api/")) {
      const response = await command("Network.getResponseBody", {
        requestId,
      }).catch(() => undefined)
      if (response?.body.includes(token)) tokenSeen = true
    }
    assert.ok(
      status < 400 ||
        ([403, 404, 409, 503].includes(status) && path.startsWith("/api/")),
      "Unexpected HTTP response " + status + " " + path
    )
  }
  assert.equal(tokenSeen, false, "Daemon credential reached the browser")
  assert.deepEqual(failures, [])
  assert.deepEqual(errors, [])
}

try {
  await verifyBrowser()
} finally {
  if (socket?.readyState === WebSocket.OPEN) {
    if (originalClipboard !== undefined) {
      try {
        await evaluate(
          `navigator.clipboard.writeText(${literal(originalClipboard)})`
        )
      } catch {
        console.error("The browser could not restore the original clipboard.")
        process.exitCode = 1
      }
    }
    await command("Browser.close").catch(() => {})
    socket.close()
  }
  try {
    await Promise.all([...children].map(stop))
  } finally {
    try {
      database.close()
    } finally {
      await rm(fixture, {
        recursive: true,
        force: true,
        maxRetries: 15,
        retryDelay: 200,
      })
      if (
        isolatedNextDir &&
        /^\.next\/verification-\d{1,5}$/.test(isolatedNextDir)
      ) {
        const buildPath = resolve(process.cwd(), isolatedNextDir)
        if (!buildPath.startsWith(resolve(process.cwd(), ".next") + sep))
          throw new Error("Verification build path escaped the workspace.")
        await rm(buildPath, {
          recursive: true,
          force: true,
          maxRetries: 15,
          retryDelay: 200,
        })
      }
    }
  }
}
