/**
 * UI stability gate: drives the production build in a real Chromium against wrangler dev on the demo model and fails
 * when any painted frame breaks one of the chat's stillness rules. CI runs it on every pull request.
 *
 *   node scripts/stability-check.mjs --url http://127.0.0.1:8787 [--chrome /path/to/chrome]
 *
 * Every frame is sampled after paint (requestAnimationFrame, then a message task), so a correction the transcript
 * makes before paint never counts and one it makes a frame late always does.
 *
 * Rules (px):
 *   toggle      the row you click stays put (fold, work group, tool call; expand and collapse; mid-chat and at the end).
 *               Expanding may glide it up to reveal what opened under the composer (t3code revealExpandedDisclosure),
 *               and collapsing at the very end may let it fall by what can no longer scroll (the browser's clamp), each
 *               in one direction and without a one-frame snap.
 *   blank       after any toggle at the end, the space under the last row never grows past the composer's reserve.
 *   resize      the line you are reading stays put when the window narrows or widens.
 *   stream      a pinned chat stays on the end in every frame of a turn, and a streaming bubble never shows more than
 *               two lines of laid-out but still invisible text below what it shows.
 *   composer    a growing composer keeps a pinned chat on the end and a scrolled-up reader on their line.
 *   rows        through a whole working turn (thinking, tool calls, the reply, its follow-ups and the fold at the end)
 *               no row on screen moves more than a glide's step in one frame: rows glide, they never jump.
 */
import { chromium } from "playwright"

const arg = (name, fallback) => {
  const at = process.argv.indexOf("--" + name)
  return at > 0 ? process.argv[at + 1] : fallback
}
const BASE = arg("url", "http://127.0.0.1:8787")
const CHROME = arg("chrome", undefined)
// --only stream,toggles,resize,composer runs a subset while working on one rule.
const ONLY = arg("only", "")
const runs = (name) => !ONLY || ONLY.split(",").includes(name)
const SEED = Number(arg("seed-turns", "6"))
const TOLERANCE = 1
const BUBBLE_BLANK_LIMIT = 40
// A reveal is a smooth scrollBy (at most ~70px a frame); a jump to the end moves the whole distance in one.
const SNAP_LIMIT = 100
const VIEWPORT = '[data-timeline-viewport]:not([data-kept])'
const COMPOSER = '[role="textbox"][aria-label^="Message"]'

function probe() {
  const viewport = () => document.querySelector('[data-timeline-viewport]:not([data-kept])')
  const visible = (node, stop) => {
    for (let el = node.parentElement; el && el !== stop; el = el.parentElement) if (+getComputedStyle(el).opacity < 0.3) return false
    return true
  }
  // Laid-out text you cannot see yet, below the last line you can: a bubble growing ahead of what it shows. Code blocks
  // are left out; they enter as one box and highlight in place.
  const hiddenTail = (row) => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
    let shown = null
    let hidden = null
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent.trim() || n.parentElement.closest("pre, .chat-markdown-codeblock")) continue
      const range = document.createRange()
      range.selectNodeContents(n)
      const b = range.getBoundingClientRect()
      if (b.height === 0) continue
      if (visible(n, row)) shown = shown === null ? b.bottom : Math.max(shown, b.bottom)
      else hidden = hidden === null ? b.bottom : Math.max(hidden, b.bottom)
    }
    // A code block that shows is shown content: invisible text under it is measured from its bottom, not from the prose above it.
    for (const block of row.querySelectorAll("pre, .chat-markdown-codeblock")) {
      const b = block.getBoundingClientRect()
      if (b.height > 0 && visible(block.firstChild ?? block, row)) shown = shown === null ? b.bottom : Math.max(shown, b.bottom)
    }
    return hidden === null ? 0 : Math.round(Math.max(0, hidden - (shown ?? row.getBoundingClientRect().top)))
  }
  let run = null
  window.__probe = {
    start(target, readLine, bubbles, rowTops) {
      const v = viewport()
      let line = null
      if (readLine && v) {
        const b = v.getBoundingClientRect()
        for (let y = b.top + 60; y < b.top + 300 && !line; y += 12) {
          const r = document.caretRangeFromPoint(b.left + b.width / 2, y)
          if (r && r.startContainer.nodeType === 3 && v.contains(r.startContainer)) line = r
        }
      }
      const frames = []
      const channel = new MessageChannel()
      run = { frames, on: true }
      channel.port1.onmessage = () => {
        const s = viewport()
        if (!s) return
        const box = s.getBoundingClientRect()
        const rows = [...s.querySelectorAll('[data-timeline-row-id]')].filter((n) => n.getBoundingClientRect().height > 0)
        const last = rows[rows.length - 1]
        const messages = rows.filter((n) => n.dataset.timelineRowKind === "message")
        frames.push({
          target: target && target.isConnected ? Math.round(target.getBoundingClientRect().top) : null,
          inner: target && target.isConnected && target.closest("[data-tool-group-scroll]") ? Math.round(target.closest("[data-tool-group-scroll]").scrollTop) : null,
          st: Math.round(s.scrollTop),
          line: line && line.startContainer.isConnected ? Math.round(line.getBoundingClientRect().top) : null,
          gap: last ? Math.round(box.bottom - last.getBoundingClientRect().bottom) : null,
          dist: Math.round(s.scrollHeight - s.scrollTop - s.clientHeight),
          bubble: bubbles && messages.length ? hiddenTail(messages[messages.length - 1]) : null,
          rows: rowTops
            ? Object.fromEntries(
                rows
                  .map((n) => [n.dataset.timelineRowId, n.getBoundingClientRect()])
                  .filter(([, b]) => b.bottom > box.top && b.top < box.bottom)
                  .map(([id, b]) => [id, Math.round(b.top)]),
              )
            : null,
        })
      }
      const tick = () => {
        if (!run || run.frames !== frames || !run.on) return
        channel.port2.postMessage(0)
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    },
    stop() {
      const r = run
      run = null
      if (r) r.on = false
      return r ? r.frames : []
    },
  }
}

