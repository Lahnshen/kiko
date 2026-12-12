// Start with VITE_FIXTURES=1 bun run --cwd apps/web-react dev
// Then run node scripts/verify-chat-stream.mjs
import assert from "node:assert/strict"
import { chromium } from "playwright"

const browser = await chromium.launch()
try {
  const page = await browser.newPage({ permissions: ["clipboard-read", "clipboard-write"] })
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.setDefaultTimeout(10000)
  await page.goto("http://localhost:5174/")
  await page.waitForFunction(() => window.__kikoVerify && document.querySelector("[data-agent-message-bubble]"))
  const first = page.evaluate(() => window.__kikoVerify.emitStreamingTurn("main", "A short answer.", 4, 100, 800))
  const dots = page.locator("[data-typing]")
  await dots.waitFor()
  assert.deepEqual(
    await dots.evaluate((node) => [
      node.offsetWidth,
      node.offsetHeight,
      ...Array.from(node.children, (dot) => getComputedStyle(dot).animationDelay),
    ]),
    [58, 34, "0.14s", "0.29s", "0.44s"],
  )
  await page.waitForSelector("[data-arriving]")
  assert.equal(await dots.count(), 0)
  await first
  console.log("Typing bubble, stagger and first text handoff verified")
  const stream = (text) => page.evaluate((reply) => window.__kikoVerify.emitStreamingTurn("main", reply, 20, 80), text)
  const card = stream(
    [
      "```openui",
      'root = Card([a,b], "Weekly sales")',
      'a = Badge("Ready", "good")',
      'b = Text("Orders have been checked and the report is ready.")',
      "```",
    ].join("\n"),
  )
  const live = page.locator("[data-live-turn]")
  await live.getByText("Ready", { exact: true }).first().waitFor()
  await card
  await page.getByText("Orders have been checked and the report is ready.").waitFor()
  console.log("OpenUI child visible mid-stream and full text settled")

  const code = "flowchart LR\n  A[Request] --> B{Approved?}\n  B -->|Yes| C[Deploy]:::ok\n  B -->|No| D[Revise]:::warn"
  const diagram = stream(["Here is the flow.", "```mermaid", code, "```", "Only approved changes ship."].join("\n"))
  const preview = live.locator(".tk-pele")
  await preview.getByText("Approved?", { exact: true }).first().waitFor()
  const host = await preview.elementHandle()
  const frame = page.locator('[data-language="mermaid"]').last()
  await preview.getByText("Revise", { exact: true }).first().waitFor()
  const before = await frame.evaluate((node) => node.offsetHeight)
  await diagram
  await page.getByText("Only approved changes ship.").waitFor()
  await live.locator(".tk-pele").waitFor({ state: "detached" })
  assert(await host.evaluate((node) => node.isConnected && node.textContent.includes("Revise")))
  assert.equal(await frame.evaluate((node) => node.offsetHeight), before)
  await frame.getByRole("button", { name: "Show code" }).click()
  await frame.getByRole("button", { name: "Wrap lines" }).click()
  assert.equal(await frame.locator("pre code").textContent(), code)
  await frame.getByLabel("Copy code").click()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), code)
  await frame.getByRole("button", { name: "Show diagram" }).click()
  await frame.getByRole("button", { name: "Expand diagram" }).click()
  await page.locator("[data-lightbox-header]").waitFor({ state: "attached" })
  const download = page.waitForEvent("download")
  await page.locator('[data-lightbox-header] [data-action="download"]').click()
  assert.match((await download).suggestedFilename(), /\.svg$/)
  await page.getByRole("button", { name: "Close image preview" }).click()
  await page.locator("[data-lightbox-header]").waitFor({ state: "detached" })
  console.log("Mermaid retained at commit, wrap, source, clipboard and expand verified", before)

  await page.evaluate(() => window.__kikoVerify.injectWorkLogTurn("main", "command output\n".repeat(300)))
  await page.getByRole("button", { name: "Worked for 3s" }).last().click()
  await page.getByRole("button", { name: "Read 1 file and ran 1 command" }).last().click()
  const tools = page.getByRole("region", { name: "Tool calls" }).last()
  await tools.getByRole("button", { name: "Bash" }).press("Enter")
  await tools
    .getByText(/command output/)
    .first()
    .waitFor()
  const sizes = await tools.evaluate((node) => {
    const details = [...node.querySelectorAll("[data-scrollable]")].find((el) => el.scrollHeight > el.clientHeight)
    if (details) details.scrollTop = 60
    return [node.clientHeight, details?.clientHeight, details?.scrollHeight, details?.scrollTop]
  })
  console.log("Tool group, output viewport, contents and scroll offset", sizes)
  assert(sizes[0] <= 288 && sizes[1] <= 256 && sizes[2] > sizes[1] && sizes[3] > 0)
  await page.evaluate(() => window.__kikoVerify.startMidTurnWork("main"))
  await page.locator('[data-timeline-row-kind="work-live"]').last().waitFor()
  await page.locator('[data-timeline-row-kind="working"]').last().waitFor()
  assert.equal(await dots.count(), 0)
  console.log("Tool steps and their live timer retained")
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
