#!/usr/bin/env node
/**
 * Standalone Playwright verification script for:
 * 100% T3 Code / Duet Lightbox + Interactive Click-to-Jump ReplyBar in apps/web
 *
 * Boots apps/web on port 4177 with VITE_FIXTURES=1 and verifies:
 * 1. Clicking Reply on a message bubble opens [data-reply-bar] above composer AND focuses .ProseMirror
 * 2. Clicking the [data-reply-bar] preview button scrolls to & applies highlight flash (ring-fill-accent) on target [data-ref] bubble
 * 3. Captures /tmp/kiko-parity/fix-reply-bar.png
 * 4. Pressing Escape cancels the reply bar and keeps focus in .ProseMirror
 * 5. Dropping a .png onto #main and clicking its 64x64 thumbnail opens [data-slot="lightbox"] with
 *    PierreEntryIcon, filename, size, Copy button, Download button, Zoom toggle (cursor-zoom-in -> zoomed state)
 * 6. Captures /tmp/kiko-parity/fix-lightbox.png
 * 7. Pressing Escape closes the Lightbox cleanly and restores focus to the triggering thumbnail
 */
import { spawn } from "node:child_process"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import process from "node:process"
import { chromium } from "playwright"

const ROOT = process.cwd()
const OUT_DIR = "/tmp/kiko-parity"
const REPLY_SCREENSHOT = path.join(OUT_DIR, "fix-reply-bar.png")
const LIGHTBOX_SCREENSHOT = path.join(OUT_DIR, "fix-lightbox.png")
const PORT = 4177
const BASE_URL = `http://127.0.0.1:${PORT}`

const BUN_BIN = `${process.env.HOME ?? ""}/.bun/bin`
const CHILD_ENV = {
  ...process.env,
  PATH: `${BUN_BIN}:${process.env.PATH ?? ""}`,
  VITE_FIXTURES: "1",
}

const results = []
function record(name, pass, detail = "") {
  results.push({ name, pass, detail })
  console.log(`  [${pass ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`)
}

async function waitForHttp(url, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  let lastErr = ""
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return
      lastErr = `HTTP ${res.status}`
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err)
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`Timed out waiting for ${url} (${lastErr})`)
}