const failures = []
const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log((ok ? "ok    " : "FAIL  ") + name + "  " + JSON.stringify(detail))
  if (!ok) failures.push(name + " " + JSON.stringify(detail))
}
const spread = (values) => (values.length ? Math.max(...values) - Math.min(...values) : 0)
const directionChanges = (values) => {
  let last = 0, changes = 0
  for (let i = 1; i < values.length; i++) {
    const d = Math.sign(values[i] - values[i - 1])
    if (d && last && d !== last) changes++
    if (d) last = d
  }
  return changes
}

const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] })
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, extraHTTPHeaders: { "x-kiko-owner": "stability-" + Date.now() + "@ci" } })
const page = await context.newPage()
const errors = []
page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)))
await page.addInitScript(probe)

const sleep = (ms) => page.waitForTimeout(ms)
const send = async (text) => {
  await page.click(COMPOSER)
  await page.keyboard.type(text)
  await page.keyboard.press("Enter")
}
const idle = async () => {
  await sleep(800)
  await page.waitForFunction(() => document.querySelector("[data-row][data-status=working]"), null, { timeout: 8000 }).catch(() => {})
  await page.waitForFunction(() => !document.querySelector("[data-row][data-status=working]"), null, { timeout: 120000 })
  await sleep(800)
}
const measure = async (act, { target = null, line = false, bubbles = false, rows = false, ms = 1200 } = {}) => {
  await page.evaluate(([t, l, b, r]) => window.__probe.start(t, l, b, r), [target, line, bubbles, rows])
  await sleep(60)
  await act()
  await sleep(ms)
  return page.evaluate(() => window.__probe.stop())
}
const toEnd = async () => {
  const pill = await page.$("[data-scroll-to-end]")
  if (pill) await pill.click().catch(() => {})
  await page.mouse.move(700, 400)
  for (let i = 0; i < 30; i++) await page.mouse.wheel(0, 2000)
  await sleep(900)
}
const toMiddle = async () => {
  await toEnd()
  const target = await page.evaluate((s) => Math.round((document.querySelector(s).scrollHeight - 900) / 2), VIEWPORT)
  for (let i = 0; i < 80; i++) {
    const st = await page.evaluate((s) => document.querySelector(s).scrollTop, VIEWPORT)
    if (Math.abs(st - target) < 150) break
    await page.mouse.wheel(0, st > target ? -300 : 300)
    await sleep(25)
  }
  await sleep(700)
}
// The toggle nearest the place asked for, fully on screen and clear of the composer.
const pick = (selector, where) =>
  page.evaluateHandle(([v, s, w]) => {
    const box = document.querySelector(v).getBoundingClientRect()
    // Clear of the composer wherever it sits: over the timeline's bottom or below it.
    const floor = Math.min(box.bottom, document.querySelector("[data-composer-dock]")?.getBoundingClientRect().top ?? box.bottom)
    const all = [...document.querySelector(v).querySelectorAll(s)].filter((e) => {
      const b = e.getBoundingClientRect()
      // Inside a work group's own scroller, it must show there too: a click on a clipped row is not a click a person makes.
      const clip = e.closest("[data-tool-group-scroll]")?.getBoundingClientRect()
      return b.height > 0 && b.top >= box.top + 40 && b.bottom <= floor - 8 && (!clip || (b.top >= clip.top && b.bottom <= clip.bottom))
    })
    return w === "end" ? all[all.length - 1] ?? null : all[Math.floor(all.length / 2)] ?? null
  }, [VIEWPORT, selector, where])
