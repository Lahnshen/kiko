/**
 * Mid-run side replies, end to end on a real backend and a real model: a message sent while a run works is answered
 * beside it, the run keeps going, additions reach the run, Stop leaves nothing behind, and a reload shows the exchange.
 *
 *   OPENCODE_API_KEY=... bun scripts/verify-midrun.ts                       # spawns wrangler dev locally
 *   bun scripts/verify-midrun.ts --target https://<worker> --key <access>  # drives a deployed backend
 *   flags: --only answer,handoff,stop,reload,rapid,idle,edge-answer,edge-handoff,edge-stop   --out <dir>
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
const only = new Set((flag("only") ?? "answer,handoff,stop,reload,rapid,idle,edge-answer,edge-handoff,edge-stop").split(","))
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
type SseFrame = { at: number; event?: string; data: unknown; raw: string }
type EdgeStream = {
  startedAt: number
  status: number
  headers: Record<string, string>
  frames: SseFrame[]
  firstHopAt?: number
  endedAt?: number
  readError?: string
  done: Promise<void>
  stopped: Promise<void>
  waitFirstHopOr: (ms: number) => Promise<boolean>
}
type Snapshot = { entries: Entry[]; live: Live }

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
  edge?: EdgeStream
  constructor(
    readonly client: Client,
    readonly threadId: string,
  ) {
    // oxlint-disable-next-line typescript/no-this-alias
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
    if (this.edge) {
      const { startedAt, status, headers, frames, firstHopAt, endedAt, readError } = this.edge
      writeFileSync(join(out, `${name}.sse.json`), JSON.stringify({ startedAt, status, headers, frames, firstHopAt, endedAt, readError }, null, 1))
    }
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

const frameType = (frame: SseFrame): string | undefined => {
  if (frame.event) return frame.event
  if (typeof frame.data === "object" && frame.data !== null) {
    const type = (frame.data as { type?: unknown }).type
    if (typeof type === "string") return type
  }
  return undefined
}

/** Starts the edge turn for LONG_TASK via the same POST /api/chat/stream route the web app uses, reading SSE in the background. */
async function startEdgeStream(threadId: string, text: string): Promise<EdgeStream> {
  const startedAt = Date.now()
  const response = await fetch(`${ORIGIN.replace(/\/+$/, "")}/api/chat/stream`, {
    method: "POST",
    headers: {
      accept: "text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${KEY}`,
    },
    body: JSON.stringify({
      text,
      sessionId: threadId,
      clientOpId: opId(),
      ...(MODEL ? { model: MODEL } : {}),
    }),
  })
  const edgeHeader = response.headers.get("x-kiko-edge-stream")?.trim().toLowerCase()
  if (response.status === 501 && edgeHeader === "fallback") {
    throw new Error("edge stream unavailable: POST /api/chat/stream answered 501 with x-kiko-edge-stream: fallback")
  }
  if (edgeHeader === "fallback") {
    throw new Error(`edge stream fell back: POST /api/chat/stream answered ${response.status} with x-kiko-edge-stream: fallback`)
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    throw new Error(`edge stream failed: HTTP ${response.status} ${body.slice(0, 200)}`)
  }
  const contentType = response.headers.get("content-type") ?? ""
  if (!contentType.toLowerCase().includes("text/event-stream")) {
    const body = await response.text().catch(() => "")
    throw new Error(`edge stream was not an event stream (content-type ${contentType || "missing"}): ${body.slice(0, 200)}`)
  }
  if (!response.body) throw new Error("edge stream response has no body")
  const headers: Record<string, string> = {}
  response.headers.forEach((value, key) => {
    headers[key] = value
  })
  const frames: SseFrame[] = []
  let resolveStopped!: () => void
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve
  })
  let resolveHop!: () => void
  const hopOrEnd = new Promise<void>((resolve) => {
    resolveHop = resolve
  })
  const stream: EdgeStream = {
    startedAt,
    status: response.status,
    headers,
    frames,
    done: Promise.resolve(),
    stopped,
    waitFirstHopOr: (ms) =>
      stream.firstHopAt !== undefined
        ? Promise.resolve(true)
        : Promise.race([hopOrEnd.then(() => stream.firstHopAt !== undefined), sleep(ms).then(() => false)]),
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let lineBuffer = ""
  let eventName: string | null = null
  let dataLines: string[] = []
  const dispatch = () => {
    const name = eventName ?? undefined
    eventName = null
    if (dataLines.length === 0) return
    const raw = dataLines.join("\n")
    dataLines = []
    if (!raw) return
    let data: unknown = raw
    try {
      data = JSON.parse(raw)
    } catch {
      // keep raw
    }
    const frame: SseFrame = { at: Date.now(), ...(name ? { event: name } : {}), data, raw }
    frames.push(frame)
    const type = frameType(frame)
    if (type === "edge_hop" && stream.firstHopAt === undefined) {
      stream.firstHopAt = frame.at
      resolveHop()
    }
    if (type === "edge_stopped") resolveStopped()
  }
  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    if (line === "") dispatch()
    else if (line.startsWith(":")) return
    else if (line.startsWith("event:")) eventName = line.slice(6).trim()
    else if (line.startsWith("data:")) dataLines.push(line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5))
    else if (line === "data") dataLines.push("")
  }
  const ingest = (textChunk: string) => {
    let start = 0
    while (start < textChunk.length) {
      const nl = textChunk.indexOf("\n", start)
      if (nl === -1) {
        lineBuffer += textChunk.slice(start)
        break
      }
      const segment = textChunk.slice(start, nl)
      const line = lineBuffer ? lineBuffer + segment : segment
      lineBuffer = ""
      processLine(line)
      start = nl + 1
    }
  }
  stream.done = (async () => {
    try {
      for (;;) {
        const step = await reader.read()
        if (step.done) break
        if (step.value) ingest(decoder.decode(step.value, { stream: true }))
      }
      const tail = decoder.decode()
      if (tail) ingest(tail)
      if (lineBuffer) {
        processLine(lineBuffer)
        lineBuffer = ""
      }
      dispatch()
    } catch (error) {
      stream.readError = error instanceof Error ? error.message : String(error)
    } finally {
      stream.endedAt = Date.now()
      resolveHop()
      reader.releaseLock()
    }
  })()
  return stream
}

