#!/usr/bin/env node
/**
 * Standalone Playwright verification script for Track 1:
 * 100% T3 Code TipTap v3 Composer + Pierre File Chips + Attachment Strip + Full-Pane Drag-and-Drop
 *
 * Boots apps/web with VITE_FIXTURES=1 and verifies:
 * 1. Drag & drop of a .png and a .zip onto #main shows the frosted drop overlay & attaches both
 * 2. 64x64 thumbnail tile appears with remove X button
 * 3. Colored Pierre SVG icon appears inside inline .zip chip + file size (KB/MB) + live upload % suffix
 * 4. Typing https://example.com<space> converts into a styled ContextChip
 * 5. Typing @ opens ComposerCommandMenu with grouped mentions
 * 6. 2-step Backspace selects (.ProseMirror-selectednode) then removes the inline chip AND removes its attachment tile
 * 7. Captures screenshot at /tmp/kiko-parity/composer-t3code.png
 */
import { spawn } from "node:child_process"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import process from "node:process"
import { chromium } from "playwright"

const ROOT = process.cwd()
const OUT_DIR = "/tmp/kiko-parity"
const SCREENSHOT_PATH = path.join(OUT_DIR, "composer-t3code.png")
const PORT = 4176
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

    // Hold POST /api/files briefly so the delayed upload % suffix (>150ms) becomes visible before 201 completion.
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
      await new Promise((r) => setTimeout(r, 380))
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
    await page.evaluate(() => document.fonts?.ready)
    await page.waitForTimeout(300)

    // 1. Simulate dragenter on #main (outside the composer) -> verify frosted drop overlay appears, then drop .zip + .png
    const overlayVisible = await page.evaluate(() => {
      const main = document.getElementById("main")
      if (!main) return false
      const dt = new DataTransfer()
      dt.items.add(new File(["preview"], "probe.zip", { type: "application/zip" }))
      main.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }))
      return true
    })
    await page.waitForSelector("[data-drop-overlay]", { timeout: 5_000 })
    const overlayText = await page.locator("[data-drop-overlay]").innerText()
    record(
      "Full-pane dragenter on #main shows frosted drop overlay",
      overlayVisible && overlayText.includes("Drop files here"),
      overlayText.replace(/\s+/g, " ").trim(),
    )

    // Drop a real rendered PNG + 48KB ZIP onto #main
    await page.evaluate(async () => {
      const main = document.getElementById("main")
      const canvas = document.createElement("canvas")
      canvas.width = 128
      canvas.height = 128
      const ctx = canvas.getContext("2d")
      const grad = ctx.createLinearGradient(0, 0, 128, 128)
      grad.addColorStop(0, "#4f46e5")
      grad.addColorStop(0.5, "#0ea5e9")
      grad.addColorStop(1, "#10b981")
      ctx.fillStyle = grad
      ctx.fillRect(0, 0, 128, 128)
      ctx.fillStyle = "#ffffff"
      ctx.font = "bold 24px sans-serif"
      ctx.fillText("PNG", 36, 74)
      const pngBlob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"))
      const pngFile = new File([pngBlob], "hero-preview.png", { type: "image/png" })
      const zipBytes = new Uint8Array(48 * 1024)
      zipBytes.set([0x50, 0x4b, 0x03, 0x04])
      const zipFile = new File([zipBytes], "release-bundle.zip", { type: "application/zip" })

      const dt = new DataTransfer()
      dt.items.add(zipFile)
      dt.items.add(pngFile)
      main.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }))
    })

    // Verify upload progress suffix appears on the inline chip during the 380ms upload window
    await page.waitForFunction(
      () => {
        const suffix = document.querySelector(
          '.ProseMirror [data-mention][data-kind="file"][data-label="release-bundle.zip"] [data-slot="context-chip-suffix"]',
        )
        return Boolean(suffix && /\d+%/.test(suffix.textContent ?? ""))
      },
      { timeout: 5_000 },
    )
    const liveSuffix = await page
      .locator('.ProseMirror [data-mention][data-kind="file"][data-label="release-bundle.zip"] [data-slot="context-chip-suffix"]')
      .textContent()
    record(
      "Inline file chip displays live XHR upload % suffix during upload",
      Boolean(liveSuffix && /\d+%/.test(liveSuffix)),
      `suffix="${liveSuffix}"`,
    )

    // Wait for upload to settle and swap pending:<key> -> fx-upload-*
    await page.waitForFunction(
      () => {
        const chip = document.querySelector('.ProseMirror [data-mention][data-kind="file"][data-label="release-bundle.zip"]')
        return Boolean(chip && chip.getAttribute("data-value")?.startsWith("fx-upload-"))
      },
      { timeout: 10_000 },
    )

    // 2. Verify 64x64 thumbnail tile with remove X button
    const thumbTile = page.locator('[data-composer-attachments] [data-chat-composer-expanded-image="true"]').first()
    await thumbTile.waitFor({ state: "visible", timeout: 5_000 })
    const tileBox = await thumbTile.boundingBox()
    const removeBtn = thumbTile.locator('button[aria-label="Remove hero-preview.png"]')
    const hasRemoveBtn = await removeBtn.isVisible()
    record(
      "64x64 thumbnail tile appears with remove X button",
      Boolean(tileBox && Math.round(tileBox.width) === 64 && Math.round(tileBox.height) === 64 && hasRemoveBtn),
      tileBox ? `${Math.round(tileBox.width)}x${Math.round(tileBox.height)}, removeX=${hasRemoveBtn}` : "no box",
    )

    // 3. Verify colored Pierre SVG icon inside inline .zip chip + file size (KB/MB) + suffix slot + resolved fileId
    const zipChipInfo = await page.evaluate(() => {
      const chip = document.querySelector('.ProseMirror [data-mention][data-kind="file"][data-label="release-bundle.zip"]')
      if (!chip) return null
      const svg = chip.querySelector("svg[data-pierre-icon]")
      const suffix = chip.querySelector('[data-slot="context-chip-suffix"]')
      const computedColor = svg ? getComputedStyle(svg).color : ""
      const labelSpans = Array.from(chip.querySelectorAll('[data-slot="context-chip-label"] > span')).map(
        (s) => s.textContent ?? "",
      )
      return {
        value: chip.getAttribute("data-value"),
        text: chip.textContent ?? "",
        labelSpans,
        pierreIcon: svg?.getAttribute("data-pierre-icon") ?? null,
        pierreToken: svg?.getAttribute("data-icon-token") ?? null,
        inlineStyle: svg?.getAttribute("style") ?? "",
        computedColor,
        hasSuffixSlot: Boolean(suffix),
        hasSprite: Boolean(document.getElementById("t3code-pierre-file-icon-sprite")),
      }
    })
    record(
      "Colored Pierre SVG icon + file size + suffix slot inside inline .zip chip",
      Boolean(
        zipChipInfo &&
          zipChipInfo.pierreIcon &&
          zipChipInfo.hasSprite &&
          zipChipInfo.inlineStyle.includes("color:") &&
          zipChipInfo.labelSpans.some((s) => /^\d+(\.\d+)?\s*(KB|MB|B)$/.test(s.trim())) &&
          zipChipInfo.hasSuffixSlot &&
          zipChipInfo.value?.startsWith("fx-upload-"),
      ),
      JSON.stringify(zipChipInfo),
    )

    // 4. Typing https://example.com<space> converts into a styled ContextChip
    const editor = page.locator("[data-composer-wrap] .ProseMirror")
    await editor.click()
    await page.keyboard.press("End")
    await page.keyboard.type("check https://example.com ", { delay: 15 })
    await page.waitForSelector('.ProseMirror [data-mention][data-kind="link"][data-value="https://example.com"]', {
      timeout: 5_000,
    })
    const linkChipText = await page
      .locator('.ProseMirror [data-mention][data-kind="link"][data-value="https://example.com"]')
      .textContent()
    record(
      "Typing https://example.com<space> converts into styled ContextChip",
      Boolean(linkChipText && linkChipText.includes("example.com")),
      `label="${linkChipText}"`,
    )

    // 5. Typing @ opens ComposerCommandMenu
    await page.keyboard.type("@", { delay: 20 })
    const menu = page.locator("[data-composer-suggestions]")
    await menu.waitFor({ state: "visible", timeout: 5_000 })
    const optionCount = await menu.locator('[role="option"]').count()
    record(
      "Typing @ opens ComposerCommandMenu with mention options",
      optionCount > 0,
      `options=${optionCount}`,
    )

    // Capture the clean visual parity screenshot showing thumbnail tile, Pierre file chip, link chip, and @ command menu!
    await page.waitForTimeout(200)
    await page.screenshot({ path: SCREENSHOT_PATH, fullPage: false })
    console.log(`  [INFO] Saved screenshot -> ${SCREENSHOT_PATH}`)

    // Close menu and delete the trailing "@"
    await page.keyboard.press("Escape")
    await page.waitForTimeout(100)
    await page.keyboard.press("Backspace")

    // 6. Drop a second PNG at the end of the non-empty prompt so it creates BOTH a 64x64 tile AND an inline chip at the caret,
    // then verify 2-step Backspace selects (.ProseMirror-selectednode) on press 1 and removes BOTH chip & tile on press 2!
    await page.evaluate(async () => {
      const main = document.getElementById("main")
      const canvas = document.createElement("canvas")
      canvas.width = 96
      canvas.height = 96
      const ctx = canvas.getContext("2d")
      ctx.fillStyle = "#f97316"
      ctx.fillRect(0, 0, 96, 96)
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"))
      const file = new File([blob], "backspace-target.png", { type: "image/png" })
      const dt = new DataTransfer()
      dt.items.add(file)
      main.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }))
    })

    await page.waitForSelector('.ProseMirror [data-mention][data-kind="file"][data-label="backspace-target.png"]', {
      timeout: 5_000,
    })
    await page.waitForSelector('button[aria-label="Remove backspace-target.png"]', { timeout: 5_000 })
    // Wait for upload to settle so chip is stable
    await page.waitForTimeout(500)

    // Step 1 of Backspace: selects the chip as .ProseMirror-selectednode, does NOT delete chip or tile yet
    await page.keyboard.press("Backspace")
    const step1 = await page.evaluate(() => {
      const chip = document.querySelector('.ProseMirror [data-mention][data-kind="file"][data-label="backspace-target.png"]')
      const tile = document.querySelector('button[aria-label="Remove backspace-target.png"]')
      return {
        chipExists: Boolean(chip),
        selected: Boolean(chip?.classList.contains("ProseMirror-selectednode")),
        tileExists: Boolean(tile),
      }
    })
    record(
      "2-step Backspace (press 1) selects inline chip without deleting chip or tile",
      step1.chipExists && step1.selected && step1.tileExists,
      JSON.stringify(step1),
    )

    // Step 2 of Backspace: deletes the inline chip AND removes the corresponding 64x64 thumbnail tile
    await page.keyboard.press("Backspace")
    await page.waitForTimeout(150)
    const step2 = await page.evaluate(() => {
      const chip = document.querySelector('.ProseMirror [data-mention][data-kind="file"][data-label="backspace-target.png"]')
      const tile = document.querySelector('button[aria-label="Remove backspace-target.png"]')
      return {
        chipRemoved: !chip,
        tileRemoved: !tile,
      }
    })
    record(
      "2-step Backspace (press 2) removes inline chip AND corresponding attachment tile",
      step2.chipRemoved && step2.tileRemoved,
      JSON.stringify(step2),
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
