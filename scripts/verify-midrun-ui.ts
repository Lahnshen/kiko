/**
 * The mid-run UI path, end to end on a real backend and a real model: while Kiko works on a long task, a question typed
 * into the real web app's composer gets a side reply bubble while the work keeps running, and after a reload the
 * exchange is still in the transcript.
 *
 *   bun run --cwd apps/web build
 *   OPENCODE_API_KEY=... bun scripts/verify-midrun-ui.ts [--model <id>] [--out <dir>] [--port <n>] [--video]
 *   (the worker serves apps/web/dist: run `bun run --cwd apps/web build` first)
 *
 * --video replays the reference recording after the first side reply: three more messages 2.5s apart (a status
 * question, a task addition, a scope question), sampling the transcript throughout. Each must get its own reply while
 * the work runs, the running tool row must stay above them, the working row must trail them, and the final answer
 * must honor the addition. The samples go to timeline.json.
 *
 * Evidence (screenshots, wrangler.log, results.json) goes to --out, default /tmp/kiko-verify/midrun-ui/<timestamp>.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Page } from "playwright"
import { assert, closeAll, gatewayTo, makeEnv, seedLocalStorage } from "../apps/web/e2e/harness.ts"

const flag = (name: string) => {
  const at = process.argv.indexOf(`--${name}`)
  return at >= 0 ? process.argv[at + 1] : undefined
}

const here = new URL("..", import.meta.url).pathname
const PORT = Number(flag("port") ?? 8806)
const ORIGIN = `http://127.0.0.1:${PORT}`
const KEY = "m".repeat(64)
const WS = `${ORIGIN.replace(/^http/, "ws")}/ws`
const PROTOCOLS = ["kiko.v4", `kiko.auth.${Buffer.from(KEY).toString("base64url")}`]
const model = flag("model")
const video = process.argv.includes("--video")
const out = flag("out") ?? `/tmp/kiko-verify/midrun-ui/${new Date().toISOString().replace(/[:.]/g, "-")}`

const apiKey = process.env.OPENCODE_API_KEY
if (!apiKey) {
  console.error("verify-midrun-ui: OPENCODE_API_KEY is required. Export OPENCODE_API_KEY=<key> and run again.")
  process.exit(1)
}

mkdirSync(out, { recursive: true })
const shot = (name: string) => join(out, name)

/** The composer renders a plain textarea until first focus, then swaps in the rich editor; land focus in the editor. */
const COMPOSER = "[data-composer-wrap] textarea, [data-composer-wrap] [contenteditable=true]"
const focusComposer = async (p: Page, timeout: number): Promise<void> => {
  await p.locator(COMPOSER).first().click({ timeout })
  const editor = p.locator("[data-composer-wrap] [contenteditable=true]").first()
  await editor.waitFor({ state: "visible", timeout })
  await editor.click()
}

/** --video needs the work to outlast four exchanges, so it fetches three times. */
const TASK = video
  ? "Use the http_request tool to GET https://httpbin.org/delay/10 three times, one after the other. Then reply with one sentence containing FINISHED."
  : "Use the http_request tool to GET https://httpbin.org/delay/8, then GET https://httpbin.org/delay/8 again, one after the other. Then reply with one sentence containing FINISHED."
const TASK_ANCHOR = "Use the http_request tool to GET"
const SIDE_QUESTION = "Quick question: what are you doing right now?"
/** The reference recording's three mid-run messages: status, a task addition, scope. */
const BURST = ["how's it going?", "also make your final reply end with the word BANANA", "does this change anything else?"]
const BURST_GAP_MS = 2_500

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const chatId = () => {
  let time = Date.now()
  let head = ""
  for (let i = 0; i < 10; i++) {
    head = CROCKFORD[time % 32]! + head
    time = Math.floor(time / 32)
  }
  let tail = ""
  for (let i = 0; i < 16; i++) tail += CROCKFORD[Math.floor(Math.random() * 32)]!
  return `chat_${head}${tail}`
}

const backend = {
  backendOrigin: ORIGIN,
  cfAccountId: "acct-local",
  cfSubdomain: "local",
  workerName: "yuki",
  r2Enabled: false,
  maxFileBytes: 4_194_304,
  deployedVersion: "0.3.0",
  latestVersion: "0.3.0",
  updateAvailable: false,
  updatedAt: 1,
}

