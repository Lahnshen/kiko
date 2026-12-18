/**
 * Regression check for calm reloads, stale-IDB precedence, and Files split stability.
 * Use a local production build for reloads, or a VITE_FIXTURES=1 build with --fixtures for pending approvals.
 *   node scripts/chat-layout-check.mjs http://127.0.0.1:8787
 */
import assert from "node:assert/strict"
import { chromium } from "playwright"

const origin = process.argv[2] || "http://127.0.0.1:8787"
const fixtures = process.argv.includes("--fixtures")
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1250, height: 854 }, serviceWorkers: "block" })
const errors = []
page.on("pageerror", (error) => errors.push(error.message))
page.setDefaultTimeout(20_000)

async function reloadCheck() {
  // The server deliberately never sends a transcript. The live app must recover cleanly
  // from local caches with zero fake bubbles, zero stale-IDB flashes, and zero post-reveal blank frames.
  await page.routeWebSocket(/.*/, () => {})
  await page.goto(origin)
  await page.waitForSelector("[data-timeline-viewport]")
  await page.evaluate(async () => {
    const id = "00000000-0000-4000-8000-000000000001"
    const owner = location.origin + "|layout"
    const now = Date.now()
    const entries = Array.from({ length: 120 }, (_, i) => {
      const timestamp = now - (120 - i) * 10_000
      const turn = Math.floor(i / 2) + 1
      const text = `Task ${turn} is complete.\n\n- Workspace files deleted: **10/10**\n- Stored files deleted: **40/40**\n\nBoth are cleared.`
      const message = i % 2
        ? { role: "assistant", stopReason: "stop", content: [{ type: "text", text }], timestamp }
        : { role: "user", content: `Can you help with task ${turn}?`, timestamp }
      return { id: `entry-${i}`, kind: "message", model: [message] }
    })
    const sessions = [{
      id, title: "Everything", messageCount: entries.length, preview: "Recent", updatedAt: now,
      busy: false, needs: null, needsKind: null,
      meta: {
        title: "Everything", titleSource: "user", icon: null, tone: null, readAt: now, pinned: false,
        pinnedAt: null, archived: false, settledAt: null, unread: false, folder: null, snoozedUntil: null,
      },
    }]
    localStorage.setItem("kiko.backend.config.v1", JSON.stringify({
      backendOrigin: location.origin, clerkUserId: "layout", cfAccountId: null, cfSubdomain: null,
      workerName: null, r2Enabled: false, maxFileBytes: 8192, deployedVersion: null,
      latestVersion: null, updateAvailable: false,
    }))
    localStorage.setItem("kiko:l0:v2", JSON.stringify({
      v: 1,
      schemaVersion: 5,
      owner,
      savedAt: now,
      sessions,
      mainMeta: { config: { model: "iceman-contributor-free" } },
      activeThread: { id, entries: entries.slice(-36), hasOlder: true, stream: { streamId: "layout", seq: 123 } },
    }))
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("tock")
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const tx = db.transaction(["thread_entries", "thread_meta", "sessions", "meta"], "readwrite")
    tx.objectStore("meta").put(owner, "owner")
    tx.objectStore("meta").put({ config: { model: "iceman-contributor-free" } }, "mainMeta")
    tx.objectStore("thread_meta").put({ sessionId: id, count: entries.length, stream: { streamId: "layout", seq: 123 } })
    tx.objectStore("sessions").put(sessions[0])
    entries.forEach((entry, i) => tx.objectStore("thread_entries").put(entry, [id, i]))
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve
      tx.onabort = () => reject(tx.error)
    })
    db.close()
  })
  await page.reload()
  await page.waitForFunction(() => !document.getElementById("kiko-l0"))
  await page.addInitScript(() => {
    // Exercise a slow local read without delaying the initial HTML or the route modules.
    if (sessionStorage.getItem("slowDisk")) {
      const open = indexedDB.open.bind(indexedDB)
      indexedDB.open = (...args) => {
        const request = open(...args)
        if (args[0] === "tock") {
          request.addEventListener("success", (event) => {
            const done = request.onsuccess
            request.onsuccess = null
            setTimeout(() => {
              performance.mark("disk-released")
              done.call(request, event)
            }, 500)
          }, { once: true })
        }
        return request
      }
    }
    const samples = []
    window.layoutSamples = samples
    const sample = () => {
      const layer = document.getElementById("kiko-l0")
      const l0Visible = Boolean(layer && getComputedStyle(layer).opacity !== "0")
      const app = document.getElementById("app")
      const visible = app
        ? [...app.querySelectorAll("p")].flatMap((p) => {
            const { x, y, width, height } = p.getBoundingClientRect()
            return y >= 52 && y < 740 && (p.textContent.startsWith("Task ") || p.textContent.startsWith("STALE_FUNNEL"))
              ? [[p.textContent, Math.round(x), Math.round(y), Math.round(width), Math.round(height)]]
              : []
          })
        : []
      const fakeBubbles = layer ? layer.querySelectorAll(".l0-bag, .l0-bme").length : 0
      samples.push({ l0Visible, fakeBubbles, visible })
      if (samples.length < 90) requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  })

  for (const position of ["bottom", "split", "stale-idb"]) {
    if (position === "split") {
      await page.evaluate(() => localStorage.setItem("kiko:right-panel-width", "617"))
      await page.locator("[data-right-panel-toggle]").click()
      await page.waitForSelector('[data-preview-panel-mode="inline"]')
      await page.waitForTimeout(150)
    }
    if (position === "stale-idb") {
      // Reproduce the exact screenshot.mov bug: IDB stuck at an older seq (5) with 150 stale funnel rows,
      // while hot-snapshot has the newer seq (200) with 24 fresh Task rows.
      await page.evaluate(async () => {
        const id = "00000000-0000-4000-8000-000000000001"
        const now = Date.now()
        const staleEntries = Array.from({ length: 150 }, (_, i) => ({
          id: `stale-${i}`,
          kind: "message",
          model: [{ role: i % 2 ? "assistant" : "user", content: i % 2 ? [{ type: "text", text: `STALE_FUNNEL_${i}` }] : `STALE_FUNNEL_${i}`, timestamp: now - 86_400_000 + i }],
        }))
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open("tock")
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
        const tx = db.transaction(["thread_entries", "thread_meta"], "readwrite")
        tx.objectStore("thread_meta").put({ sessionId: id, count: staleEntries.length, stream: { streamId: "layout", seq: 5 } })
        staleEntries.forEach((entry, i) => tx.objectStore("thread_entries").put(entry, [id, i]))
        await new Promise((resolve, reject) => {
          tx.oncomplete = resolve
          tx.onabort = () => reject(tx.error)
        })
        db.close()
        const hot = JSON.parse(localStorage.getItem("kiko:l0:v2"))
        hot.activeThread.stream = { streamId: "layout", seq: 200 }
        localStorage.setItem("kiko:l0:v2", JSON.stringify(hot))
      })
    }
    await page.reload()
    await page.waitForFunction(() => performance.getEntriesByName("l0-retired").length > 0)
    await page.waitForTimeout(300)
    const { samples, shell, reactRender, paint, ready } = await page.evaluate(() => ({
      samples: window.layoutSamples,
      shell: performance.getEntriesByName("l0-shell")[0]?.startTime,
      reactRender: performance.getEntriesByName("react-render")[0]?.startTime,
      paint: performance.getEntriesByName("first-contentful-paint")[0]?.startTime,
      ready: performance.getEntriesByName("l0-retired")[0]?.startTime,
    }))
    // 0 fake bubbles on every frame.
    for (const frame of samples) {
      assert.equal(frame.fakeBubbles, 0, `${position}: fake bubbles appeared on L0`)
      assert(!frame.visible.some(([text]) => text.startsWith("STALE_FUNNEL")), `${position}: stale IDB flashed on screen!`)
    }
    // After L0 retires, every single frame must show real content (0 blank black voids) with zero geometry drift.
    const postReveal = samples.filter((s) => !s.l0Visible)
    assert(postReveal.length > 5, `${position}: expected post-reveal frames`)
    const baseline = postReveal[0].visible
    assert(baseline.length >= 2, `${position}: first revealed frame was blank (${baseline.length} rows)`)
    for (const frame of postReveal) {
      assert(frame.visible.length >= 2, `${position}: blank void frame after reveal!`)
      assert.deepEqual(frame.visible, baseline, `${position}: visible rows jumped after reveal`)
    }
    console.log(position, { frames: samples.length, postReveal: postReveal.length, shell, paint, reactRender, ready })
  }
}

