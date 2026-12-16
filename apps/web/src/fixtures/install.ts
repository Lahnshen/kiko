import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as PubSub from "effect/PubSub"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import {
  MAIN_THREAD_ID,
  type AppEvent,
  type AssistantMessage,
  type ChatEvent,
  type EntryRecord,
  type PayloadOf,
  type RequestTag,
  type ResponseOf,
  type SurfaceDocument,
  type SyncDomain,
  newChatId,
} from "@kiko/protocol"
import { mergeOpenUI } from "@kiko/protocol/visual/patch"
import type { ConnectionPhase } from "~/backend/connection-model"
import type { EventOf } from "~/backend/ConnectionSupervisor"
import {
  DESIGN_THREAD_ID,
  fixtureAnswer,
  fixtureEntries,
  fixtureRoutines,
  fixtureServerTasks,
  fixtureStoredFiles,
  fixtureThreads,
  fixtureWorkspaceContents,
  nextEntry,
} from "./data"

type ChatListener = (event: ChatEvent) => void
type StreamingFeed = ReadonlyArray<readonly [delay: number | Promise<void>, end: number]>

/** With window.__kikoFixtureOmit set, snapshots leave tool result bodies out as a bounded C4 window does. */
const omitToolBodies = (entry: EntryRecord): EntryRecord =>
  (window as { __kikoFixtureOmit?: boolean }).__kikoFixtureOmit && entry.model
    ? {
        ...entry,
        model: entry.model.map((message) =>
          message.role === "toolResult" ? { ...message, content: [], body: { omitted: true as const, bytes: 5_000 } } : message,
        ),
      }
    : entry

const fixtureOlder = (): Readonly<Record<string, readonly string[]>> =>
  (window as { __kikoFixtureOlder?: Record<string, readonly string[]> }).__kikoFixtureOlder ?? {}

/** With window.__kikoFixtureLong set, one chat holds `total` entries and serves them as C4 windows and history pages. */
interface LongChat {
  readonly sessionId: string
  readonly total: number
  readonly latencyMs?: number
}
const longChat = (): LongChat | undefined => (window as { __kikoFixtureLong?: LongChat }).__kikoFixtureLong
const LONG_WINDOW = 60
let longEntries: EntryRecord[] | null = null
const longText = (i: number): string => {
  const turn = Math.floor(i / 2) + 1
  if (i % 2 === 0) return i % 6 === 0 ? `Question ${turn}: can you walk me through the next step of the migration, including what could break?` : `Message ${turn}: thanks, keep going.`
  const blocks = [`Answer ${turn}. Here is where things stand and what I would do next.`]
  if (i % 3 === 1) blocks.push("- The schema change is additive, so old readers keep working.\n- The backfill runs in pages of 500 rows.\n- Nothing is deleted until every reader has moved.")
  if (i % 5 === 1) blocks.push("```ts\nexport async function backfill(db: Db, cursor: string | null) {\n  const rows = await db.page({ after: cursor, limit: 500 })\n  for (const row of rows) await db.write(migrate(row))\n  return rows.at(-1)?.id ?? null\n}\n```")
  if (i % 7 === 1) blocks.push("| Step | Owner | Status |\n| --- | --- | --- |\n| Expand | API | done |\n| Backfill | Worker | running |\n| Contract | API | waiting |")
  if (i % 4 === 3) blocks.push("Long answer follows. ".repeat(40).trim())
  blocks.push(`That covers turn ${turn}.`)
  return blocks.join("\n\n")
}
const longHistory = (spec: LongChat): EntryRecord[] =>
  (longEntries ??= Array.from({ length: spec.total }, (_, i) =>
    nextEntry(i % 2 === 0 ? "user" : "assistant", longText(i), Date.now() - (spec.total - i) * 60_000),
  ))

/** The fake backend behind fixture mode (VITE_FIXTURES=1); `fixtures/connection.ts` serves it as ConnectionSupervisor. */
class FixtureRpcTransport {
  readonly phase: SubscriptionRef.SubscriptionRef<ConnectionPhase> = Effect.runSync(
    SubscriptionRef.make<ConnectionPhase>({ _tag: "Connected", generation: 1 }),
  )
  readonly appEvents: PubSub.PubSub<AppEvent> = Effect.runSync(PubSub.unbounded<AppEvent>())
  private readonly chats = new Map<string, Set<ChatListener>>()
  private readonly seq = new Map<string, number>()
  private version = 1

