/**
 * Mid-run side replies, end to end on a real backend and a real model: a message sent while a run works is answered
 * beside it, the run keeps going, additions reach the run, Stop leaves nothing behind, and a reload shows the exchange.
 *
 *   OPENCODE_API_KEY=... bun scripts/verify-midrun.ts                       # spawns wrangler dev locally
 *   bun scripts/verify-midrun.ts --target https://<worker> --key <access>  # drives a deployed backend
 *   flags: --only answer,handoff,stop,reload,rapid,idle   --out <dir>
 *
 * Evidence (every event received, per scenario, plus results.json) goes to --out, default /tmp/kiko-verify/midrun/<ts>.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const flag = (name: string) => {
  const at = process.argv.indexOf(`--${name}`)
  return at >= 0 ? process.argv[at + 1] : undefined
}
const here = new URL("..", import.meta.url).pathname
const PORT = Number(flag("port") ?? 8805)
const target = flag("target")
const ORIGIN = target ?? `http://127.0.0.1:${PORT}`
const KEY = flag("key") ?? "m".repeat(64)
const WS = `${ORIGIN.replace(/^http/, "ws")}/ws`
const PROTOCOLS = ["kiko.v4", `kiko.auth.${Buffer.from(KEY).toString("base64url")}`]
const out = flag("out") ?? `/tmp/kiko-verify/midrun/${new Date().toISOString().replace(/[:.]/g, "-")}`
/** The model Kiko runs in-app for these tests, first one the backend offers wins. */
const MODEL_PRIORITY = (flag("models") ?? "opencode-go/iceman-contributor-free,opencode-go/muse-spark-1.3-contributor,opencode-go/muse-spark-1.2-contributor,opencode-go/deepseek-v4.1-flash").split(",")
let MODEL: string | undefined
const only = new Set((flag("only") ?? "answer,handoff,stop,reload,rapid,idle").split(","))
mkdirSync(out, { recursive: true })

// ---------- backend lifecycle ----------

const serve = (): ChildProcess => {
  const key = process.env.OPENCODE_API_KEY
  if (!key) throw new Error("OPENCODE_API_KEY is required to spawn a local backend")
  mkdirSync(join(here, "apps/web/dist"), { recursive: true })
  const state = mkdtempSync(join(tmpdir(), "kiko-midrun-"))
  const child = spawn(
    "npx",
    [
      "wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1",
      "--var", `KIKO_ACCESS_KEY:${KEY}`, "--var", `OPENCODE_API_KEY:${key}`, "--var", `VAULT_MASTER_KEY:${randomBytes(32).toString("hex")}`,
      ...(flag("side-model") ? ["--var", `BACKGROUND_MODEL:${flag("side-model")}`] : []),
      "--persist-to", state,
    ],
    { cwd: join(here, "apps/server"), detached: true, stdio: ["ignore", "pipe", "pipe"] },
  )
  const log: string[] = []
  child.stdout?.on("data", (d) => log.push(String(d)))
  child.stderr?.on("data", (d) => log.push(String(d)))
  process.on("exit", () => writeFileSync(join(out, "wrangler.log"), log.join("")))
  return child
}

const healthy = async (ms = 120_000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await fetch(`${ORIGIN}/api/v1/health`).then((r) => r.ok, () => false)) return
    await sleep(500)
  }
  throw new Error(`no backend answered on ${ORIGIN} within ${ms} ms`)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------- one socket, many requests ----------

type Frame = { _tag: string; requestId?: string; values?: unknown[]; exit?: { _tag: string; value?: unknown; cause?: unknown } }
type Entry = { id: string; kind: string; data?: Record<string, unknown>; model?: Array<{ role: string; content?: unknown; stopReason?: string }> }
type Live = { run?: { taskId: string; first?: number }; tools?: Array<{ name: string; status: string }>; runFailure?: { reason: string } } | null

class Client {
  #socket!: WebSocket
  #next = 1
  #waiting = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  #streams = new Map<string, (value: unknown) => void>()