async function readSnapshot(threadId: string): Promise<Snapshot> {
  const fresh = new Client()
  await fresh.open()
  try {
    return await new Promise<Snapshot>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for chat snapshot")), 15_000)
      fresh.subscribe("chat.subscribe", { sessionId: threadId }, (raw) => {
        const event = raw as { type?: string; entries?: Entry[]; live?: Live }
        if (event.type !== "snapshot") return
        clearTimeout(timer)
        resolve({ entries: event.entries ?? [], live: event.live ?? null })
      })
    })
  } finally {
    fresh.close()
  }
}

async function waitSnapshot(threadId: string, what: string, test: (snapshot: Snapshot) => boolean, ms: number): Promise<Snapshot> {
  const deadline = Date.now() + ms
  let last: Snapshot = { entries: [], live: null }
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      last = await readSnapshot(threadId)
      lastError = undefined
      if (test(last)) return last
    } catch (error) {
      lastError = error
    }
    await sleep(300)
  }
  throw new Error(
    `timed out after ${ms} ms waiting for ${what}` +
      `${lastError ? ` (${String(lastError)})` : ""} (kinds: ${last.entries.map((entry) => entry.kind).join(",") || "none"})`,
  )
}

async function waitStreamDone(stream: EdgeStream, ms: number) {
  const outcome = await Promise.race([stream.done.then(() => "done" as const), sleep(ms).then(() => "timeout" as const)])
  if (outcome === "timeout") throw new Error(`timed out after ${ms} ms waiting for the edge SSE stream to end`)
  if (stream.readError) throw new Error(`edge SSE stream failed: ${stream.readError}`)
}

const recordEdgeFacts = (stream: EdgeStream, facts: Record<string, unknown>) => {
  facts.firstEdgeHopMs = stream.firstHopAt !== undefined ? stream.firstHopAt - stream.startedAt : null
  facts.streamEndedMs = stream.endedAt !== undefined ? stream.endedAt - stream.startedAt : null
  facts.sseStatus = stream.status
  const counts: Record<string, number> = {}
  for (const frame of stream.frames) {
    const type = frameType(frame) ?? "other"
    counts[type] = (counts[type] ?? 0) + 1
  }
  facts.sseFrames = counts
}