  async call<Tag extends RequestTag>(tag: Tag, payload: PayloadOf<Tag>): Promise<ResponseOf<Tag>> {
    const answer = (value: unknown) => value as ResponseOf<Tag>
    // A test holds a request back to see what loads in its place: window.__kikoFixtureDelay = { "routine.list": 5000 }.
    const delay = (window as { __kikoFixtureDelay?: Partial<Record<string, number>> }).__kikoFixtureDelay?.[tag]
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
    switch (tag) {
      case "session.list":
        return answer({ threads: [...fixtureThreads], olderSettled: null })
      case "chat.history": {
        // Older history the snapshot left out (C4), seeded by a test through window.__kikoFixtureOlder.
        const { sessionId, before, limit } = payload as unknown as PayloadOf<"chat.history">
        const long = longChat()
        if (long && sessionId === long.sessionId) {
          const all = longHistory(long)
          const end = all.findIndex((entry) => entry.id === before)
          const start = Math.max(0, end - (limit ?? LONG_WINDOW))
          await new Promise((resolve) => setTimeout(resolve, long.latencyMs ?? 0))
          return answer({ entries: all.slice(start, end), hasOlder: start > 0, oldestCursor: all[start]?.id ?? null })
        }
        return answer({ entries: (fixtureOlder()[sessionId] ?? []).map((text) => nextEntry("user", text)), hasOlder: false, oldestCursor: null })
      }
      case "chat.toolOutput": {
        const { sessionId, entryId } = payload as unknown as PayloadOf<"chat.toolOutput">
        const entry = (fixtureEntries[sessionId] ?? []).find((each) => each.id === entryId)
        if (!entry) throw new Error(`no fixture entry ${entryId}`)
        return answer({ entry, body: [] })
      }
      case "session.messages":
        return answer([...(fixtureEntries[(payload as { sessionId?: string }).sessionId ?? ""] ?? [])])
      case "session.create": {
        const { title, threadId } = payload as { title?: string; threadId?: string }
        const id = threadId ?? newChatId()
        const cleanTitle = title?.trim() || "New chat"
        if (!fixtureThreads.some((t) => t.id === id)) {
          fixtureThreads.push({
            id,
            title: cleanTitle,
            preview: "",
            messageCount: 0,
            updatedAt: Date.now(),
            busy: false,
            needs: null,
            needsKind: null,
            meta: {
              title: cleanTitle,
              titleSource: "user",
              icon: null,
              tone: null,
              readAt: 0,
              pinned: false,
              pinnedAt: null,
              archived: false,
              settledAt: null,
              unread: false,
              folder: null,
              snoozedUntil: null,
            },
          })
        }
        return answer({ id })
      }
      case "chat.send": {
        const { sessionId, text } = payload as { sessionId?: string; text?: string }
        if (sessionId && text) {
          const entry = nextEntry("user", text)
          this.push(sessionId, [entry], { run: { taskId: `fx-run-${Date.now()}`, turns: 1 } })
          setTimeout(() => {
            this.push(sessionId, [nextEntry("assistant", fixtureAnswer(text))], null)
          }, 350)
          return answer({ accepted: true, entryId: entry.id })
        }
        return answer({ accepted: true })
      }
      case "chat.abort":
        return answer({ aborted: true })
      case "subagent.list":
        return answer({ subagents: [], parent: null })
      case "session.search":
      case "session.settled":
        return answer({ threads: [] })
      case "owner.get":
        return answer({ email: "keyur@kiko.app", name: "Owner" })
      case "task.list":
        return answer({ tasks: [...fixtureServerTasks] })
      case "task.decide": {
        const { taskId, status } = payload as unknown as { taskId: string; status: string }
        const found = fixtureServerTasks.find((t) => t.id === taskId)
        if (found) found.status = status
        return answer({ ok: true })
      }
      case "routine.list":
        return answer([...fixtureRoutines])
      case "routine.upsert": {
        const { routine } = payload as unknown as {
          routine: {
            id?: string
            name: string
            schedule: string
            scheduleType?: "cron" | "interval" | "delayed" | "daily" | "rrule"
            prompt: string
            enabled?: boolean
            channelId?: string | null
          }
        }
        const id = routine.id ?? `r-${Date.now()}`
        const idx = fixtureRoutines.findIndex((r) => r.id === id)
        const next = {
          id,
          name: routine.name,
          schedule: routine.schedule,
          scheduleType: routine.scheduleType ?? ("cron" as const),
          prompt: routine.prompt,
          enabled: routine.enabled !== false,
          channelId: routine.channelId ?? null,
          nextRunAt: Date.now() + 3_600_000,
        }
        if (idx >= 0) fixtureRoutines[idx] = next
        else fixtureRoutines.push(next)
        return answer({ routine: next })
      }
      case "routine.delete": {
        const { routineId } = payload as unknown as { routineId: string }
        const idx = fixtureRoutines.findIndex((r) => r.id === routineId)
        if (idx >= 0) fixtureRoutines.splice(idx, 1)
        return answer({ deleted: true })
      }
      case "deliverable.list":
        return answer({ deliverables: [] })
      case "file.list":
        return answer([...fixtureStoredFiles])
      case "workspace.list":
        return answer({
          files: Array.from(fixtureWorkspaceContents.entries()).map(([path, entry]) => ({
            path,
            size: entry.content.length,
            updatedAt: entry.updatedAt,
          })),
        })
      case "workspace.read": {
        const { path } = payload as unknown as { path: string }
        const entry = fixtureWorkspaceContents.get(path)
        return answer({
          path,
          content: entry?.content ?? null,
          size: entry?.content.length ?? 0,
          updatedAt: entry?.updatedAt ?? 0,
          revisions: [],
        })
      }
      case "workspace.write": {
        const { path, content } = payload as unknown as { path: string; content: string }
        const updatedAt = Date.now()
        fixtureWorkspaceContents.set(path, { content, updatedAt })
        return answer({ path, size: content.length, updatedAt })
      }
      case "workspace.delete": {
        const { path } = payload as unknown as { path: string }
        return answer({ deleted: fixtureWorkspaceContents.delete(path) })
      }
      case "workspace.search":
        return answer({ hits: [] })
      case "skill.list":
        return answer([
          { name: "schedule", description: "Create or update a recurring schedule" },
          { name: "summarize", description: "Summarize recent channel activity" },
        ])
      case "thread.update": {
        const { threadId, ...meta } = payload as unknown as PayloadOf<"thread.update">
        const row = fixtureThreads.find((thread) => thread.id === threadId)
        if (row) Object.assign(row.meta, meta)
        return answer({ threadId, meta: row?.meta ?? null })
      }
      case "ask.answer":
        return answer({ answered: true })
      case "thread.delete": {
        const { threadId } = payload as unknown as { threadId: string }
        const idx = fixtureThreads.findIndex((t) => t.id === threadId)
        if (idx >= 0) fixtureThreads.splice(idx, 1)
        return answer({ deleted: true })
      }
      case "thread.deleteMany": {
        const { threadIds } = payload as unknown as { threadIds: readonly string[] }
        const deleted: string[] = []
        const missing: string[] = []
        for (const id of threadIds) {
          const idx = fixtureThreads.findIndex((t) => t.id === id)
          if (idx >= 0) {
            fixtureThreads.splice(idx, 1)
            deleted.push(id)
          } else {
            missing.push(id)
          }
        }
        return answer({ deleted, missing })
      }
      case "channel.subscriptions.set":
        return answer({ subscription: { ...(payload as Record<string, unknown>) } })
      case "channel.subscriptions.list":
        return answer({ subscriptions: [] })
      case "channel.inbox.list":
        return answer({ items: [] })
      case "thread.read":
        return answer({ ok: true })
      default:
        return answer({})
    }
  }