const sessionCookie = [
  { name: "__session", value: `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: "user_ret", exp: 1 })).toString("base64url")}.sig`, domain: "127.0.0.1", path: "/" },
  { name: "__client_uat", value: "1765400000", domain: "127.0.0.1", path: "/" },
]
const fakeClerk = readFileSync(join(here, "apps/web/e2e/fake-clerk.js"), "utf8")

// ---------- backend lifecycle ----------

const serverLog: string[] = []
const serve = (): ChildProcess => {
  const state = mkdtempSync(join(tmpdir(), "kiko-midrun-ui-"))
  const child = spawn(
    "npx",
    [
      "wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1",
      "--var", `KIKO_ACCESS_KEY:${KEY}`,
      "--var", `OPENCODE_API_KEY:${apiKey}`,
      "--var", `VAULT_MASTER_KEY:${randomBytes(32).toString("hex")}`,
      "--persist-to", state,
    ],
    { cwd: join(here, "apps/server"), detached: true, stdio: ["ignore", "pipe", "pipe"] },
  )
  child.stdout?.on("data", (data) => serverLog.push(String(data)))
  child.stderr?.on("data", (data) => serverLog.push(String(data)))
  return child
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const health = async () => fetch(`${ORIGIN}/api/v1/health`).then((res) => res.ok, () => false)
const healthy = async (ms = 120_000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await health()) return
    await sleep(500)
  }
  throw new Error(`no backend answered on ${ORIGIN} within ${ms} ms`)
}

const stop = async (child: ChildProcess | undefined) => {
  if (!child?.pid) return
  try {
    process.kill(-child.pid, "SIGTERM")
  } catch {}
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline && (await health())) await sleep(250)
  if (await health()) {
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch {}
  }
}

// ---------- one-shot RPC ----------

const rpc = <T = unknown>(tag: string, payload: unknown, timeoutMs = 20_000): Promise<T> =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(WS, PROTOCOLS)
    const timer = setTimeout(() => {
      reject(new Error(`${tag}: timed out`))
      socket.close()
    }, timeoutMs)
    socket.addEventListener("close", () => {
      clearTimeout(timer)
      reject(new Error(`${tag}: closed before replying`))
    })
    socket.addEventListener("error", () => {
      clearTimeout(timer)
      reject(new Error(`${tag}: the socket failed`))
    })
    socket.addEventListener("open", () => socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload })))
    socket.addEventListener("message", (event) => {
      const frames = [JSON.parse(String(event.data))].flat() as Array<{ _tag: string; requestId?: string; exit?: { _tag: string; value?: unknown } }>
      const exit = frames.find((frame) => frame._tag === "Exit" && frame.requestId === "1")
      if (!exit) return
      clearTimeout(timer)
      socket.close()
      if (exit.exit?._tag === "Success") resolve(exit.exit.value as T)
      else reject(new Error(`${tag} failed: ${JSON.stringify(exit.exit)}`))
    })
  })

// ---------- step results ----------

type StepName = "start-backend-and-open-thread" | "send-task" | "working-indicator" | "side-reply" | "video-burst" | "run-done" | "reload"
const STEP_NAMES: readonly StepName[] = [
  "start-backend-and-open-thread",
  "send-task",
  "working-indicator",
  "side-reply",
  ...(video ? (["video-burst"] as const) : []),
  "run-done",
  "reload",
]
interface StepResult {
  readonly name: StepName
  ok: boolean
  ms: number
  facts: Record<string, unknown>
  screenshot?: string
  error?: string
}
const steps: StepResult[] = STEP_NAMES.map((name) => ({ name, ok: false, ms: 0, facts: {}, error: "not run" }))

async function step(name: StepName, body: (facts: Record<string, unknown>) => Promise<string | undefined | void>) {
  const entry = steps.find((candidate) => candidate.name === name)!
  const facts: Record<string, unknown> = {}
  const started = Date.now()
  delete entry.error
  try {
    const screenshot = await body(facts)
    if (screenshot) entry.screenshot = screenshot
    entry.ok = true
    console.log(`PASS ${name}${screenshot ? ` (${screenshot})` : ""}`)
  } catch (error) {
    entry.ok = false
    entry.error = error instanceof Error ? error.message : String(error)
    if (page) {
      const failed = shot(`failed-${name}.png`)
      await page.screenshot({ path: failed }).then(() => (entry.screenshot = failed), () => undefined)
      facts.pageText = (await page.locator("body").innerText().catch(() => "")).slice(0, 2000)
      facts.browserLog = browserLog.slice(-80)
      facts.composerHtml = await page
        .evaluate(() => [...document.querySelectorAll("[data-composer-wrap]")].map((el) => el.outerHTML.slice(0, 3000)))
        .catch(() => [])
    }
    console.error(`FAIL ${name}: ${entry.error}`)
    throw error
  } finally {
    entry.facts = facts
    entry.ms = Date.now() - started
  }
}