function startViteServer() {
  const child = spawn(
    "bunx",
    ["vite", "--port", String(PORT), "--strictPort", "--host", "127.0.0.1"],
    {
      cwd: path.join(ROOT, "apps/web"),
      env: CHILD_ENV,
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
  let logs = ""
  const append = (chunk) => {
    logs = (logs + chunk.toString()).slice(-4000)
  }
  child.stdout?.on("data", append)
  child.stderr?.on("data", append)
  return {
    child,
    getLogs: () => logs,
    stop: () => {
      if (!child.killed) child.kill("SIGTERM")
    },
  }
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true })
  console.log(`Starting apps/web dev server on ${BASE_URL} (VITE_FIXTURES=1)...`)
  const server = startViteServer()
  let browser
  try {
    await waitForHttp(BASE_URL)
    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      colorScheme: "dark",
    })
    const page = await context.newPage()

    const pageErrors = []
    page.on("pageerror", (err) => pageErrors.push(err.message))

    let uploadCounter = 0
    await page.route("**/api/files*", async (route) => {
      const req = route.request()
      if (req.method() !== "POST") return route.continue()
      const headers = req.headers()
      const rawName = headers["x-file-name"] || "attachment"
      const name = decodeURIComponent(rawName)
      const mime = headers["content-type"] || "application/octet-stream"
      const bodyBuf = req.postDataBuffer()
      const size = bodyBuf ? bodyBuf.length : 0
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          id: `fx-upload-${++uploadCounter}`,
          name,
          mime,
          size,
          sessionId: null,
          createdAt: Date.now(),
        }),
      })
    })

    await page.goto(BASE_URL, { waitUntil: "networkidle" })
    await page.waitForSelector("[data-composer-wrap] .ProseMirror", { timeout: 20_000 })
    await page.waitForSelector("[data-timeline-column] [data-ref]", { timeout: 20_000 })
    await page.evaluate(() => document.fonts?.ready)
    await page.waitForTimeout(300)

    // 1. Hover a message bubble and click its Reply button -> [data-reply-bar] opens AND .ProseMirror gets focus
    const firstBubble = page.locator("[data-timeline-column] [data-ref]").first()
    const targetRef = await firstBubble.getAttribute("data-ref")
    const firstGroup = firstBubble.locator("xpath=ancestor::div[contains(@class,'group')][1]")
    await firstGroup.hover()
    const replyBtn = firstGroup.locator('button[aria-label="Reply"]')
    await replyBtn.click()

    const replyBar = page.locator("[data-reply-bar]")
    await replyBar.waitFor({ state: "visible", timeout: 5_000 })
    await page.waitForTimeout(100)

    const replyInfo = await page.evaluate(() => {
      const bar = document.querySelector("[data-reply-bar]")
      const jumpBtn = bar?.querySelector('button[aria-label="Jump to quoted message"]')
      const cancelBtn = bar?.querySelector('button[aria-label="Cancel reply"]')
      const editor = document.querySelector("[data-composer-wrap] .ProseMirror")
      const active = document.activeElement
      return {
        text: bar?.textContent?.trim() ?? "",
        hasJumpBtn: Boolean(jumpBtn),
        hasCancelBtn: Boolean(cancelBtn),
        editorFocused: Boolean(editor && (active === editor || editor.contains(active))),
      }
    })
    record(
      "Clicking Reply opens styled interactive [data-reply-bar] and focuses .ProseMirror",
      Boolean(
        replyInfo.hasJumpBtn &&
          replyInfo.hasCancelBtn &&
          replyInfo.text.includes("Replying to") &&
          replyInfo.editorFocused,
      ),
      JSON.stringify(replyInfo),
    )

    // 2. Click the [data-reply-bar] preview jump button -> scrolls to & flashes ring-fill-accent on target [data-ref] bubble
    await replyBar.locator('button[aria-label="Jump to quoted message"]').click()
    await page.waitForTimeout(120)

    const flashInfo = await page.evaluate((ref) => {
      const el = document.querySelector(`[data-timeline-column] [data-ref="${CSS.escape(ref)}"]`)
      return {
        found: Boolean(el),
        hasRing2: Boolean(el?.classList.contains("ring-2")),
        hasRingAccent: Boolean(el?.classList.contains("ring-fill-accent")),
        hasRingOffset: Boolean(el?.classList.contains("ring-offset-2")),
      }
    }, targetRef)
    record(
      "Clicking [data-reply-bar] jump button highlights target [data-ref] bubble with ring-fill-accent",
      flashInfo.found && flashInfo.hasRing2 && flashInfo.hasRingAccent && flashInfo.hasRingOffset,
      `ref=${targetRef} ${JSON.stringify(flashInfo)}`,
    )

    // Capture screenshot showing ReplyBar above composer AND highlighted bubble!
    await page.screenshot({ path: REPLY_SCREENSHOT, fullPage: false })
    console.log(`  [INFO] Saved screenshot -> ${REPLY_SCREENSHOT}`)

    // 3. Press Escape -> cancels the reply bar and keeps focus in .ProseMirror
    await page.keyboard.press("Escape")
    await replyBar.waitFor({ state: "detached", timeout: 5_000 })
    const afterEscape = await page.evaluate(() => {
      const bar = document.querySelector("[data-reply-bar]")
      const editor = document.querySelector("[data-composer-wrap] .ProseMirror")
      const active = document.activeElement
      return {
        barGone: !bar,
        editorFocused: Boolean(editor && (active === editor || editor.contains(active))),
      }
    })
    record(
      "Pressing Escape cancels [data-reply-bar] and keeps focus in .ProseMirror",
      afterEscape.barGone && afterEscape.editorFocused,
      JSON.stringify(afterEscape),
    )

    // 4. Drop a rendered .png onto #main and click its 64x64 thumbnail -> opens full Lightbox
    await page.evaluate(async () => {
      const main = document.getElementById("main")
      const canvas = document.createElement("canvas")
      canvas.width = 480
      canvas.height = 320
      const ctx = canvas.getContext("2d")
      const grad = ctx.createLinearGradient(0, 0, 480, 320)
      grad.addColorStop(0, "#3b82f6")
      grad.addColorStop(0.5, "#6366f1")
      grad.addColorStop(1, "#14b8a6")
      ctx.fillStyle = grad
      ctx.fillRect(0, 0, 480, 320)
      ctx.fillStyle = "rgba(255,255,255,0.92)"
      ctx.font = "bold 42px sans-serif"
      ctx.fillText("Kiko Lightbox", 92, 174)
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"))
      const file = new File([blob], "architecture-diagram.png", { type: "image/png" })
      const dt = new DataTransfer()
      dt.items.add(file)
      main.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }))
    })

    const thumbButton = page
      .locator('[data-composer-attachments] button[aria-label="Preview architecture-diagram.png"]')
      .first()
    await thumbButton.waitFor({ state: "visible", timeout: 10_000 })
    // Wait until preparing completes and button is enabled
    await page.waitForFunction(
      () => {
        const btn = document.querySelector(
          '[data-composer-attachments] button[aria-label="Preview architecture-diagram.png"]',
        )
        return Boolean(btn && !btn.hasAttribute("disabled"))
      },
      { timeout: 10_000 },
    )

    const tileBox = await thumbButton.boundingBox()
    await thumbButton.click()

    const lightbox = page.locator('[data-slot="lightbox"]')
    await lightbox.waitFor({ state: "visible", timeout: 5_000 })
    await page.waitForTimeout(250)

    const lbInfo = await page.evaluate(() => {
      const root = document.querySelector('[data-slot="lightbox"]')
      if (!root) return null
      const header = root.querySelector("[data-lightbox-header]")
      const pierreSvg = header?.querySelector("svg[data-pierre-icon]")
      const filename = header?.textContent ?? ""
      const sizeEl = header?.querySelector("[data-size]")
      const copyBtn = root.querySelector('button[data-action="copy"]')
      const downloadBtn = root.querySelector('button[data-action="download"]')
      const zoomBtn = root.querySelector('button[data-action="zoom"]')
      const closeBtn = root.querySelector('button[data-action="close"]')
      const img = root.querySelector("img[data-picture]")
      return {
        hasPierreIcon: Boolean(pierreSvg),
        pierreIconName: pierreSvg?.getAttribute("data-pierre-icon") ?? null,
        hasFilename: filename.includes("architecture-diagram.png"),
        sizeText: sizeEl?.textContent?.trim() ?? "",
        hasCopyBtn: Boolean(copyBtn),
        hasDownloadBtn: Boolean(downloadBtn),
        hasZoomBtn: Boolean(zoomBtn),
        hasCloseBtn: Boolean(closeBtn),
        imgCursor: img ? getComputedStyle(img).cursor : "",
        zoomedBefore: root.hasAttribute("data-zoomed"),
      }
    })
    record(
      "Clicking 64x64 PNG thumbnail opens full [data-slot='lightbox'] with Pierre icon, filename, size, Copy, Download, Zoom",
      Boolean(
        tileBox &&
          Math.round(tileBox.width) === 64 &&
          Math.round(tileBox.height) === 64 &&
          lbInfo &&
          lbInfo.hasPierreIcon &&
          lbInfo.hasFilename &&
          /\d+(\.\d+)?\s*(KB|MB|B)/.test(lbInfo.sizeText) &&
          lbInfo.hasCopyBtn &&
          lbInfo.hasDownloadBtn &&
          lbInfo.hasZoomBtn &&
          lbInfo.hasCloseBtn &&
          lbInfo.imgCursor === "zoom-in" &&
          !lbInfo.zoomedBefore,
      ),
      JSON.stringify(lbInfo),
    )

    // Capture Lightbox screenshot before zoom toggle so image, header, and zoom controls are crisp & clear
    await page.screenshot({ path: LIGHTBOX_SCREENSHOT, fullPage: false })
    console.log(`  [INFO] Saved screenshot -> ${LIGHTBOX_SCREENSHOT}`)

    // 5. Click Zoom toggle -> transitions to zoomed state (data-zoomed + cursor: grab)
    await lightbox.locator('button[data-action="zoom"]').click()
    await page.waitForTimeout(180)
    const zoomInfo = await page.evaluate(() => {
      const root = document.querySelector('[data-slot="lightbox"]')
      const img = root?.querySelector("img[data-picture]")
      const zoomBtn = root?.querySelector('button[data-action="zoom"]')
      return {
        zoomed: Boolean(root?.hasAttribute("data-zoomed")),
        imgCursor: img ? getComputedStyle(img).cursor : "",
        pressed: zoomBtn?.getAttribute("aria-pressed"),
        transform: img?.style.transform ?? "",
      }
    })
    record(
      "Zoom toggle switches Lightbox into zoomed state (data-zoomed + cursor: grab + scale)",
      zoomInfo.zoomed && zoomInfo.imgCursor === "grab" && zoomInfo.pressed === "true" && zoomInfo.transform.includes("scale("),
      JSON.stringify(zoomInfo),
    )

    // 6. Press Escape -> closes Lightbox cleanly and restores focus to triggering thumbnail
    await page.keyboard.press("Escape")
    await lightbox.waitFor({ state: "detached", timeout: 5_000 })
    const afterLightboxEsc = await page.evaluate(() => {
      const root = document.querySelector('[data-slot="lightbox"]')
      const thumb = document.querySelector(
        '[data-composer-attachments] button[aria-label="Preview architecture-diagram.png"]',
      )
      return {
        closed: !root,
        focusRestored: Boolean(thumb && document.activeElement === thumb),
      }
    })
    record(
      "Pressing Escape closes Lightbox cleanly and restores focus to triggering thumbnail",
      afterLightboxEsc.closed && afterLightboxEsc.focusRestored,
      JSON.stringify(afterLightboxEsc),
    )

    record("Zero uncaught page errors", pageErrors.length === 0, pageErrors.join("; "))

    const failed = results.filter((r) => !r.pass)
    console.log(`\nSummary: ${results.length - failed.length}/${results.length} checks passed.`)
    if (failed.length > 0) {
      process.exitCode = 1
    }
  } catch (err) {
    console.error("Verification failed:", err)
    console.error("Vite server logs:\n", server.getLogs())
    process.exitCode = 1
  } finally {
    if (browser) await browser.close()
    server.stop()
  }
}

await main()