  subscribe<Tag extends RequestTag>(
    _key: string,
    tag: Tag,
    payload: PayloadOf<Tag> | (() => PayloadOf<Tag>),
    onEvent: (event: EventOf<Tag>) => void,
  ): () => void {
    if (tag === "events.subscribe") {
      const fiber = Effect.runFork(
        Stream.fromPubSub(this.appEvents).pipe(
          Stream.runForEach((event) => Effect.sync(() => onEvent(event as EventOf<Tag>))),
        ),
      )
      return () => void Effect.runFork(Fiber.interrupt(fiber))
    }
    if (tag !== "chat.subscribe") return () => undefined
    const read =
      typeof payload === "function"
        ? (payload as () => PayloadOf<"chat.subscribe">)()
        : (payload as PayloadOf<"chat.subscribe">)
    const id = read.sessionId ?? ""
    const listener: ChatListener = (event) => onEvent(event as EventOf<Tag>)
    const listeners = this.chats.get(id) ?? new Set<ChatListener>()
    listeners.add(listener)
    this.chats.set(id, listeners)
    const seq = this.seq.get(id) ?? 1
    this.seq.set(id, seq)
    const long = longChat()
    const longWindow = long && id === long.sessionId ? longHistory(long).slice(-LONG_WINDOW) : null
    queueMicrotask(() => {
      listener({
        type: "snapshot",
        streamId: `fixture-${id}`,
        seq,
        entries: longWindow ?? (fixtureEntries[id] ?? []).map(omitToolBodies),
        live: null,
        streaming: null,
        rev: 0,
        steps: [],
        queued: [],
        placed: [],
        ...(longWindow && long && long.total > LONG_WINDOW
          ? { window: { hasOlder: true, oldestCursor: longWindow[0]?.id ?? null } }
          : (fixtureOlder()[id] ?? []).length > 0
            ? { window: { hasOlder: true, oldestCursor: "fixture-older" } }
            : {}),
      })
      listener({ type: "synced", seq })
    })
    return () => void listeners.delete(listener)
  }

  push(
    id: string,
    entries: EntryRecord[],
    live: Extract<ChatEvent, { type: "update" }>["live"],
  ): void {
    const seq = (this.seq.get(id) ?? 1) + 1
    this.seq.set(id, seq)
    for (const entry of entries) (fixtureEntries[id] ??= []).push(entry)
    const event: ChatEvent = { type: "update", seq, entries, live }
    for (const listener of this.chats.get(id) ?? []) listener(event)
  }

  emitChatEvent(id: string, event: ChatEvent): void {
    for (const listener of this.chats.get(id) ?? []) listener(event)
  }