// ---------- the verification ----------

const startedAt = Date.now()
let running: ChildProcess | undefined
let page: Page | undefined
let threadId: string | undefined
let operationId: string | undefined
let sideReplyMs: number | undefined
let failure: string | undefined
const browserLog: string[] = []

const getPage = (): Page => {
  assert(page, "the app page is not open")
  return page
}

try {
  running = serve()

  await step("start-backend-and-open-thread", async (facts) => {
    await healthy()
    facts.backendHealthy = true
    threadId = chatId()
    const created = await rpc<{ id?: string }>("session.create", { threadId, title: "midrun ui" })
    assert(created?.id === threadId, `session.create returned ${JSON.stringify(created)} for ${threadId}`)
    if (model) {
      await rpc("session.configure", { sessionId: threadId, model })
      facts.modelConfigured = model
    }
    facts.threadId = threadId

    // The page loads from the worker itself (it serves the same web build), so `/api` requests reach it over the real
    // network and the edge turn's SSE streams. Playwright's route.fetch/fulfill would buffer the whole stream.
    const env = await makeEnv(ORIGIN)
    const opened = await env.open({
      direct: true,
      path: `/c/${threadId}`,
      setup: async (context) => {
        await context.addCookies(sessionCookie)
        await seedLocalStorage({
          "kiko.backend.config.v1": JSON.stringify({ ...backend, clerkUserId: "user_ret" }),
          "kiko.onboarding.done.v1.user_ret": "1",
          "kiko.onboarding.done.v1": "1",
        })(context)
        await context.route(/clerk\.browser\.js/, (route) => route.fulfill({ contentType: "application/javascript", body: fakeClerk }))
        await context.route(/^https:\/\/clerk\.kiko\.works\/v1\//, (route) => route.abort())
        await context.route(/\/api\/control\/health$/, (route) =>
          route.fulfill({ json: { webBuildId: null, latestServerVersion: "0.3.0", cfOAuthClientId: "local", cfOAuthRedirectUri: "https://app.kiko.works/connect/callback" } }),
        )
        await context.route(/\/api\/control\/backend$/, (route) => route.fulfill({ json: { connected: true, backend } }))
        await gatewayTo(context, ORIGIN, KEY)
        // Registered last, so it runs first: same-origin `/api` goes on to the worker with the access key, unbuffered.
        await context.route(/^https?:\/\/[^/]+\/api\/(?!control\/)/, (route) =>
          route.continue({ headers: { ...route.request().headers(), authorization: `Bearer ${KEY}` } }),
        )
      },
    })
    page = opened.page
    // Browser-side evidence for a failed step: console lines and the edge stream's lifecycle.
    page.on("console", (message) => browserLog.push(`${message.type()}: ${message.text()}`.slice(0, 500)))
    page.on("request", (request) => {
      if (request.url().includes("/api/chat/")) browserLog.push(`request ${request.method()} ${new URL(request.url()).pathname} @${Date.now() - startedAt}ms`)
    })
    page.on("response", (response) => {
      if (response.url().includes("/api/chat/")) browserLog.push(`response ${response.status()} ${new URL(response.url()).pathname} @${Date.now() - startedAt}ms`)
    })
    page.on("requestfinished", (request) => {
      if (request.url().includes("/api/chat/")) browserLog.push(`finished ${new URL(request.url()).pathname} @${Date.now() - startedAt}ms`)
    })
    page.on("requestfailed", (request) => {
      if (request.url().includes("/api/chat/")) browserLog.push(`failed ${new URL(request.url()).pathname} ${request.failure()?.errorText} @${Date.now() - startedAt}ms`)
    })
    assert(page.url().includes(`/c/${threadId}`), `the app opened ${page.url()}, expected thread ${threadId}`)
    await page.locator(COMPOSER).first().waitFor({ state: "visible", timeout: 45_000 })
    facts.url = page.url()
  })

  await step("send-task", async (facts) => {
    const p = getPage()
    await focusComposer(p, 15_000)
    await p.keyboard.type(TASK)
    const sentAt = Date.now()
    await p.keyboard.press("Enter")
    facts.sentAt = sentAt
    await p.waitForFunction(
      (anchor) => [...document.querySelectorAll("[data-user-message-bubble]")].some((el) => (el.textContent ?? "").includes(anchor)),
      TASK_ANCHOR,
      { timeout: 20_000, polling: 100 },
    )
    facts.userBubbleVisible = true
  })

  await step("working-indicator", async (facts) => {
    const p = getPage()
    const working = p.locator('[data-timeline-row-kind="working"]').first()
    await working.waitFor({ state: "visible", timeout: 90_000 })
    const workingText = ((await working.innerText()) ?? "").trim()
    assert(/working/i.test(workingText), `working indicator text was ${JSON.stringify(workingText)}`)
    facts.workingText = workingText

    // A pi run shows its live tool row; an edge turn (the web app's path for an idle chat) streams only "Thinking"
    // until its slice commits. Either way the side question goes in while the first tool call is under way.
    const toolRow = p
      .locator('[data-timeline-row-kind="work-live"]:has(.live-tool-shine)')
      .filter({ hasText: /fetching|httpbin\.org\/delay|http_request/i })
      .first()
    facts.toolRowText = await toolRow
      .waitFor({ state: "visible", timeout: 6_000 })
      .then(async () => ((await toolRow.innerText()) ?? "").trim())
      .catch(() => null)
    assert(await working.isVisible(), "the working indicator went away before the side question was sent")

    await p.screenshot({ path: shot("01-working.png") })
    return shot("01-working.png")
  })

  await step("side-reply", async (facts) => {
    const p = getPage()
    await focusComposer(p, 10_000)
    await p.keyboard.type(SIDE_QUESTION)
    const sentAt = Date.now()
    await p.keyboard.press("Enter")
    facts.sideSentAt = sentAt

    await p.waitForFunction(
      (question) => [...document.querySelectorAll("[data-user-message-bubble]")].some((el) => (el.textContent ?? "").includes(question)),
      SIDE_QUESTION,
      { timeout: 20_000, polling: 100 },
    )

    const handle = await p.waitForFunction(
      (question) => {
        const visible = (el: Element) => {
          const rect = el.getBoundingClientRect()
          const style = getComputedStyle(el)
          return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none"
        }
        const rows = [...document.querySelectorAll('[data-timeline-row-kind="message"]')]
        const userIndex = rows.findIndex((row) => {
          if (row.getAttribute("data-message-role") !== "user") return false
          const bubble = row.querySelector("[data-user-message-bubble]") ?? row
          return (bubble.textContent ?? "").includes(question)
        })
        if (userIndex < 0) return false
        for (let i = userIndex + 1; i < rows.length; i++) {
          const row = rows[i]!
          if (row.getAttribute("data-message-role") !== "assistant") continue
          const bubble = row.querySelector("[data-agent-message-bubble]")
          if (!bubble) continue
          const text = ((bubble as HTMLElement).innerText || bubble.textContent || "").trim()
          if (!text) continue
          const workingVisible = [...document.querySelectorAll('[data-timeline-row-kind="working"]')].some(visible)
          return { text, messageId: row.getAttribute("data-message-id"), workingVisible }
        }
        return false
      },
      SIDE_QUESTION,
      { timeout: 60_000, polling: 100 },
    )
    const found = (await handle.jsonValue()) as { text: string; messageId: string | null; workingVisible: boolean }
    sideReplyMs = Date.now() - sentAt
    facts.firstReplyMs = sideReplyMs
    facts.sideReplyText = found.text
    facts.messageId = found.messageId
    facts.workingVisibleDuringReply = found.workingVisible

    const op = found.messageId?.match(/^midrun:(.+):reply$/)?.[1]
    assert(op, `the side reply row has message id ${JSON.stringify(found.messageId)}, expected midrun:<operationId>:reply`)
    operationId = op
    assert(found.workingVisible, "the working indicator was no longer visible when the side reply appeared")

    await p.screenshot({ path: shot("02-side-reply.png") })
    return shot("02-side-reply.png")
  })

  if (video) {
    await step("video-burst", async (facts) => {
      const p = getPage()
      const started = Date.now()
      const timeline: Array<{ t: number; rows: string[] }> = []
      let last = ""
      const sample = async () => {
        const rows = await p
          .evaluate(() =>
            [...document.querySelectorAll("[data-timeline-row-kind]")]
              .filter((el) => el.getBoundingClientRect().height > 0)
              .map((el) => {
                const kind = el.getAttribute("data-timeline-row-kind")
                const role = el.getAttribute("data-message-role")
                const text = ((el as HTMLElement).innerText || "").replace(/\s+/g, " ").trim().slice(0, 120)
                return `${kind}${role ? `/${role}` : ""}: ${text}`
              }),
          )
          .catch(() => [] as string[])
        const key = rows.join("\n")
        if (key !== last) timeline.push({ t: Date.now() - started, rows })
        last = key
        return rows
      }
      const replyAfter = (rows: readonly string[], text: string) => {
        const at = rows.findIndex((row) => row.startsWith("message/user") && row.includes(text))
        return at >= 0 && rows.slice(at + 1).some((row) => row.startsWith("message/assistant") && row.length > "message/assistant: ".length + 3)
      }
      const replyMs: number[] = []
      for (const [i, text] of BURST.entries()) {
        await focusComposer(p, 10_000)
        await p.keyboard.type(text)
        const sent = Date.now()
        await p.keyboard.press("Enter")
        let answered = false
        while (Date.now() - sent < 15_000) {
          const rows = await sample()
          if (!answered && replyAfter(rows, text)) {
            answered = true
            replyMs.push(Date.now() - sent)
          }
          if (answered && Date.now() - sent >= BURST_GAP_MS) break
          await sleep(150)
        }
        assert(answered, `no side reply appeared under ${JSON.stringify(text)} within 15s`)
        await p.screenshot({ path: shot(`02-burst-${i + 1}.png`) })
      }
      facts.replyMs = replyMs

      // What the recording shows while the work runs, checked on every sample taken during it.
      const working = timeline.filter(({ rows }) => rows.some((row) => row.startsWith("working")))
      assert(working.length > 0, "no sample showed the working row during the burst")
      const trailing = working.filter(({ rows }) => !rows.at(-1)?.startsWith("working") && !rows.at(-1)?.startsWith("thinking"))
      facts.workingRowNotLast = trailing.length
      assert(trailing.length === 0, `the working row was not last in ${trailing.length} samples, e.g. ${JSON.stringify(trailing[0]?.rows.slice(-3))}`)
      const firstBurst = (rows: readonly string[]) => rows.findIndex((row) => row.startsWith("message/user") && row.includes(BURST[0]!))
      const anchored = working.filter(({ rows }) => {
        const prompt = rows.findIndex((row) => row.startsWith("message/user") && row.includes(TASK_ANCHOR))
        const tool = rows.findIndex((row) => row.startsWith("work-live"))
        const burst = firstBurst(rows)
        return prompt >= 0 && tool > prompt && (burst < 0 || tool < burst)
      })
      facts.toolRowAnchoredSamples = `${anchored.length}/${working.length}`
      assert(anchored.length > 0, "the running tool row never showed between the task and the mid-run messages")
      const misplaced = working.filter(({ rows }) => {
        const tool = rows.findIndex((row) => row.startsWith("work-live"))
        const burst = firstBurst(rows)
        return tool >= 0 && burst >= 0 && tool > burst
      })
      assert(misplaced.length === 0, `the running tool row moved below the mid-run messages in ${misplaced.length} samples`)
      const stuck = timeline.filter(({ rows }) => rows.some((row) => row.includes(TASK_ANCHOR) && row.includes("Sending…")) && replyAfter(rows, BURST[0]!))
      assert(stuck.length === 0, "the task bubble still read Sending… after the work had answered a side message")
      writeFileSync(join(out, "timeline.json"), JSON.stringify(timeline, null, 1))
      return shot("02-burst-3.png")
    })
  }

  await step("run-done", async (facts) => {
    const p = getPage()
    await p.waitForFunction(
      () => {
        if (document.querySelector('[data-timeline-row-kind="working"]')) return false
        const bubbles = [...document.querySelectorAll("[data-agent-message-bubble]")]
        return bubbles.some((bubble) => /\bFINISHED\b/.test((bubble as HTMLElement).innerText || bubble.textContent || ""))
      },
      undefined,
      { timeout: 180_000, polling: 200 },
    )
    const finalText = await p.evaluate(() => {
      const bubbles = [...document.querySelectorAll("[data-agent-message-bubble]")]
      // The last one: a side reply can quote the task's FINISHED too.
      const hit = bubbles.findLast((bubble) => /\bFINISHED\b/.test((bubble as HTMLElement).innerText || bubble.textContent || ""))
      return hit ? ((hit as HTMLElement).innerText || hit.textContent || "").trim() : ""
    })
    facts.finalText = finalText
    if (video) assert(/BANANA\W*$/.test(finalText), `the final answer does not end with BANANA, the addition sent mid-run: ${JSON.stringify(finalText)}`)

    const sideCount = await p.locator("[data-user-message-bubble]").filter({ hasText: SIDE_QUESTION }).count()
    facts.sideQuestionBubbleCount = sideCount
    assert(sideCount === 1, `expected the side question bubble exactly once, found ${sideCount}`)

    await p.screenshot({ path: shot("03-done.png") })
    return shot("03-done.png")
  })

  await step("reload", async (facts) => {
    const p = getPage()
    assert(operationId, "no side-reply operation id was captured")
    await p.reload({ waitUntil: "commit" })
    await p.locator(COMPOSER).first().waitFor({ state: "visible", timeout: 45_000 })
    await p.locator("[data-timeline-viewport]").first().waitFor({ state: "visible", timeout: 45_000 })

    const sideUser = p.locator(`[data-timeline-row-kind="message"][data-message-id="${operationId}"]`).first()
    const sideReply = p.locator(`[data-timeline-row-kind="message"][data-message-id="midrun:${operationId}:reply"]`).first()
    await sideUser.waitFor({ state: "visible", timeout: 45_000 })
    await sideReply.waitFor({ state: "visible", timeout: 45_000 })

    const userText = ((await sideUser.locator("[data-user-message-bubble]").first().innerText()) ?? "").trim()
    const replyText = ((await sideReply.locator("[data-agent-message-bubble]").first().innerText()) ?? "").trim()
    assert(userText.includes(SIDE_QUESTION), `the reloaded side question bubble reads ${JSON.stringify(userText)}`)
    assert(replyText.length > 0, "the reloaded side reply bubble is empty")
    facts.sideQuestionText = userText
    facts.sideReplyText = replyText

    const finished = p.locator("[data-agent-message-bubble]").filter({ hasText: /\bFINISHED\b/ }).first()
    await finished.waitFor({ state: "visible", timeout: 20_000 })

    const order = await p.evaluate(({ op }) => {
      const rowWithId = (id: string) => [...document.querySelectorAll('[data-timeline-row-kind="message"]')].find((el) => el.getAttribute("data-message-id") === id)
      const sideRow = rowWithId(op)
      const replyRow = rowWithId(`midrun:${op}:reply`)
      const bubbles = [...document.querySelectorAll("[data-agent-message-bubble]")]
      const finishedBubble = bubbles.find((bubble) => /\bFINISHED\b/.test((bubble as HTMLElement).innerText || bubble.textContent || ""))
      const before = (a: Element | undefined, b: Element | undefined) => Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
      return {
        sideBeforeFinished: before(sideRow, finishedBubble),
        replyBeforeFinished: before(replyRow, finishedBubble),
        sideBeforeReply: before(sideRow, replyRow),
      }
    }, { op: operationId })
    facts.sideQuestionVisible = true
    facts.sideReplyVisible = true
    facts.sideQuestionBeforeFinished = order.sideBeforeFinished
    facts.replyBeforeFinished = order.replyBeforeFinished
    facts.sideQuestionBeforeReply = order.sideBeforeReply
    assert(order.sideBeforeFinished, "the side question is not before the FINISHED message in DOM order after reload")

    await p.screenshot({ path: shot("04-reloaded.png") })
    return shot("04-reloaded.png")
  })
} catch (error) {
  failure = error instanceof Error ? error.message : String(error)
  console.error(`verify-midrun-ui failed: ${failure}`)
} finally {
  await closeAll().catch(() => undefined)
  await stop(running).catch(() => undefined)
  writeFileSync(join(out, "wrangler.log"), serverLog.join(""))
  const finishedAt = Date.now()
  const ok = steps.every((entry) => entry.ok)
  const results = {
    ok,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    origin: ORIGIN,
    threadId: threadId ?? null,
    model: model ?? null,
    timings: {
      totalMs: finishedAt - startedAt,
      sideSendToFirstReplyMs: sideReplyMs ?? null,
    },
    failure: failure ?? null,
    steps,
  }
  writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2))
  console.log(`evidence: ${out}`)
  console.log(`results: ${join(out, "results.json")}`)
  process.exit(ok ? 0 : 1)
}
