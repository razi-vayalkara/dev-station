import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

const app = new URL(
  process.env.DEVSTATION_VERIFY_URL ?? "http://127.0.0.1:3000"
)
const browserPath =
  process.env.DEVSTATION_BROWSER ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
const profile = await mkdtemp(join(tmpdir(), "devstation-shell-edge-"))

async function waitFor(check, label, timeout = 15_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await check()) return
    await delay(50)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const browser = spawn(
  browserPath,
  [
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-background-networking",
    "--headless=new",
    ...(process.env.DEVSTATION_BROWSER_NO_SANDBOX === "1"
      ? ["--no-sandbox"]
      : []),
    "about:blank",
  ],
  { windowsHide: true, stdio: "ignore" }
)
browser.on("exit", (code, signal) => {
  if (process.env.DEVSTATION_VERIFY_DEBUG)
    console.error("Edge exited", code, signal)
})

let socket
let sequence = 0
const pending = new Map()

function command(method, params = {}) {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`DevTools command timed out: ${method}`))
    }, 30_000)
    pending.set(id, (message) => {
      clearTimeout(timer)
      if (message.error) reject(new Error(`DevTools command failed: ${method}`))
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

async function navigate(path) {
  await command("Page.navigate", { url: new URL(path, app).href })
  await waitFor(
    () =>
      evaluate(
        `location.pathname === ${JSON.stringify(path)} && !!document.querySelector('[data-app-scroll-container]')`
      ).catch(() => false),
    path
  )
}

async function activateButton(label) {
  const expression = `(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.getClientRects().length && (item.textContent.trim() === ${JSON.stringify(label)} || item.getAttribute('aria-label') === ${JSON.stringify(label)}))
    if (!button || button.disabled) return
    button.scrollIntoView({ block: 'nearest' })
    const rect = button.getBoundingClientRect()
    const x = rect.x + rect.width / 2
    const y = rect.y + rect.height / 2
    if (!button.contains(document.elementFromPoint(x, y))) return
    return { x, y }
  })()`
  let point
  let previous
  await waitFor(async () => {
    point = await evaluate(expression)
    const stable =
      point &&
      previous &&
      Math.abs(point.x - previous.x) < 0.5 &&
      Math.abs(point.y - previous.y) < 0.5
    previous = point
    return stable
  }, `${label} button`)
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

async function fillInput(selector, value) {
  await waitFor(
    () =>
      evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`),
    `${selector} input`
  )
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`)
  await command("Input.insertText", { text: value })
}

async function closeOverlay() {
  for (const type of ["keyDown", "keyUp"]) {
    await command("Input.dispatchKeyEvent", {
      type,
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    })
  }
  await waitFor(
    () => evaluate("!document.querySelector('[role=dialog],[role=menu]')"),
    "overlay closure"
  )
}

async function verifyOverlay(label, role) {
  await waitFor(
    () =>
      evaluate(`!!document.querySelector('[role=${JSON.stringify(role)}]')`),
    `${label} overlay`
  )
  const result = await evaluate(`(() => {
    const overlay = document.querySelector('[role=${JSON.stringify(role)}]')
    const rect = overlay.getBoundingClientRect()
    return {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      documentX: scrollX,
      documentY: scrollY,
    }
  })()`)
  assert.ok(
    result.left >= -1 && result.right <= result.viewportWidth + 1,
    `${label} exceeded viewport width`
  )
  assert.ok(
    result.top >= -1 && result.bottom <= result.viewportHeight + 1,
    `${label} exceeded viewport height`
  )
  assert.equal(result.documentX, 0, `${label} moved document horizontally`)
  assert.equal(result.documentY, 0, `${label} moved document vertically`)
  await closeOverlay()
  return result
}

const routes = [
  "/projects",
  "/projects/new",
  "/projects/layout-verification",
  "/terminal",
  "/ports",
  "/settings",
]
const viewports = [
  [320, 500],
  [375, 667],
  [768, 600],
  [1023, 768],
  [1024, 768],
  [1440, 900],
  [1920, 1080],
]
const measurements = []
const overlays = []

try {
  let target
  await waitFor(async () => {
    try {
      const activePort = await readFile(
        join(profile, "DevToolsActivePort"),
        "utf8"
      )
      const debugPort = activePort.split(/\r?\n/)[0]
      const targets = await fetch(
        `http://127.0.0.1:${debugPort}/json/list`
      ).then((response) => response.json())
      target = targets.find((item) => item.type === "page")
      return !!target
    } catch {
      return false
    }
  }, "Edge DevTools target")
  if (process.env.DEVSTATION_VERIFY_DEBUG)
    console.error("DevTools target", target.id, target.url)

  socket = new WebSocket(target.webSocketDebuggerUrl)
  await waitFor(
    () => socket.readyState === WebSocket.OPEN,
    "DevTools connection"
  )
  socket.onmessage = ({ data }) => {
    if (process.env.DEVSTATION_VERIFY_DEBUG)
      console.error("DevTools message", typeof data, String(data).slice(0, 120))
    const message = JSON.parse(data)
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message)
      pending.delete(message.id)
    }
  }
  socket.onerror = (event) =>
    console.error("DevTools socket error", event.message ?? "unknown error")
  socket.onclose = (event) => {
    if (process.env.DEVSTATION_VERIFY_DEBUG)
      console.error("DevTools socket closed", event.code, event.reason)
  }
  await command("Runtime.enable")
  await command("Page.enable")

  assert.equal((await fetch(new URL("/terminal", app))).status, 404)

  for (const [width, height] of viewports) {
    await command("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    })
    for (const route of routes) {
      await navigate(route)
      const before = await evaluate(`(() => {
        const main = document.querySelector('[data-app-scroll-container]')
        const header = document.querySelector('header')
        const footer = document.querySelector('footer')
        const box = (element) => { const rect = element.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom } }
        const horizontal = (element) => { const rect = element.getBoundingClientRect(); return { left: rect.left, right: rect.right, width: rect.width } }
        return {
          documentX: scrollX,
          documentY: scrollY,
          documentHeight: document.documentElement.scrollHeight,
          documentWidth: document.documentElement.scrollWidth,
          viewportHeight: innerHeight,
          viewportWidth: innerWidth,
          mainClientHeight: main.clientHeight,
          mainClientWidth: main.clientWidth,
          mainScrollHeight: main.scrollHeight,
          mainScrollWidth: main.scrollWidth,
          mainScrollTop: main.scrollTop,
          header: box(header),
          main: box(main),
          mainHorizontal: horizontal(main),
          content: horizontal(main.firstElementChild),
          mainPaddingLeft: parseFloat(getComputedStyle(main).paddingLeft),
          mainPaddingRight: parseFloat(getComputedStyle(main).paddingRight),
          footer: box(footer),
        }
      })()`)
      assert.equal(
        before.documentX,
        0,
        `${route} document x scroll at ${width}x${height}`
      )
      assert.equal(
        before.documentY,
        0,
        `${route} document y scroll at ${width}x${height}`
      )
      assert.equal(
        before.documentWidth,
        before.viewportWidth,
        `${route} document width at ${width}x${height}`
      )
      assert.equal(
        before.documentHeight,
        before.viewportHeight,
        `${route} document height at ${width}x${height}`
      )
      assert.ok(
        before.mainScrollWidth <= before.mainClientWidth,
        `${route} clipped horizontal content at ${width}x${height}`
      )
      if (
        ["/projects/layout-verification", "/ports", "/settings"].includes(route)
      ) {
        assert.ok(
          Math.abs(
            before.content.left -
              before.mainHorizontal.left -
              before.mainPaddingLeft
          ) < 1,
          `${route} content left at ${width}x${height}`
        )
        assert.ok(
          Math.abs(
            before.mainHorizontal.left +
              before.mainClientWidth -
              before.mainPaddingRight -
              before.content.right
          ) < 1,
          `${route} content right at ${width}x${height}: ${JSON.stringify({ main: before.mainHorizontal, content: before.content, padding: before.mainPaddingRight })}`
        )
      }
      const lockedDocument = await evaluate(
        "window.scrollTo(100, 100); ({ x: scrollX, y: scrollY })"
      )
      assert.deepEqual(
        lockedDocument,
        { x: 0, y: 0 },
        `${route} document accepted programmatic scroll at ${width}x${height}`
      )
      assert.ok(
        Math.abs(before.header.top) < 1,
        `${route} header is not viewport-aligned`
      )
      assert.ok(
        Math.abs(before.header.bottom - before.main.top) < 1,
        `${route} gap or overlap below header`
      )
      assert.ok(
        Math.abs(before.main.bottom - before.footer.top) < 1,
        `${route} gap or overlap above footer`
      )
      assert.ok(
        Math.abs(before.footer.bottom - height) < 1,
        `${route} footer is not viewport-aligned`
      )

      const naturalBottom = await evaluate(`(() => {
        const main = document.querySelector('[data-app-scroll-container]')
        const maximum = main.scrollHeight - main.clientHeight
        main.scrollTop = main.scrollHeight
        const reached = main.scrollTop
        main.scrollTop = 0
        return { maximum, reached }
      })()`)
      assert.ok(
        Math.abs(naturalBottom.reached - naturalBottom.maximum) < 1,
        `${route} natural scroll end is unreachable`
      )

      const after = await evaluate(`(() => {
        const main = document.querySelector('[data-app-scroll-container]')
        const header = document.querySelector('header')
        const footer = document.querySelector('footer')
        const spacer = document.createElement('div')
        spacer.dataset.shellVerificationSpacer = ''
        spacer.style.height = '2000px'
        spacer.style.flex = 'none'
        main.append(spacer)
        main.scrollTop = 240
        const box = (element) => { const rect = element.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom } }
        return { documentX: scrollX, documentY: scrollY, mainScrollTop: main.scrollTop, header: box(header), footer: box(footer) }
      })()`)
      assert.ok(
        after.mainScrollTop > 0,
        `${route} main did not become the scroll owner`
      )
      assert.equal(
        after.documentX,
        0,
        `${route} document x moved while main scrolled`
      )
      assert.equal(
        after.documentY,
        0,
        `${route} document y moved while main scrolled`
      )
      assert.deepEqual(
        after.header,
        before.header,
        `${route} header moved while main scrolled`
      )
      assert.deepEqual(
        after.footer,
        before.footer,
        `${route} footer moved while main scrolled`
      )
      await evaluate(
        `document.querySelector('[data-shell-verification-spacer]')?.remove(); document.querySelector('[data-app-scroll-container]').scrollTop = 0`
      )
      measurements.push({
        route,
        width,
        height,
        documentWidth: before.documentWidth,
        documentHeight: before.documentHeight,
        naturalMainScrollable: naturalBottom.maximum > 0,
        naturalScrollEnd: naturalBottom.reached,
        mainTop: before.main.top,
        mainBottom: before.main.bottom,
        mainLeft: before.mainHorizontal.left,
        mainWidth: before.mainHorizontal.width,
        contentLeft: before.content.left,
        contentWidth: before.content.width,
        syntheticScrollTop: after.mainScrollTop,
      })
    }
  }

  await command("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await navigate("/projects/layout-verification")
  await waitFor(
    () =>
      evaluate(
        `(() => { const button = document.querySelector('button[aria-label="Collapse projects sidebar"]'); return !!button && Object.keys(button).some(key => key.startsWith('__reactProps$') && typeof button[key].onClick === 'function') })()`
      ),
    "hydrated collapse control"
  )
  await activateButton("Collapse projects sidebar")
  await waitFor(
    () => evaluate("!document.querySelector('[data-inline-projects-sidebar]')"),
    "collapsed projects sidebar"
  )
  const collapsedBounds = await evaluate(`(() => {
    const main = document.querySelector('[data-app-scroll-container]')
    const content = main.firstElementChild
    return { mainLeft: main.getBoundingClientRect().left, mainWidth: main.getBoundingClientRect().width, contentLeft: content.getBoundingClientRect().left, contentWidth: content.getBoundingClientRect().width }
  })()`)
  assert.equal(collapsedBounds.mainLeft, 56)
  assert.ok(
    Math.abs(collapsedBounds.contentLeft - collapsedBounds.mainLeft - 24) < 1
  )
  assert.ok(
    Math.abs(collapsedBounds.contentWidth - collapsedBounds.mainWidth + 48) < 1
  )
  await activateButton("Open projects navigation")
  await waitFor(
    () =>
      evaluate("!!document.querySelector('[data-inline-projects-sidebar]')"),
    "expanded projects sidebar"
  )

  await command("Emulation.setDeviceMetricsOverride", {
    width: 320,
    height: 500,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await navigate("/projects")
  await waitFor(
    () =>
      evaluate(
        `(() => { const button=[...document.querySelectorAll('main button')].find(el=>el.textContent.trim()==='Create Project...'&&el.getClientRects().length);return !!button&&Object.keys(button).some(key=>key.startsWith('__reactProps$')&&typeof button[key].onClick==='function') })()`
      ),
    "hydrated Home Create Project action"
  )
  await activateButton("Create Project...")
  overlays.push({
    label: "create project dialog",
    ...(await verifyOverlay("create project dialog", "dialog")),
  })
  assert.equal(await evaluate("location.pathname"), "/projects")
  await activateButton("Create Project...")
  await fillInput("#project-name", "Unsaved modal fixture")
  await waitFor(
    () =>
      evaluate(
        "document.querySelector('[data-project-management-dialog]')?.dataset.projectDialogDirty === 'true'"
      ),
    "dirty project form state"
  )
  for (const type of ["keyDown", "keyUp"]) {
    await command("Input.dispatchKeyEvent", {
      type,
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    })
  }
  await waitFor(
    () => evaluate("!!document.querySelector('[role=alertdialog]')"),
    "dirty-form discard confirmation"
  )
  await activateButton("Keep editing")
  await activateButton("Cancel")
  await waitFor(
    () => evaluate("!!document.querySelector('[role=alertdialog]')"),
    "cancel discard confirmation"
  )
  await activateButton("Discard changes")
  await waitFor(
    () =>
      evaluate("!document.querySelector('[role=dialog],[role=alertdialog]')"),
    "discard closure"
  )

  await activateButton("Add Existing Project...")
  await waitFor(
    () =>
      evaluate(
        "document.querySelector('[data-project-management-dialog]')?.contains(document.activeElement)"
      ),
    "existing project dialog focus"
  )
  assert.equal(await evaluate("document.activeElement?.id"), "project-path")
  await activateButton("Cancel")
  await waitFor(
    () =>
      evaluate("!document.querySelector('[data-project-management-dialog]')"),
    "existing project dialog closure"
  )
  assert.equal(await evaluate("location.pathname"), "/projects")

  await navigate("/projects/new")
  await waitFor(
    () =>
      evaluate("!!document.querySelector('[data-project-management-dialog]')"),
    "legacy create dialog"
  )
  assert.ok(
    await evaluate(
      "document.querySelector('main')?.innerText.includes('Your local development workspace.')"
    )
  )
  await activateButton("Browse")
  await waitFor(
    () =>
      evaluate(
        "!!document.querySelector('[role=dialog]:has([aria-label=\"Absolute directory path\"])')"
      ),
    "nested directory picker"
  )
  const pickerBounds = await evaluate(
    `(() => { const rect = document.querySelector('[role=dialog]:has([aria-label="Absolute directory path"])').getBoundingClientRect(); return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, viewportWidth: innerWidth, viewportHeight: innerHeight, documentX: scrollX, documentY: scrollY } })()`
  )
  assert.ok(
    pickerBounds.left >= -1 &&
      pickerBounds.right <= pickerBounds.viewportWidth + 1
  )
  assert.ok(
    pickerBounds.top >= -1 &&
      pickerBounds.bottom <= pickerBounds.viewportHeight + 1
  )
  overlays.push({ label: "directory picker", ...pickerBounds })
  for (const type of ["keyDown", "keyUp"]) {
    await command("Input.dispatchKeyEvent", {
      type,
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    })
  }
  await waitFor(
    () =>
      evaluate(
        "!document.querySelector('[role=dialog]:has([aria-label=\"Absolute directory path\"])') && !!document.querySelector('[data-project-management-dialog]')"
      ),
    "nested picker closure"
  )
  await activateButton("Cancel")
  await waitFor(
    () =>
      evaluate(
        "location.pathname === '/projects' && !document.querySelector('[data-project-management-dialog]')"
      ),
    "legacy route dismissal"
  )
  await activateButton("Change theme")
  overlays.push({
    label: "theme menu",
    ...(await verifyOverlay("theme menu", "menu")),
  })
  await navigate("/ports")
  await activateButton("Kill port")
  overlays.push({
    label: "kill port dialog",
    ...(await verifyOverlay("kill port dialog", "dialog")),
  })
  await activateButton("Open terminal workspace")
  const terminalPanel = await evaluate(`(() => {
    const panel = document.querySelector('[data-terminal-panel]').getBoundingClientRect()
    return { left: panel.left, right: panel.right, top: panel.top, bottom: panel.bottom,
      viewportWidth: innerWidth, viewportHeight: innerHeight, documentX: scrollX, documentY: scrollY }
  })()`)
  assert.ok(
    terminalPanel.left >= -1 &&
      terminalPanel.right <= terminalPanel.viewportWidth + 1
  )
  assert.ok(
    terminalPanel.top >= -1 &&
      terminalPanel.bottom <= terminalPanel.viewportHeight + 1
  )
  assert.deepEqual([terminalPanel.documentX, terminalPanel.documentY], [0, 0])
  overlays.push({ label: "integrated terminal workspace", ...terminalPanel })

  const summary = {
    browser: "Microsoft Edge",
    url: app.href,
    responsiveMeasurements: measurements.length,
    verifiedViewports: viewports,
    verifiedRoutes: routes,
    overlays: overlays.map(({ label }) => label),
    desktopBounds: measurements
      .filter(
        ({ width, route }) =>
          width === 1920 &&
          ["/projects/layout-verification", "/ports", "/settings"].includes(
            route
          )
      )
      .map(({ route, mainLeft, mainWidth, contentLeft, contentWidth }) => ({
        route,
        mainLeft,
        mainWidth,
        contentLeft,
        contentWidth,
      })),
    collapsedBounds,
  }
  console.log(JSON.stringify(summary, null, 2))
} finally {
  socket?.close()
  browser.kill()
  await delay(500)
  await rm(profile, { recursive: true, force: true })
}