  emitStreaming(id: string, message: AssistantMessage, rev: number): void {
    const seq = this.seq.get(id) ?? 1
    this.emitChatEvent(id, { type: "streaming", seq, message, rev })
  }

  emitDomainChanged(
    domain: SyncDomain,
    action: "upsert" | "delete" | "refresh" = "upsert",
    id?: string,
  ): void {
    const version = ++this.version
    Effect.runSync(
      PubSub.publish(this.appEvents, {
        seq: version,
        event: "domain.changed",
        payload: {
          domain,
          action,
          ...(id ? { id } : {}),
          version,
        },
      }),
    )
  }

  emitSurfaceUpdated(surface: SurfaceDocument): void {
    const version = ++this.version
    Effect.runSync(
      PubSub.publish(this.appEvents, {
        seq: version,
        event: "surface.updated",
        payload: surface,
      }),
    )
  }

  /**
   * Each step waits for a delay in milliseconds or a test signal before sending the next prefix.
   * A signal lets browser tests inspect a stalled reply without changing the animation clock.
   */
  async emitStreamingFeed(sessionId: string, fullText: string, feed: StreamingFeed): Promise<{ readonly deltas: number }> {
    const startSeq = (this.seq.get(sessionId) ?? 1) + 1
    this.seq.set(sessionId, startSeq)
    this.emitChatEvent(sessionId, { type: "update", seq: startSeq, entries: [], live: { run: { taskId: `fx-feed-${Date.now()}`, turns: 1 } } })
    const msgTimestamp = Date.now()
    let rev = 0
    for (const [delay, end] of feed) {
      if (typeof delay === "number") await new Promise((resolve) => setTimeout(resolve, delay))
      else await delay
      rev += 1
      this.emitChatEvent(sessionId, {
        type: "streaming",
        seq: startSeq,
        message: { role: "assistant", stopReason: "stop", timestamp: msgTimestamp, content: [{ type: "text", text: fullText.slice(0, end) }] },
        rev,
      })
    }
    this.push(sessionId, [nextEntry("assistant", fullText, msgTimestamp)], null)
    return { deltas: rev }
  }

  /** Streams a mock assistant reply at ~60Hz for automated fog & isolation verification. */
  async emitStreamingTurn(
    sessionId: string,
    fullText: string,
    chunks = 60,
    intervalMs = 16,
  ): Promise<{ readonly deltas: number }> {
    const startSeq = (this.seq.get(sessionId) ?? 1) + 1
    this.seq.set(sessionId, startSeq)
    const runLive = { run: { taskId: `fx-stream-${Date.now()}`, turns: 1 } }
    this.emitChatEvent(sessionId, {
      type: "update",
      seq: startSeq,
      entries: [],
      live: runLive,
    })

    const stepSize = Math.max(1, Math.ceil(fullText.length / chunks))
    const msgTimestamp = Date.now()
    let rev = 0
    let pos = 0
    while (pos < fullText.length) {
      pos = Math.min(fullText.length, pos + stepSize)
      rev += 1
      this.emitChatEvent(sessionId, {
        type: "streaming",
        seq: startSeq,
        message: {
          role: "assistant",
          stopReason: "stop",
          timestamp: msgTimestamp,
          content: [{ type: "text", text: fullText.slice(0, pos) }],
        },
        rev,
      })
      await new Promise((r) => setTimeout(r, intervalMs))
    }

    this.push(sessionId, [nextEntry("assistant", fullText)], null)
    return { deltas: rev }
  }

  emitRawAppEvent(event: AppEvent["event"], payload: unknown): void {
    const seq = ++this.version
    Effect.runSync(PubSub.publish(this.appEvents, { seq, event, payload } as AppEvent))
  }
}

export interface LiveVisualPatchPayload {
  readonly title?: string
  readonly status?: "open" | "closed"
  readonly code?: string
  readonly patch?: string
  readonly state?: Record<string, unknown>
}

export interface KikoVerifyHandle {
  emitStreamingFeed: (sessionId: string, fullText: string, feed: StreamingFeed) => Promise<{ readonly deltas: number }>
  emitStreamingTurn: (
    sessionId: string,
    fullText: string,
    chunks?: number,
    intervalMs?: number,
  ) => Promise<{ readonly deltas: number }>
  injectMentionMessage: (sessionId: string) => void
  injectWorkLogTurn: (sessionId: string) => void
  injectFastReasoningTurn: (sessionId: string, reasoning: string, reply: string) => void
  startMidTurnWork: (sessionId: string) => void
  finishMidTurnWork: (sessionId: string, reply?: string) => void
  injectPendingQuestion: (sessionId: string) => void
  injectPendingApproval: (sessionId: string) => void
  injectPendingSecret: (sessionId: string) => void
  injectQuotedReplyMessage: (sessionId: string, targetRef: string, quoteText: string, body: string) => void
  injectLiveVisual: (sessionId: string) => string
  patchLiveVisual: (id: string, patch: LiveVisualPatchPayload) => void
  mutateWorkspaceFile: (path: string, content: string) => void
  addFixtureTask: (title: string) => void
  addFixtureSchedule: (name: string) => void
  addFixtureFile: (name: string) => void
  addFixtureChannel: (title: string) => string
  injectGroupedApprovals: (sessionId: string, titles?: readonly string[]) => void
  injectChannelInboxPush: (fromTitle: string, text: string, kind?: "reply" | "mention" | "failure" | "subscription") => void
}