const restGap = async () => {
  await toEnd()
  const f = await measure(() => sleep(200), { ms: 200 })
  return Math.max(...f.map((x) => x.gap ?? 0))
}

// A chat long enough to scroll, with replies, work groups and tool calls.
await page.goto(BASE + "/t/" + crypto.randomUUID(), { waitUntil: "domcontentloaded" })
await sleep(2500)
for (const prompt of ["Stream a long answer", "Run a long job", "Stream a long answer", "Run a long job", "Stream a long answer", "Run a long job"].slice(0, SEED)) {
  await send(prompt)
  await idle()
}

const TOGGLES = [
  ["fold", "[data-timeline-row-kind=turn-fold] button[aria-expanded]"],
  ["group", "[data-timeline-row-kind=work-toggle] button[aria-expanded]"],
  ["tool call", "[data-work-entry-id] [aria-expanded], [data-work-entry-id][aria-expanded]"],
]
const OPENERS = {
  group: ["[data-timeline-row-kind=turn-fold] button[aria-expanded=false]"],
  "tool call": ["[data-timeline-row-kind=turn-fold] button[aria-expanded=false]", "[data-timeline-row-kind=work-toggle] button[aria-expanded=false]"],
}
// At the end: the last one on screen. In the middle: scrolling up from the end, the first one a screen or more above it.
const locate = async (selector, where) => {
  await toEnd()
  if (where === "end") return pick(selector, where)
  await page.mouse.move(700, 400)
  for (let i = 0; i < 60; i++) {
    await page.mouse.wheel(0, -400)
    await sleep(40)
    const far = await page.evaluate((s) => { const v = document.querySelector(s); return v.scrollHeight - v.scrollTop - v.clientHeight > v.clientHeight }, VIEWPORT)
    if (far && (await pick(selector, where)).asElement()) break
  }
  await sleep(600)
  return pick(selector, where)
}
const WHERE = arg("where", "middle,end").split(",")
if (runs("toggles")) for (const where of WHERE) {
  for (const [name, selector] of TOGGLES) {
    const rest = where === "end" ? await restGap() : null
    // A tool call lives inside an open group, and a group inside an open fold.
    for (const opener of OPENERS[name] ?? []) {
      const o = await locate(opener, where)
      if (o.asElement()) {
        await o.click()
        await sleep(700)
      }
    }
    const handle = await locate(selector, where)
    if (!handle.asElement()) {
      record(name + " toggle @" + where, false, { error: "no " + name + " on screen" })
      continue
    }
    for (const step of ["first", "second"]) {
      const expanded = await handle.evaluate((e) => e.getAttribute("aria-expanded") === "true")
      const label = name + (expanded ? " collapse" : " expand") + " @" + where
      // A mouse click where the row is, as a person makes it: ElementHandle.click would scroll the row into view first.
      const point = await handle.evaluate((e) => { const b = e.getBoundingClientRect(); return [b.left + Math.min(24, b.width / 2), b.top + b.height / 2] })
      const f = await measure(() => page.mouse.click(point[0], point[1]), { target: handle })
      const tops = f.map((x) => x.target).filter((x) => x !== null)
      const gaps = f.map((x) => x.gap).filter((x) => x !== null)
      const moved = spread(tops)
      const snap = Math.max(0, ...tops.slice(1).map((t, i) => Math.abs(t - tops[i])))
      const changes = directionChanges(tops)
      // An expand may glide the row up to reveal content that opened under the composer (t3code
      // revealExpandedDisclosure): one direction, upward, never a one-frame snap. A collapse holds the row, except at the
      // very end, where it may fall by what the browser can no longer scroll, in one direction.
      const rowOk = !expanded
        ? changes === 0 && tops[tops.length - 1] <= tops[0] && snap <= SNAP_LIMIT
        : where === "end"
          ? changes === 0
          : moved <= TOLERANCE
      const blankOk = rest === null || Math.max(...gaps) <= rest + TOLERANCE
      record(label, rowOk && blankOk, { rowMoved: moved, biggestFrameStep: snap, directionChanges: changes, maxGap: Math.max(...gaps), restGap: rest, ...(rowOk ? {} : { frames: f.map((x) => [x.target, x.inner, x.st].join(":")).filter((x, i, a) => i === 0 || x !== a[i - 1]).slice(0, 20).join(" ") }) })
      if (step === "first") await sleep(300)
    }
  }
}