async function edgeChat(client: Client, name: string) {
  const threadId = chatId()
  await client.rpc("session.create", { threadId, title: `midrun ${name}` })
  const chat = new Chat(client, threadId)
  chat.start()
  await chat.until("subscription snapshot", () => chat.events.length > 0, 15_000)
  return chat
}

async function startEdgeLongTask(client: Client, name: string, facts: Record<string, unknown>) {
  const chat = await edgeChat(client, name)
  const stream = await startEdgeStream(chat.threadId, LONG_TASK)
  chat.edge = stream
  const sawHopBeforeSide = await stream.waitFirstHopOr(6_000)
  facts.firstHopBeforeSide = sawHopBeforeSide
  if (!sawHopBeforeSide && stream.endedAt !== undefined) {
    const errorFrame = stream.frames.find((frame) => frameType(frame) === "edge_error")
    throw new Error(`edge stream ended before the first edge_hop${errorFrame ? `: ${JSON.stringify(errorFrame.data)}` : ""}`)
  }
  return { chat, stream }
}

const lastIndexWhere = (entries: Entry[], test: (entry: Entry) => boolean) => {
  for (let i = entries.length - 1; i >= 0; i--) if (test(entries[i]!)) return i
  return -1
}
const isAssistantEntry = (entry: Entry) => (entry.model ?? []).some((message) => message.role === "assistant")
const isToolResultEntry = (entry: Entry) => entry.kind === "pi.tool-result" || (entry.model ?? []).some((message) => message.role === "toolResult")
const sideReplyMsOf = (chat: Chat, op: string, sentAt: number) => {
  const firstAt = chat.side.get(op)?.firstAt
  return firstAt !== undefined ? firstAt - sentAt : null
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

  await scenario("edge-answer", async (facts) => {
    const { chat, stream } = await startEdgeLongTask(client, "edge-answer", facts)
    const side = await sendSide(chat, "how's it going?")
    facts.receiptMode = side.receipt.mode
    assert(side.receipt.mode === "side", `chat.send answered with mode ${side.receipt.mode}, expected side`)
    await waitStreamDone(stream, 180_000)
    recordEdgeFacts(stream, facts)
    const snapshot = await waitSnapshot(
      chat.threadId,
      "the kiko.midrun entry",
      (value) => value.entries.some((entry) => entry.kind === "kiko.midrun" && entry.data?.operationId === side.op),
      60_000,
    )
    chat.entries = [...snapshot.entries]
    const matches = snapshot.entries.filter((entry) => entry.kind === "kiko.midrun" && entry.data?.operationId === side.op)
    assert(matches.length === 1, `expected exactly one kiko.midrun entry for ${side.op}, got ${matches.length}`)
    const entry = matches[0]!
    facts.route = entry.data?.route
    facts.status = entry.data?.status
    facts.reply = entry.data?.reply
    facts.sideReplyMs = sideReplyMsOf(chat, side.op, side.sentAt)
    const reply = entry.data?.reply
    assert(typeof reply === "string" && reply.trim().length > 0, "empty side reply")
    const positions = {
      midrun: snapshot.entries.indexOf(entry),
      firstToolResult: snapshot.entries.findIndex(isToolResultEntry),
      finalAssistant: lastIndexWhere(snapshot.entries, isAssistantEntry),
    }
    facts.positions = positions
    facts.kinds = snapshot.entries.map((item) => item.kind)
    assert(positions.firstToolResult >= 0, "the transcript has no tool-result entry")
    assert(positions.midrun > positions.firstToolResult, `kiko.midrun at ${positions.midrun} is not after the first tool-result at ${positions.firstToolResult}`)
    assert(positions.finalAssistant >= 0 && positions.midrun < positions.finalAssistant, `kiko.midrun at ${positions.midrun} is not before the final assistant at ${positions.finalAssistant}`)
    const final = chat.finalText()
    facts.final = final.slice(0, 300)
    assert(/FINISHED/i.test(final), "the final assistant text does not contain FINISHED")
    return chat
  })

  await scenario("edge-handoff", async (facts) => {
    const { chat, stream } = await startEdgeLongTask(client, "edge-handoff", facts)
    const side = await sendSide(chat, "also end your final reply with the word BANANA")
    facts.receiptMode = side.receipt.mode
    assert(side.receipt.mode === "side", `chat.send answered with mode ${side.receipt.mode}, expected side`)
    await waitStreamDone(stream, 180_000)
    recordEdgeFacts(stream, facts)
    const snapshot = await waitSnapshot(
      chat.threadId,
      "the kiko.midrun entry",
      (value) => value.entries.some((entry) => entry.kind === "kiko.midrun" && entry.data?.operationId === side.op),
      60_000,
    )
    chat.entries = [...snapshot.entries]
    const entry = snapshot.entries.find((item) => item.kind === "kiko.midrun" && item.data?.operationId === side.op)
    assert(entry, `no kiko.midrun entry for ${side.op}`)
    facts.route = entry.data?.route
    facts.reply = entry.data?.reply
    facts.sideReplyMs = sideReplyMsOf(chat, side.op, side.sentAt)
    assert(entry.data?.route === "handoff", `route ${String(entry.data?.route)}, expected handoff`)
    const steer = snapshot.entries.find((item) => item.kind === "kiko.midrun.steer")
    assert(steer, "no kiko.midrun.steer entry")
    facts.steerOperationId = steer.data?.operationId ?? null
    const positions = {
      midrun: snapshot.entries.indexOf(entry),
      steer: snapshot.entries.indexOf(steer),
      firstToolResult: snapshot.entries.findIndex(isToolResultEntry),
      finalAssistant: lastIndexWhere(snapshot.entries, isAssistantEntry),
    }
    facts.positions = positions
    facts.kinds = snapshot.entries.map((item) => item.kind)
    const final = chat.finalText()
    facts.final = final.slice(0, 300)
    assert(/BANANA/.test(final), "the final answer ignored the handed-off addition")
    return chat
  })

  await scenario("edge-stop", async (facts) => {
    const { chat, stream } = await startEdgeLongTask(client, "edge-stop", facts)
    const side = await sendSide(chat, "how's it going?")
    facts.receiptMode = side.receipt.mode
    assert(side.receipt.mode === "side", `chat.send answered with mode ${side.receipt.mode}, expected side`)
    const abort = await client.rpc<{ aborted: boolean }>("chat.abort", { sessionId: chat.threadId })
    facts.aborted = abort.aborted
    facts.sideReplyMs = sideReplyMsOf(chat, side.op, side.sentAt)
    const stopOutcome = await Promise.race([
      stream.done.then(() => "ended" as const),
      stream.stopped.then(() => "edge_stopped" as const),
      sleep(40_000).then(() => "timeout" as const),
    ])
    facts.stopOutcome = stopOutcome
    assert(stopOutcome !== "timeout", "the edge SSE stream neither emitted edge_stopped nor ended within 40 s")
    if (stopOutcome === "edge_stopped") await Promise.race([stream.done, sleep(5_000)])
    recordEdgeFacts(stream, facts)
    const baseline = await waitSnapshot(
      chat.threadId,
      "the stopped edge turn to commit",
      (value) => value.entries.some((entry) => entry.kind === "pi.user"),
      45_000,
    )
    chat.entries = [...baseline.entries]
    const midrun = baseline.entries.find((entry) => entry.kind === "kiko.midrun" && entry.data?.operationId === side.op)
    facts.route = midrun?.data?.route ?? null
    facts.reply = midrun?.data?.reply ?? null
    facts.positions = {
      midrun: midrun ? baseline.entries.indexOf(midrun) : -1,
      kinds: baseline.entries.map((entry) => entry.kind),
    }
    const userEntriesBefore = baseline.entries.filter((entry) => entry.kind === "pi.user").length
    await sleep(10_000)
    const after = await readSnapshot(chat.threadId)
    const userEntriesAfter = after.entries.filter((entry) => entry.kind === "pi.user").length
    facts.userEntriesBefore = userEntriesBefore
    facts.userEntriesAfter = userEntriesAfter
    facts.liveRunAfter = after.live?.run ?? null
    facts.entriesAfterStop = after.entries.map((entry) => entry.kind)
    assert(chat.live?.run === undefined, `a pi run is live after Stop: ${JSON.stringify(chat.live?.run)}`)
    assert(userEntriesAfter === userEntriesBefore, `a new user entry appeared after Stop (${userEntriesBefore} -> ${userEntriesAfter})`)
    assert(after.live?.run === undefined, `a pi run started after Stop: ${JSON.stringify(after.live?.run)}`)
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