async function splitCheck() {
  await page.addInitScript(() => localStorage.setItem("kiko:right-panel-width", "617"))
  await page.goto(origin)
  await page.waitForFunction(() => window.__kikoVerify && !document.getElementById("kiko-l0"))
  await page.evaluate(() => window.__kikoVerify.injectGroupedApprovals("main",
    Array.from({ length: 10 }, (_, i) => `Mermaid samples — screenshot ${i}.png`)))
  await page.waitForSelector('[data-approval-dock="grouped"]')
  await page.locator("[data-right-panel-toggle]").click()
  await page.waitForSelector('[data-preview-panel-mode="inline"]')
  await page.waitForTimeout(600)
  const checkDock = async () => {
    const box = await page.locator("[data-approval-dock] .font-medium").first().boundingBox()
    assert(box && box.width > 120 && box.height <= 24, `approval heading collapsed ${JSON.stringify(box)}`)
    for (const label of ["Approve all (10)", "Decline all"]) {
      await page.getByRole("button", { name: label, exact: true }).click({ trial: true })
    }
  }
  await checkDock()
  const splitWidth = await page.locator("[data-timeline-viewport]").evaluate((el) => el.clientWidth)
  const results = await page.evaluate(async () => {
    const viewport = document.querySelector("[data-timeline-viewport]")
    const samples = []
    for (let i = 0; i < 10; i++) {
      document.querySelector("[data-right-panel-toggle]").click()
      const start = performance.now()
      do {
        await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)))
        const rows = [...viewport.querySelectorAll("[data-timeline-row-id]")]
          .map((row) => row.getBoundingClientRect()).sort((a, b) => a.top - b.top)
        samples.push({
          gap: viewport.getBoundingClientRect().bottom - rows.at(-1).bottom,
          drift: viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight,
          overlap: rows.some((row, i) => i && row.top < rows[i - 1].bottom - 1),
          glide: viewport.getAnimations({ subtree: true }).some((a) => ["tk-col-slide", "tk-row-glide"].includes(a.id)),
        })
      } while (performance.now() - start < 250)
    }
    return samples
  })
  for (const row of results) {
    assert(!row.overlap && !row.glide && Math.abs(row.drift) <= 1 && Math.abs(row.gap - 24) <= 1, JSON.stringify(row))
  }
  await page.locator("[data-right-panel-toggle]").click()
  await page.setViewportSize({ width: 320, height: 568 })
  await page.getByRole("button", { name: "Close sidebar", exact: true }).click()
  await checkDock()
  console.log("10 sidebar toggles", { frames: results.length, splitWidth })
}

try {
  if (fixtures) await splitCheck()
  else await reloadCheck()
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