if (runs("resize")) {
await toMiddle()
for (const width of [900, 1280]) {
  const f = await measure(() => page.setViewportSize({ width, height: 900 }), { line: true, ms: 900 })
  const lines = f.map((x) => x.line).filter((x) => x !== null)
  record("window to " + width + "px: reading line", lines.length > 0 && spread(lines) <= TOLERANCE, { lineMoved: spread(lines), frames: lines.length })
}
}

// A glide's biggest step in one frame is well under this; a jump is a whole row's height or more.
const ROW_STEP_LIMIT = 24
const rowJumps = (f) => {
  let worst = 0
  const jumps = []
  for (let i = 1; i < f.length; i++) {
    const before = f[i - 1].rows ?? {}
    const after = f[i].rows ?? {}
    for (const id of Object.keys(after)) {
      if (!(id in before)) continue
      const step = Math.abs(after[id] - before[id])
      worst = Math.max(worst, step)
      if (step > ROW_STEP_LIMIT) jumps.push(i + ":" + id.slice(0, 12) + ":" + before[id] + "->" + after[id])
    }
  }
  return { worst, jumps }
}

if (runs("stream")) {
await toEnd()
{
  const f = await measure(async () => {
    await send("Stream a long answer")
    await idle()
  }, { bubbles: true, rows: true, ms: 600 })
  const off = f.filter((x) => x.dist > TOLERANCE)
  const blank = f.map((x) => x.bubble).filter((x) => x !== null)
  record("stream pinned: frames off the end", f.length > 0 && off.length === 0, { frames: f.length, off: off.length, worst: Math.max(0, ...f.map((x) => x.dist)) })
  record("stream: rows glide, never jump", f.length > 0 && rowJumps(f).jumps.length === 0, { worstStep: rowJumps(f).worst, jumps: rowJumps(f).jumps.length, first: rowJumps(f).jumps.slice(0, 6).join(" ") })
  record("stream: hidden text below what shows", Math.max(0, ...blank) <= BUBBLE_BLANK_LIMIT, { worst: Math.max(0, ...blank), framesOver: blank.filter((x) => x > BUBBLE_BLANK_LIMIT).length, series: blank.filter((x, i) => i === 0 || x !== blank[i - 1]).slice(0, 60).join(",") })
}
}

if (runs("rows")) {
await toEnd()
{
  const f = await measure(async () => {
    await send("Look into why the login loop happens on mobile")
    await idle()
  }, { rows: true, ms: 600 })
  const { worst, jumps } = rowJumps(f)
  const off = f.filter((x) => x.dist > TOLERANCE)
  record("turn: rows glide, never jump", f.length > 0 && jumps.length === 0, { frames: f.length, worstStep: worst, jumps: jumps.length, first: jumps.slice(0, 6).join(" ") })
  record("turn pinned: frames off the end", f.length > 0 && off.length === 0, { frames: f.length, off: off.length, worst: Math.max(0, ...f.map((x) => x.dist)) })
}
}

if (runs("composer")) {
await toEnd()
await page.click(COMPOSER)
{
  const f = await measure(async () => {
    for (let i = 0; i < 6; i++) {
      await page.keyboard.type("line " + i)
      await page.keyboard.press("Shift+Enter")
      await sleep(60)
    }
  }, { ms: 500 })
  record("composer grows, pinned", f.filter((x) => x.dist > TOLERANCE).length === 0, { worst: Math.max(0, ...f.map((x) => x.dist)) })
}
await page.keyboard.press("Control+a")
await page.keyboard.press("Backspace")
await sleep(400)
await toMiddle()
await page.click(COMPOSER)
{
  const f = await measure(async () => {
    for (let i = 0; i < 6; i++) {
      await page.keyboard.type("line " + i)
      await page.keyboard.press("Shift+Enter")
      await sleep(60)
    }
  }, { line: true, ms: 500 })
  const lines = f.map((x) => x.line).filter((x) => x !== null)
  record("composer grows, scrolled up: reading line", lines.length > 0 && spread(lines) <= TOLERANCE, { lineMoved: spread(lines) })
}
}

record("no page errors", errors.length === 0, { errors })
await browser.close()
if (failures.length) {
  console.error("\n" + failures.length + " stability rule(s) broken:\n" + failures.join("\n"))
  process.exit(1)
}
console.log("\nall " + results.length + " stability rules hold")