let transportInstance: FixtureRpcTransport | undefined
export const fixtureTransport = (): FixtureRpcTransport => (transportInstance ??= new FixtureRpcTransport())

export function installFixtures(): void {
  const transport = fixtureTransport()

  if (typeof window !== "undefined") {
    // Boundary: fixture builds fake the network itself, so this stands in for the browser's fetch under HttpClient.
    const realFetch = window.fetch.bind(window)
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url
      const path = new URL(url, location.origin).pathname
      if (path === "/api/sessions") {
        return Promise.resolve(
          new Response(JSON.stringify({ threads: fixtureThreads, olderSettled: null }), {
            headers: { "content-type": "application/json" },
          }),
        )
      }
      if (path === "/api/skills") {
        return Promise.resolve(
          new Response(JSON.stringify({ skills: [] }), {
            headers: { "content-type": "application/json" },
          }),
        )
      }
      if (path === "/api/status") {
        return Promise.resolve(
          new Response(JSON.stringify({}), {
            headers: { "content-type": "application/json" },
          }),
        )
      }
      const method = (init?.method ?? "GET").toUpperCase()
      if (path.startsWith("/api/files/") && !path.startsWith("/api/files/fx-upload-") && (method === "GET" || method === "HEAD")) {
        return Promise.resolve(
          new Response("# Fixture File Preview\n\nServed from local fixture mode.\n", {
            headers: { "content-type": "text/plain" },
          }),
        )
      }
      return realFetch(input, init)
    }) as typeof fetch

    const resolveSessionId = (id: string) =>
      id === "main" ? MAIN_THREAD_ID : id === "design" ? DESIGN_THREAD_ID : id
    const liveVisuals = new Map<string, SurfaceDocument>()
    let verifySeq = 0

    const verifyHandle: KikoVerifyHandle = {
      emitStreamingFeed: (sessionId, fullText, feed) => transport.emitStreamingFeed(resolveSessionId(sessionId), fullText, feed),
      emitStreamingTurn: (sessionId, fullText, chunks = 60, intervalMs = 16) =>
        transport.emitStreamingTurn(resolveSessionId(sessionId), fullText, chunks, intervalMs),
      injectMentionMessage: (sessionId) => {
        transport.push(
          resolveSessionId(sessionId),
          [
            nextEntry(
              "assistant",
              `Verified \`lookupCell\` bindings across @file:f-brief and #channel:${DESIGN_THREAD_ID} with /schedule enabled.`,
            ),
          ],
          null,
        )
      },
      startMidTurnWork: (sessionId) => {
        const sid = resolveSessionId(sessionId)
        const seq = ++verifySeq
        const t0 = Date.now()
        const call1 = `fx-mid-call-1-${seq}`
        const call2 = `fx-mid-call-2-${seq}`
        transport.push(
          sid,
          [
            {
              id: `fx-mid-user-${seq}`,
              kind: "message",
              model: [
                {
                  role: "user",
                  content: "please visualise maybe heatmap",
                  timestamp: t0,
                },
              ],
            },
            {
              id: `fx-mid-asst-${seq}`,
              kind: "message",
              model: [
                {
                  role: "assistant",
                  stopReason: "toolUse",
                  timestamp: t0 + 1200,
                  content: [
                    {
                      type: "toolCall",
                      id: call1,
                      name: "codemode",
                      arguments: {
                        code: "const raw = await read('/workspace/.scratch/http-01d1b7a96c92.txt')",
                      },
                    },
                    {
                      type: "toolCall",
                      id: call2,
                      name: "read",
                      arguments: { path: "/workspace/.scratch/http-01d1b7a96c92.txt" },
                    },
                  ],
                },
                {
                  role: "toolResult",
                  toolCallId: call1,
                  toolName: "codemode",
                  content: [{ type: "text", text: "parsed 144 cells" }],
                  isError: false,
                  timestamp: t0 + 2000,
                },
                {
                  role: "toolResult",
                  toolCallId: call2,
                  toolName: "read",
                  content: [{ type: "text", text: "matrix loaded" }],
                  isError: false,
                  timestamp: t0 + 2600,
                },
              ],
            },
          ],
          {
            run: { taskId: `fx-mid-run-${seq}`, turns: 2 },
            generation: { attempt: 1 },
          },
        )
        transport.emitStreaming(
          sid,
          {
            role: "assistant",
            stopReason: "stop",
            timestamp: t0 + 2900,
            content: [
              {
                type: "thinking",
                thinking:
                  "The data is at /workspace/.scratch/http-01d1b7a96c92.txt. Let me parse it with codemode and build the heatmap.",
              },
            ],
          },
          1,
        )
      },
      finishMidTurnWork: (sessionId, reply = "Here is the interactive heatmap based on the parsed dataset.") => {
        const sid = resolveSessionId(sessionId)
        const tEnd = Date.now()
        transport.push(
          sid,
          [
            {
              id: `fx-mid-final-${tEnd}`,
              kind: "message",
              model: [
                {
                  role: "assistant",
                  stopReason: "stop",
                  timestamp: tEnd,
                  content: [{ type: "text", text: reply }],
                },
              ],
            },
          ],
          null,
        )
      },
      injectPendingQuestion: (sessionId) => {
        const sid = resolveSessionId(sessionId)
        const seq = ++verifySeq
        const now = Date.now()
        const callId = `fx-ask-q-${seq}`
        transport.push(
          sid,
          [
            {
              id: `fx-ask-q-entry-${seq}`,
              kind: "message",
              model: [
                {
                  role: "assistant",
                  stopReason: "toolUse",
                  timestamp: now,
                  content: [
                    {
                      type: "toolCall",
                      id: callId,
                      name: "ask_owner",
                      arguments: {
                        kind: "question",
                        header: "Visual layout",
                        question: "Which chart style should I use for the latency breakdown?",
                        options: ["Heatmap grid", "Stacked area"],
                      },
                    },
                  ],
                },
              ],
            },
          ],
          { run: { taskId: `fx-ask-run-${seq}`, turns: 1 } },
        )
      },
      injectPendingApproval: (sessionId) => {
        const sid = resolveSessionId(sessionId)
        const seq = ++verifySeq
        const now = Date.now()
        const callId = `fx-ask-a-${seq}`
        transport.push(
          sid,
          [
            {
              id: `fx-ask-a-entry-${seq}`,
              kind: "message",
              model: [
                {
                  role: "assistant",
                  stopReason: "toolUse",
                  timestamp: now,
                  content: [
                    {
                      type: "toolCall",
                      id: callId,
                      name: "ask_owner",
                      arguments: {
                        kind: "approval",
                        question: "Deploy updated worker bundle to production?",
                        summary: "Runs wrangler deploy for kiko.keyurbodar18.workers.dev",
                      },
                    },
                  ],
                },
              ],
            },
          ],
          { run: { taskId: `fx-appr-run-${seq}`, turns: 1 } },
        )
      },
      injectPendingSecret: (sessionId) => {
        const sid = resolveSessionId(sessionId)
        const seq = ++verifySeq
        const now = Date.now()
        const callId = `fx-secret-${seq}`
        transport.push(
          sid,
          [
            {
              id: `fx-secret-entry-${seq}`,
              kind: "message",
              model: [
                {
                  role: "assistant",
                  stopReason: "toolUse",
                  timestamp: now,
                  content: [
                    {
                      type: "toolCall",
                      id: callId,
                      name: "request_secret",
                      arguments: {
                        name: "LINEAR_API_KEY",
                        purpose: "Read Linear issues and sync priority updates into #engineering.",
                        origin: "https://linear.app/settings/api",
                      },
                    },
                  ],
                },
              ],
            },
          ],
          { run: { taskId: `fx-sec-run-${seq}`, turns: 1 } },
        )
      },
      injectQuotedReplyMessage: (sessionId, targetRef, quoteText, body) => {
        const sid = resolveSessionId(sessionId)
        const now = Date.now()
        const safeExcerpt = quoteText.replace(/[\\[\]]/g, (c) => `\\${c}`)
        transport.push(
          sid,
          [
            {
              id: `fx-quoted-${++verifySeq}`,
              kind: "message",
              model: [
                {
                  role: "user",
                  content: `> [${safeExcerpt}](kiko-quote:${targetRef})\n\n${body}`,
                  timestamp: now,
                },
              ],
            },
          ],
          null,
        )
      },
      injectWorkLogTurn: (sessionId) => {
        const seq = ++verifySeq
        const now = Date.now() + seq * 5000
        transport.push(
          resolveSessionId(sessionId),
          [
            {
              id: `fx-wl-user-${seq}-${now}`,
              kind: "message",
              model: [{ role: "user", content: `Check workspace metrics batch #${seq}.`, timestamp: now - 3000 }],
            },
            {
              id: `fx-wl-${seq}-${now}`,
              kind: "message",
              model: [
                {
                  role: "assistant",
                  stopReason: "toolUse",
                  timestamp: now - 2500,
                  content: [
                    { type: "thinking", thinking: "Inspecting workspace metrics and checking formulas before answering." },
                    { type: "toolCall", id: `tc-read-${seq}-${now}`, name: "read", arguments: { path: "/workspace/channels/main/notes.md" } },
                    { type: "toolCall", id: `tc-bash-${seq}-${now}`, name: "bash", arguments: { command: "bun test" } },
                  ],
                },
                {
                  role: "toolResult",
                  toolCallId: `tc-read-${seq}-${now}`,
                  toolName: "read",
                  isError: false,
                  timestamp: now - 1600,
                  content: [{ type: "text", text: "# Daily Notes\nAll metrics verified." }],
                },
                {
                  role: "toolResult",
                  toolCallId: `tc-bash-${seq}-${now}`,
                  toolName: "bash",
                  isError: false,
                  timestamp: now - 800,
                  content: [{ type: "text", text: "16 pass, 0 fail" }],
                },
                {
                  role: "assistant",
                  stopReason: "stop",
                  timestamp: now,
                  content: [{ type: "text", text: `Checked your notes and ran suite #${seq} — everything is green.` }],
                },
              ],
            },
          ],
          null,
        )
      },
      injectFastReasoningTurn: (sessionId, reasoning, reply) => {
        const seq = ++verifySeq
        const now = Date.now() + seq * 5000
        transport.push(
          resolveSessionId(sessionId),
          [
            {
              id: `fx-fast-user-${seq}-${now}`,
              kind: "message",
              model: [{ role: "user", content: "hi", timestamp: now }],
            },
            {
              id: `fx-fast-reason-${seq}-${now}`,
              kind: "message",
              model: [
                {
                  role: "assistant",
                  stopReason: "stop",
                  timestamp: now + 200,
                  content: [
                    { type: "thinking", thinking: reasoning },
                    { type: "text", text: reply },
                  ],
                },
              ],
            },
          ],
          null,
        )
      },
      injectLiveVisual: (sessionId) => {
        const now = Date.now()
        const id = "vis-live-deploy"
        const code = [
          `root = StatusCard("running", "Global Edge Rollout", "Kiko Production · v0.2.0", 40, "312 PoPs · D3 + Motion", [metrics, pipeline, tabs])`,
          `metrics = Grid([m1, m2, m3], 3, "sm")`,
          `m1 = AnimatedMetric("Throughput", 1420, "", " req/s", "+18.4%", "good", "", [820, 960, 1140, 1290, 1420])`,
          `m2 = AnimatedMetric("p95 Latency", 64, "", " ms", "-12%", "good", "", [88, 79, 72, 68, 64])`,
          `m3 = AnimatedMetric("Availability", 99.94, "", "%", "SLA ok", "neutral")`,
          `pipeline = StepPipeline([{ id: "s1", label: "Build React + D3 bundle", status: "completed", duration: "2.4s" }, { id: "s2", label: "Deploy Canary Workers", status: "running", detail: "128 / 312 PoPs active" }, { id: "s3", label: "Verify edge latency", status: "pending" }])`,
          `$tab = "overview"`,
          `tabs = Tabs([{ id: "overview", label: "Telemetry", badge: "Live" }, { id: "checklist", label: "Verification" }], [tabOverview, tabChecklist], $tab, "overview")`,
          `tabOverview = TabPanel("overview", [areaChart])`,
          `areaChart = AreaChart([{ t: "10:00", p50: 28, p95: 72 }, { t: "10:05", p50: 25, p95: 66 }, { t: "10:10", p50: 24, p95: 64 }, { t: "10:15", p50: 22, p95: 58 }], "t", [{ key: "p50", label: "p50" }, { key: "p95", label: "p95" }], "Edge Latency Trend", "p50 vs p95 across active PoPs", 185)`,
          `tabChecklist = TabPanel("checklist", [checklist])`,
          `checklist = Checklist([{ id: "chk-1", label: "Zero console errors", checked: true }, { id: "chk-2", label: "Granular live patching isolated", checked: true }, { id: "chk-3", label: "Promote to 100% traffic", checked: false }], "Rollout Checks")`,
        ].join("\n")

        const doc: SurfaceDocument = {
          id,
          version: 1,
          title: "Global Edge Rollout",
          openui: code,
          layout: [],
          data: {},
          status: "open",
          updatedAt: now,
        }
        liveVisuals.set(id, doc)
        transport.emitSurfaceUpdated(doc)

        transport.push(
          resolveSessionId(sessionId),
          [
            {
              id: `fx-vis-${now}`,
              kind: "message",
              model: [
                {
                  role: "assistant",
                  stopReason: "toolUse",
                  timestamp: now - 500,
                  content: [
                    {
                      type: "toolCall",
                      id: `tc-vis-${now}`,
                      name: "show_visual",
                      arguments: { id, title: doc.title, code },
                    },
                  ],
                },
                {
                  role: "toolResult",
                  toolCallId: `tc-vis-${now}`,
                  toolName: "show_visual",
                  isError: false,
                  timestamp: now - 200,
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({ ok: true, id, version: 1, status: "open", updatedAt: now }),
                    },
                  ],
                },
                {
                  role: "assistant",
                  stopReason: "stop",
                  timestamp: now,
                  content: [{ type: "text", text: "Tracking the rollout live above." }],
                },
              ],
            },
          ],
          null,
        )
        return id
      },
      patchLiveVisual: (id, patch) => {
        const existing = liveVisuals.get(id)
        if (!existing) return
        let nextOpenUI = existing.openui
        if (typeof patch.code === "string" && patch.code.trim()) {
          nextOpenUI = patch.code.trim()
        } else if (typeof patch.patch === "string" && patch.patch.trim()) {
          nextOpenUI = mergeOpenUI(existing.openui ?? "", patch.patch)
        }
        const updated: SurfaceDocument = {
          ...existing,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(nextOpenUI ? { openui: nextOpenUI } : {}),
          ...(patch.state ? { data: { ...existing.data, ...patch.state } } : {}),
          version: existing.version + 1,
          updatedAt: Date.now(),
        }
        liveVisuals.set(id, updated)
        transport.emitSurfaceUpdated(updated)
      },
      mutateWorkspaceFile: (path, content) => {
        fixtureWorkspaceContents.set(path, { content, updatedAt: Date.now() })
        transport.emitDomainChanged("workspace", "upsert", path)
      },
      addFixtureTask: (title) => {
        const id = `t-live-${Date.now()}`
        fixtureServerTasks.unshift({
          id,
          title,
          status: "to_do",
          summary: "Injected via domain.changed",
          channelId: null,
          updatedAt: Date.now(),
        })
        transport.emitDomainChanged("tasks", "upsert", id)
      },
      addFixtureSchedule: (name) => {
        const id = `r-live-${Date.now()}`
        fixtureRoutines.unshift({
          id,
          name,
          schedule: "0 8 * * *",
          scheduleType: "cron",
          prompt: "Live sync check",
          enabled: true,
          channelId: null,
          nextRunAt: Date.now() + 3_600_000,
        })
        transport.emitDomainChanged("schedules", "upsert", id)
      },
      addFixtureFile: (name) => {
        const id = `f-live-${Date.now()}`
        fixtureStoredFiles.unshift({
          id,
          name,
          mime: "text/markdown",
          size: 420,
          sessionId: null,
          createdAt: Date.now(),
        })
        transport.emitDomainChanged("files", "upsert", id)
      },
      addFixtureChannel: (title) => {
        const id = newChatId()
        fixtureThreads.push({
          id,
          title,
          preview: "",
          messageCount: 0,
          updatedAt: Date.now(),
          busy: false,
          needs: null,
          needsKind: null,
          meta: {
            title,
            titleSource: "user",
            icon: "sparkle",
            tone: "sky",
            readAt: Date.now(),
            pinned: false,
            pinnedAt: null,
            archived: false,
            settledAt: null,
            unread: false,
            folder: null,
            snoozedUntil: null,
          },
        })
        transport.emitDomainChanged("threads", "upsert", id)
        return id
      },
      injectGroupedApprovals: (sessionId, titles = ["Haiku 5.5 Chat 1", "Haiku 5.5 Chat 2", "Chat A", "Chat B"]) => {
        const sid = resolveSessionId(sessionId)
        const seq = ++verifySeq
        const now = Date.now()
        const calls = titles.map((title, i) => ({
          type: "toolCall" as const,
          id: `fx-grp-${seq}-${i}`,
          name: "backend_call",
          arguments: { method: "thread.delete", payload: { threadId: `chat_fx_${seq}_${i}` } },
        }))
        const pendingAsks = titles.map((title, i) => ({
          askId: `ask-fx-${seq}-${i}`,
          callId: `fx-grp-${seq}-${i}`,
          kind: "approval" as const,
          question: `Delete chat "${title}"?`,
          summary: `Permanently delete "${title}" (chat_fx_${seq}_${i})`,
          options: ["Approve", "Deny"],
          method: "thread.delete",
          groupKey: "thread.delete",
          targetLabel: title,
          createdAt: now + i,
          answered: false,
        }))
        transport.emitRawAppEvent("session.needs", {
          sessionId: sid,
          needs: `${titles.length} actions need approval`,
          needsKind: "approval",
          needsCount: titles.length,
          pendingAsks,
        })
        transport.push(
          sid,
          [
            {
              id: `fx-grp-entry-${seq}`,
              kind: "message",
              model: [
                {
                  role: "assistant",
                  stopReason: "toolUse",
                  timestamp: now,
                  content: calls,
                },
              ],
            },
          ],
          { run: { taskId: `fx-grp-run-${seq}`, turns: 1 } },
        )
      },
      injectChannelInboxPush: (fromTitle, text, kind = "reply") => {
        const now = Date.now()
        transport.emitRawAppEvent("channel.inbox", {
          id: `inbox_fx_${now}`,
          targetThreadId: MAIN_THREAD_ID,
          sourceThreadId: DESIGN_THREAD_ID,
          kind,
          correlationId: null,
          payload: {
            fromThreadId: DESIGN_THREAD_ID,
            fromTitle,
            text,
            ...(kind === "failure" ? { failed: true } : {}),
          },
          status: "delivered",
          createdAt: now,
          deliveredAt: now,
        })
      },
    }

    Object.assign(window, { __kikoVerify: verifyHandle })
  }
}