  async open() {
    this.#socket = new WebSocket(WS, PROTOCOLS)
    await new Promise<void>((resolve, reject) => {
      this.#socket.addEventListener("open", () => resolve())
      this.#socket.addEventListener("error", () => reject(new Error("socket failed to open")))
    })
    this.#socket.addEventListener("message", (event) => {
      for (const frame of [JSON.parse(String(event.data))].flat() as Frame[]) {
        const id = frame.requestId
        if (id === undefined) continue
        if (frame._tag === "Chunk") for (const value of frame.values ?? []) this.#streams.get(id)?.(value)
        if (frame._tag === "Exit") {
          const waiter = this.#waiting.get(id)
          this.#waiting.delete(id)
          if (frame.exit?._tag === "Success") waiter?.resolve(frame.exit.value)
          else waiter?.reject(new Error(JSON.stringify(frame.exit)))
        }
      }
    })
  }

  rpc<T = unknown>(tag: string, payload: unknown, timeoutMs = 30_000): Promise<T> {
    const id = String(this.#next++)
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${tag} timed out`)), timeoutMs)
      this.#waiting.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v as T)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      })
      this.#socket.send(JSON.stringify({ _tag: "Request", id, tag, payload }))
    })
  }

  subscribe(tag: string, payload: unknown, onValue: (value: unknown) => void) {
    const id = String(this.#next++)
    this.#streams.set(id, onValue)
    this.#socket.send(JSON.stringify({ _tag: "Request", id, tag, payload }))
  }

  close() {
    this.#socket.close()
  }
}

// ---------- a chat as the driver sees it ----------

let lastChat: Chat | undefined

class Chat {
  entries: Entry[] = []
  live: Live = null
  events: Array<{ at: number; event: unknown }> = []
  side = new Map<string, { firstAt?: number; text: string }>()
  constructor(
    readonly client: Client,
    readonly threadId: string,
  ) {
    lastChat = this
  }

  start() {
    this.client.subscribe("chat.subscribe", { sessionId: this.threadId }, (raw) => this.apply(raw))
  }

  apply(raw: unknown) {
    const event = raw as { type: string; entries?: Entry[]; live?: Live; midrun?: Record<string, string | null> }
    const at = Date.now()
    this.events.push({ at, event })
    if (event.type === "snapshot") {
      this.entries = [...(event.entries ?? [])]
      this.live = event.live ?? null
    } else if (event.type === "update") {
      const known = new Set(this.entries.map((e) => e.id))
      for (const entry of event.entries ?? []) if (!known.has(entry.id)) this.entries.push(entry)
      if (event.live !== undefined) this.live = event.live
    } else if (event.type === "streaming" && event.midrun) {
      for (const [op, text] of Object.entries(event.midrun)) {
        const seen = this.side.get(op) ?? { text: "" }
        if (text && seen.firstAt === undefined) seen.firstAt = at
        if (text !== null) seen.text = text
        this.side.set(op, seen)
      }
    }
  }

  midrun(op: string) {
    return this.entries.find((e) => e.kind === "kiko.midrun" && e.data?.operationId === op)
  }

  finalText() {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      for (const m of [...(this.entries[i]!.model ?? [])].reverse()) {
        if (m.role !== "assistant" || !Array.isArray(m.content)) continue
        const text = (m.content as Array<{ type: string; text?: string }>).flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join("")
        if (text.trim()) return text
      }
    }
    return ""
  }

  async until(what: string, test: () => boolean, ms: number) {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (test()) return
      await sleep(100)
    }
    throw new Error(`timed out after ${ms} ms waiting for: ${what}`)
  }

  dump(name: string) {
    writeFileSync(join(out, `${name}.events.json`), JSON.stringify(this.events, null, 1))
    writeFileSync(join(out, `${name}.entries.json`), JSON.stringify(this.entries, null, 1))
  }
}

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
const opId = () => `op_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`

const LONG_TASK =
  "Use the http_request tool to GET https://httpbin.org/delay/8. When it returns, GET https://httpbin.org/delay/8 a second time. " +
  "Make the two calls one after the other, never in parallel, and do not skip either. After both returned, reply with one short sentence that contains the word FINISHED."

const assert = (ok: unknown, message: string): asserts ok => {
  if (!ok) throw new Error(`ASSERT: ${message}`)
}

/** Starts the long task in a fresh chat and resolves once a tool is running in it. */
async function busyChat(client: Client, name: string) {
  const threadId = chatId()
  await client.rpc("session.create", { threadId, title: `midrun ${name}` })
  const chat = new Chat(client, threadId)
  chat.start()
  await chat.until("subscription snapshot", () => chat.events.length > 0, 15_000)
  await client.rpc("chat.send", { sessionId: threadId, text: LONG_TASK, operationId: opId(), ...(MODEL ? { model: MODEL } : {}) })
  await chat.until("a tool running in the run", () => !!chat.live?.run && (chat.live.tools ?? []).some((t) => t.status === "running" || t.status === "sleeping"), 90_000)
  return chat
}

const sendSide = async (chat: Chat, text: string) => {
  const op = opId()
  const sentAt = Date.now()
  const receipt = await chat.client.rpc<{ mode?: string; accepted?: boolean }>("chat.send", { sessionId: chat.threadId, text, operationId: op, ...(MODEL ? { model: MODEL } : {}) })
  return { op, sentAt, receipt }
}

// ---------- scenarios ----------

type Result = { name: string; ok: boolean; ms: number; facts: Record<string, unknown>; error?: string }
const results: Result[] = []

async function scenario(name: string, body: (facts: Record<string, unknown>) => Promise<Chat | void>) {
  if (!only.has(name)) return
  const started = Date.now()
  const facts: Record<string, unknown> = {}
  let chat: Chat | void = undefined
  lastChat = undefined
  try {
    chat = await body(facts)
    results.push({ name, ok: true, ms: Date.now() - started, facts })
    console.log(`PASS ${name} ${JSON.stringify(facts)}`)
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - started, facts, error: String(error) })
    console.log(`FAIL ${name}: ${error} ${JSON.stringify(facts)}`)
  } finally {
    ;(chat ?? lastChat)?.dump(name)
  }
}

const reuse: { answer?: Chat } = {}

async function main(client: Client) {
  await scenario("answer", async (facts) => {
    const chat = await busyChat(client, "answer")
    const runFirst = chat.live!.run!.first
    const side = await sendSide(chat, "Quick question while you work: what are you doing right now?")
    facts.receiptMode = side.receipt.mode
    assert(side.receipt.mode === "side", `chat.send answered with mode ${side.receipt.mode}, expected side`)
    await chat.until("the kiko.midrun entry", () => !!chat.midrun(side.op), 45_000)
    const entry = chat.midrun(side.op)!
    facts.route = entry.data?.route
    facts.status = entry.data?.status
    facts.reply = entry.data?.reply
    facts.firstTokenMs = chat.side.get(side.op)?.firstAt ? chat.side.get(side.op)!.firstAt! - side.sentAt : null
    facts.entryMs = Date.now() - side.sentAt
    assert(entry.model === undefined, "the kiko.midrun entry carries model messages")
    assert(typeof entry.data?.reply === "string" && (entry.data.reply as string).length > 0, "empty side reply")
    assert(chat.live?.run?.first === runFirst, `the run changed or ended when the side reply landed (now ${JSON.stringify(chat.live?.run)})`)
    await chat.until("the run to finish", () => chat.live?.run === undefined && /FINISHED/i.test(chat.finalText()), 150_000)
    facts.final = chat.finalText().slice(0, 200)
    assert(chat.live?.runFailure === undefined || chat.live.runFailure.reason !== "aborted", "the run was aborted")
    assert(chat.entries.filter((e) => e.kind === "kiko.midrun").length === 1, "expected exactly one kiko.midrun entry")
    reuse.answer = chat
    return chat
  })

  await scenario("reload", async (facts) => {
    const source = reuse.answer
    assert(source, "needs the answer scenario")
    const fresh = new Client()
    await fresh.open()
    const chat = new Chat(fresh, source.threadId)
    chat.start()
    await chat.until("snapshot", () => chat.entries.length > 0, 15_000)
    const kinds = chat.entries.map((e) => e.kind)
    facts.kinds = kinds
    const sideAt = kinds.indexOf("kiko.midrun")
    assert(sideAt > 0, "the reloaded snapshot has no kiko.midrun entry")
    const lastAssistant = chat.entries.map((e, i) => ((e.model ?? []).some((m) => m.role === "assistant") ? i : -1)).filter((i) => i >= 0)
    assert(lastAssistant.some((i) => i < sideAt) && lastAssistant.some((i) => i > sideAt), "the exchange is not between the run's assistant entries")
    fresh.close()
    return chat
  })

  await scenario("handoff", async (facts) => {
    const chat = await busyChat(client, "handoff")
    const runFirst = chat.live!.run!.first
    const side = await sendSide(chat, "Also: when you write your final reply, end it with the word BANANA in capitals.")
    assert(side.receipt.mode === "side", `mode ${side.receipt.mode}`)
    await chat.until("the kiko.midrun entry", () => !!chat.midrun(side.op), 45_000)
    const entry = chat.midrun(side.op)!
    facts.route = entry.data?.route
    facts.reply = entry.data?.reply
    assert(entry.data?.route === "handoff", `route ${String(entry.data?.route)}, expected handoff`)
    await chat.until("the steer entry", () => chat.entries.some((e) => e.kind === "kiko.midrun.steer"), 90_000)
    facts.sameRunWhenSteered = chat.live?.run?.first === runFirst
    assert(facts.sameRunWhenSteered, "the handoff started a new run instead of joining the running one")
    await chat.until("the run to finish", () => chat.live?.run === undefined && chat.finalText().length > 0, 150_000)
    facts.final = chat.finalText().slice(0, 300)
    assert(/BANANA/.test(chat.finalText()), "the final answer ignored the handed-off addition")
    return chat
  })

  await scenario("stop", async (facts) => {
    const chat = await busyChat(client, "stop")
    const side = await sendSide(chat, "After this, also fetch https://httpbin.org/delay/1 once more and tell me its status.")
    await chat.until("the kiko.midrun entry", () => !!chat.midrun(side.op), 45_000)
    facts.route = chat.midrun(side.op)!.data?.route
    const abort = await client.rpc<{ aborted: boolean }>("chat.abort", { sessionId: chat.threadId })
    facts.aborted = abort.aborted
    const countAtStop = chat.entries.length
    await chat.until("the run to end after Stop", () => chat.live?.run === undefined, 30_000)
    await sleep(15_000)
    const after = chat.entries.slice(countAtStop)
    facts.entriesAfterStop = after.map((e) => e.kind)
    assert(chat.live?.run === undefined, `a run started after Stop: ${JSON.stringify(chat.live?.run)}`)
    assert(!after.some((e) => e.kind === "kiko.midrun.steer"), "the handoff was steered in after Stop (zombie)")
    return chat
  })

  await scenario("rapid", async (facts) => {
    const chat = await busyChat(client, "rapid")
    const runFirst = chat.live!.run!.first
    const a = await sendSide(chat, "How long has this been running?")
    const b = await sendSide(chat, "And which URL are you fetching?")
    await chat.until("both kiko.midrun entries", () => !!chat.midrun(a.op) && !!chat.midrun(b.op), 60_000)
    facts.replies = [chat.midrun(a.op)!.data?.reply, chat.midrun(b.op)!.data?.reply]
    assert(chat.live?.run?.first === runFirst || chat.live?.run === undefined, "the run was replaced")
    // A replayed send (same operationId) must not answer twice.
    const replay = await client.rpc<{ accepted?: boolean }>("chat.send", { sessionId: chat.threadId, text: "How long has this been running?", operationId: a.op })
    facts.replayAccepted = replay.accepted
    await sleep(3_000)
    assert(chat.entries.filter((e) => e.kind === "kiko.midrun" && e.data?.operationId === a.op).length === 1, "a replayed send answered twice")
    await chat.until("the run to finish", () => chat.live?.run === undefined, 150_000)
    return chat
  })

  await scenario("idle", async (facts) => {
    const threadId = chatId()
    await client.rpc("session.create", { threadId, title: "midrun idle" })
    const chat = new Chat(client, threadId)
    chat.start()
    await chat.until("snapshot", () => chat.events.length > 0, 15_000)
    const receipt = await client.rpc<{ mode?: string }>("chat.send", { sessionId: threadId, text: "Reply with exactly: HELLO", operationId: opId(), ...(MODEL ? { model: MODEL } : {}) })
    facts.mode = receipt.mode ?? null
    assert(receipt.mode === undefined, "an idle send took the side path")
    await chat.until("the answer", () => chat.live?.run === undefined && /HELLO/i.test(chat.finalText()), 90_000)
    assert(!chat.entries.some((e) => e.kind === "kiko.midrun"), "an idle send produced a side exchange")
    return chat
  })
}

const backend = target ? undefined : serve()
try {
  await healthy()
  const client = new Client()
  await client.open()
  const listed = JSON.stringify(await client.rpc("models.list", {}, 60_000).catch((e) => String(e)))
  MODEL = MODEL_PRIORITY.find((id) => listed.includes(id.split("/")[1]!))
  console.log(`in-app model: ${MODEL ?? "(backend default)"}`)
  writeFileSync(join(out, "model.json"), JSON.stringify({ chosen: MODEL ?? null, priority: MODEL_PRIORITY }))
  await main(client)
  client.close()
} finally {
  if (backend?.pid) process.kill(-backend.pid, "SIGTERM")
  writeFileSync(join(out, "results.json"), JSON.stringify({ origin: ORIGIN, results }, null, 2))
  console.log(`evidence: ${out}`)
}
const failed = results.filter((r) => !r.ok)
console.log(`${results.length - failed.length}/${results.length} scenarios passed`)
process.exit(failed.length === 0 && results.length > 0 ? 0 : 1)
