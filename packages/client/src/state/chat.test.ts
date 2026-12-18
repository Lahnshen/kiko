import { describe, expect, it } from "@effect/vitest"
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"
import { AppEvent, ChatEvent, type AssistantMessage, type EntryRecord, type LiveState, type StepRecord } from "@kiko/protocol"
import { applyLocalEvent, applyServerEvent, initialChatState, isWorking, liveView, partingAnswer, pendingSends, saved, snapshotOf, type ChatState, type LocalEvent } from "./chat"
import { kikoTimelineInput } from "../tock/turnItems"

type Event = ChatEvent | LocalEvent
const isLocal = (event: Event): event is LocalEvent => event.type === "send" || event.type === "acked" || event.type === "failed" || event.type === "missing" || event.type === "dismiss"
const apply = (state: ChatState, event: Event) => (isLocal(event) ? applyLocalEvent(state, event) : applyServerEvent(state, event))
const fold = (events: readonly Event[], from: ChatState = initialChatState) => events.reduce(apply, from)
/** What a person sees of a chat: everything a view derives, which is what the properties compare. */
const view = (state: ChatState) => ({
  seq: state.seq,
  stale: state.stale,
  entries: state.entries.map((entry) => entry.id),
  live: liveView(state),
  parting: partingAnswer(state),
  steps: state.steps,
  pending: pendingSends(state),
  working: isWorking(state, true),
  error: state.error,
})

/** A small seeded generator (mulberry32), so every property run is reproducible from its seed. */
const random = (seed: number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const user = (id: number, text: string): EntryRecord => ({ id: String(id), kind: "pi.user", model: [{ role: "user", content: text, timestamp: id }] })
const answer = (id: number, at: number, text: string): EntryRecord => ({ id: String(id), kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text }], timestamp: at }] })
const streamed = (at: number, text: string): AssistantMessage => ({ role: "assistant", content: [{ type: "text", text }], timestamp: at })

/**
 * A plausible chat stream: a snapshot, then turns. Each turn is a send (local), its ack, the run starting with the user
 * entry placed, streamed text (a full message, then appends), tool steps, sends queued behind it, and the run ending
 * with the answer saved. Server events carry consecutive sequences; streaming events carry the current one.
 */
function script(seed: number): Event[] {
  const next = random(seed)
  const events: Event[] = [{ type: "snapshot", streamId: "s1", seq: 0, entries: [], live: null, streaming: null, rev: 0, steps: [], queued: [], placed: [], window: { hasOlder: false, oldestCursor: null } }]
  let seq = 0
  let id = 0
  let rev = 0
  const turns = 1 + Math.floor(next() * 4)
  for (let turn = 0; turn < turns; turn++) {
    const op = `op-${seed}-${turn}`
    const text = `ask ${turn}`
    events.push({ type: "send", operationId: op, text, at: turn })
    if (next() < 0.5) events.push({ type: "acked", operationId: op })
    const userId = ++id
    const run: LiveState = { run: { taskId: `t${turn}`, turns: 1 }, generation: { attempt: 1 } }
    events.push({ type: "update", seq: ++seq, entries: [user(userId, text)], live: run, placed: [{ operationId: op, entryId: String(userId) }] })
    if (!events.some((event) => event.type === "acked" && event.operationId === op)) events.push({ type: "acked", operationId: op, entryId: String(userId) })
    const at = 1000 + turn
    events.push({ type: "streaming", seq, rev: ++rev, message: streamed(at, "Hel") })
    const appends = Math.floor(next() * 4)
    for (let n = 0; n < appends; n++) events.push({ type: "streaming", seq, rev: ++rev, append: [{ index: 0, text: `lo${n}` }] })
    if (next() < 0.6) {
      const step: StepRecord = { id: `call-${turn}`, kind: "tool", startedAt: turn, status: "running" }
      events.push({ type: "update", seq: ++seq, steps: [step], live: { ...run, tools: [{ callId: step.id, name: "codemode", status: "running" }] } })
      events.push({ type: "streaming", seq, rev: ++rev, outputs: { [step.id]: "line 1" } })
      events.push({ type: "update", seq: ++seq, steps: [{ ...step, status: "done", endedAt: turn + 1 }] })
    }
    if (next() < 0.3) events.push({ type: "update", seq: ++seq, queued: [{ operationId: `q-${turn}`, text: "later" }] })
    events.push({ type: "update", seq: ++seq, entries: [answer(++id, at, "Hello")], live: null, queued: [] })
    events.push({ type: "synced", seq })
  }
  return events
}

const Seed = Schema.Int

describe("applyServerEvent", () => {
  it.prop("applying an event twice is applying it once", [Seed], ([seed]) => {
    const events = script(seed)
    const twice = events.flatMap((event): Event[] => (isLocal(event) && event.type === "send" ? [event] : [event, event]))
    expect(view(fold(twice))).toEqual(view(fold(events)))
  })

  it.prop("an event at or below the projection's sequence is skipped, and a hole marks it stale until a snapshot", [Seed, Seed], ([seed, pick]) => {
    const events = script(seed)
    const logged = events.flatMap((event, index) => (event.type === "update" ? [index] : []))
    const at = logged[Math.abs(pick) % logged.length]!
    const replayed = [...events.slice(0, at + 1), ...events.slice(0, at + 1).filter((event) => event.type === "update"), ...events.slice(at + 1)]
    expect(view(fold(replayed))).toEqual(view(fold(events)))
    const holed = fold(events.filter((_, index) => index !== at))
    expect(holed.stale).toBe(true)
    expect(holed.seq).toBe((events[at] as { seq: number }).seq - 1)
    const healed = applyServerEvent(holed, snapshotOf(fold(events)))
    expect(view(healed)).toEqual(view(fold(events)))
  })

  it.prop("a send's ack commutes with the server's events: any order shows the same chat", [Seed, Seed], ([seed, shuffle]) => {
    const events = script(seed)
    const next = random(shuffle)
    const acks = events.filter((event): event is Extract<LocalEvent, { type: "acked" }> => event.type === "acked")
    const rest = events.filter((event) => event.type !== "acked")
    const moved: Event[] = [...rest]
    for (const ack of acks) {
      const sentAt = moved.findIndex((event) => event.type === "send" && event.operationId === ack.operationId)
      moved.splice(sentAt + 1 + Math.floor(next() * (moved.length - sentAt)), 0, ack)
    }
    expect(view(fold(moved))).toEqual(view(fold(events)))
  })

  it.prop("a snapshot at n, then the events after it, is the stream folded from the start", [Seed, Seed], ([seed, pick]) => {
    const events = script(seed).filter((event) => !isLocal(event))
    const n = 1 + (Math.abs(pick) % events.length)
    const snapshot = snapshotOf(fold(events.slice(0, n)))
    const resumed = fold(events.slice(n), applyServerEvent(initialChatState, Schema.decodeUnknownSync(ChatEvent)(JSON.parse(JSON.stringify(Schema.encodeSync(ChatEvent)(snapshot))))))
    expect(view(resumed)).toEqual(view(fold(events)))
  })
})

describe("the bugs this reducer makes impossible", () => {
  const start: ChatEvent = { type: "snapshot", streamId: "s", seq: 0, entries: [], live: null, streaming: null, rev: 0, steps: [], queued: [], placed: [], window: { hasOlder: false, oldestCursor: null } }

  it("a sent message is drawn once: as a pending bubble until its entry lands, then only by the transcript", () => {
    let state = fold([start, { type: "send", operationId: "op", text: "hey", at: 1 }])
    expect(pendingSends(state)).toEqual([{ id: "op", text: "hey", status: "sending" }])
    state = applyLocalEvent(state, { type: "acked", operationId: "op", entryId: "1" })
    expect(pendingSends(state)).toHaveLength(1)
    state = applyServerEvent(state, { type: "update", seq: 1, entries: [user(1, "hey")], live: { run: { taskId: "t", turns: 1 } } })
    expect(pendingSends(state)).toEqual([])
    expect(state.entries).toHaveLength(1)
  })

  it("Working clears when the run ends, with nothing written beside the chat", () => {
    let state = fold([start, { type: "send", operationId: "op", text: "hey", at: 1 }, { type: "acked", operationId: "op", entryId: "1" }])
    state = applyServerEvent(state, { type: "update", seq: 1, entries: [user(1, "hey")], live: { run: { taskId: "t", turns: 1 }, generation: { attempt: 1 } } })
    expect(isWorking(state, true)).toBe(true)
    state = applyServerEvent(state, { type: "update", seq: 2, entries: [answer(2, 5, "On it.")], live: null })
    expect(isWorking(state, true)).toBe(false)
  })

  it("a send made offline is not work until the server takes it", () => {
    const state = fold([start, { type: "send", operationId: "op", text: "hey", at: 1 }])
    expect(isWorking(state, false)).toBe(false)
    expect(isWorking(state, true)).toBe(true)
  })

  it("an acked send settles from recent entries even if a DO restart lost in-memory placements", () => {
    let state = fold([start, { type: "send", operationId: "op", text: "hey", at: 1 }, { type: "acked", operationId: "op" }])
    expect(pendingSends(state)).toHaveLength(1)
    state = applyServerEvent(state, { type: "snapshot", streamId: "s", seq: 2, entries: [user(1, "hey")], live: null, streaming: null, rev: 0, steps: [], queued: [], placed: [], window: { hasOlder: false, oldestCursor: null } })
    expect(pendingSends(state)).toEqual([])
    expect(isWorking(state, true)).toBe(false)
  })

  it("an acked send folded into the next turn's entry settles when the placement was missed", () => {
    let state = fold([
      start,
      { type: "send", operationId: "op-10", text: "10.x", at: 1 },
      { type: "acked", operationId: "op-10" },
      { type: "send", operationId: "op-11", text: "11.x", at: 2 },
      { type: "acked", operationId: "op-11" },
    ])
    state = applyServerEvent(state, { type: "snapshot", streamId: "s", seq: 3, entries: [user(1, "10.x\n\n11.x")], live: null, streaming: null, rev: 0, steps: [], queued: [], placed: [], window: { hasOlder: false, oldestCursor: null } })
    expect(pendingSends(state)).toEqual([])
  })

  it("a stale error clears automatically when a new run starts", () => {
    let state = fold([start, { type: "update", seq: 1, error: "Temporary failure" }])
    expect(state.error).toBe("Temporary failure")
    state = applyServerEvent(state, { type: "update", seq: 2, live: { run: { taskId: "t", turns: 1 } } })
    expect(state.error).toBeNull()
  })

  it("a streamed answer stays drawn until its entry lands, even when the run's live state cleared first", () => {
    let state = fold([start, { type: "update", seq: 1, entries: [user(1, "hey")], live: { run: { taskId: "t", turns: 1 }, generation: { attempt: 1 } } }])
    state = applyServerEvent(state, { type: "streaming", seq: 1, rev: 1, message: streamed(9, "Hello") })
    expect(liveView(state)?.generation?.message).toEqual(streamed(9, "Hello"))
    state = applyServerEvent(state, { type: "update", seq: 2, live: { run: { taskId: "t", turns: 1 } } })
    expect(partingAnswer(state)).toEqual(streamed(9, "Hello"))
    state = applyServerEvent(state, { type: "update", seq: 3, entries: [answer(2, 9, "Hello")], live: null })
    expect(partingAnswer(state)).toBeNull()
    expect(liveView(state)).toBeNull()
  })

  it("the work log refreshes from every step record the stream carries", () => {
    const step: StepRecord = { id: "call", kind: "tool", startedAt: 1, status: "running" }
    let state = fold([start, { type: "update", seq: 1, steps: [step] }])
    expect(state.steps.call?.status).toBe("running")
    state = applyServerEvent(state, { type: "update", seq: 2, steps: [{ ...step, status: "done", endedAt: 2 }] })
    expect(state.steps.call).toMatchObject({ status: "done", endedAt: 2 })
  })

  it("a step record reaches the work log row the timeline draws", () => {
    const call = (id: string, at: number): EntryRecord => ({
      id: String(at),
      kind: "pi.assistant",
      model: [{ role: "assistant", content: [{ type: "toolCall", id, name: "codemode", arguments: { code: "return 1" } }], timestamp: at }],
    })
    const result = (id: string, at: number): EntryRecord => ({
      id: `${at}-result`,
      kind: "pi.tool",
      model: [{ role: "toolResult", toolCallId: id, toolName: "codemode", content: [{ type: "text", text: "1" }], isError: false, timestamp: at }],
    })
    const step: StepRecord = { id: "call", kind: "tool", startedAt: 1_000, endedAt: 1_250, status: "done" }
    const state = fold([
      start,
      { type: "update", seq: 1, entries: [user(1, "run it"), call("call", 1_010)], live: { run: { taskId: "t", turns: 1 }, tools: [{ callId: "call", name: "codemode", status: "running" }] } },
      { type: "update", seq: 2, steps: [step] },
      { type: "update", seq: 3, entries: [result("call", 1_260)], live: null },
    ])
    expect(state.steps.call).toEqual(step)
    const row = kikoTimelineInput({ threadId: "t", entries: state.entries, live: liveView(state), steps: state.steps, now: 2_000 }).visibleTurnItems.find(({ item }) => item.type === "command_execution")?.item
    expect(row).toMatchObject({ type: "command_execution", status: "completed" })
    if (row?.type !== "command_execution") throw new Error("the timeline read no command row")
    if (row.startedAt === null || row.completedAt === null) throw new Error("the timeline read no step times")
    expect(DateTime.toEpochMillis(row.startedAt)).toBe(step.startedAt)
    expect(DateTime.toEpochMillis(row.completedAt)).toBe(step.endedAt)
  })

  it("a reconnect after the run ended clears Working and leaves one bubble per message", () => {
    let state = fold([
      start,
      { type: "update", seq: 1, entries: [user(1, "hey")], live: { run: { taskId: "t", turns: 1 }, generation: { attempt: 1 } } },
      { type: "streaming", seq: 1, rev: 1, message: streamed(9, "Hello") },
    ])
    expect(isWorking(state, true)).toBe(true)
    const resumed: ChatEvent = { type: "snapshot", streamId: "s", seq: 2, entries: [user(1, "hey"), answer(2, 9, "Hello")], live: null, streaming: null, rev: 0, steps: [], queued: [], placed: [], window: { hasOlder: false, oldestCursor: null } }
    state = applyServerEvent(state, resumed)
    expect(isWorking(state, true)).toBe(false)
    expect(state.entries.map((entry) => entry.id)).toEqual(["1", "2"])
    expect(liveView(state)).toBeNull()
    expect(partingAnswer(state)).toBeNull()
    expect(pendingSends(state)).toEqual([])
  })

  it("a refused send leaves with its reason instead of waiting forever", () => {
    const state = fold([start, { type: "send", operationId: "op", text: "hey", at: 1 }, { type: "failed", operationId: "op", error: "Too long" }])
    expect(pendingSends(state)).toEqual([])
    expect(state.error).toBe("Too long")
    expect(isWorking(state, true)).toBe(false)
  })

  it("does not evict an unsaved streamed answer when an unrelated entry arrives after the run stops", () => {
    let state = fold([start, { type: "update", seq: 1, entries: [user(1, "hey")], live: { run: { taskId: "t", turns: 1 }, generation: { attempt: 1 } } }])
    state = applyServerEvent(state, { type: "streaming", seq: 1, rev: 1, message: streamed(99, "Final reply") })
    // Run stops before assistant entry lands, moving streamed answer into unsaved
    state = applyServerEvent(state, { type: "update", seq: 2, live: null })
    expect(partingAnswer(state)).toEqual(streamed(99, "Final reply"))
    // An unrelated entry (e.g. a follow-up user message or tool result) arrives first: unsaved must stay!
    state = applyServerEvent(state, { type: "update", seq: 3, entries: [user(2, "next")] })
    expect(partingAnswer(state)).toEqual(streamed(99, "Final reply"))
    // Once the matching assistant entry (timestamp 99) lands, unsaved evicts cleanly
    state = applyServerEvent(state, { type: "update", seq: 4, entries: [answer(3, 99, "Final reply")] })
    expect(partingAnswer(state)).toBeNull()
  })

  it("renders streaming answer and thinking even when the initial live run had no generation field", () => {
    const state = fold([
      start,
      { type: "update", seq: 1, entries: [user(1, "hey")], live: { run: { taskId: "t", turns: 0 } } },
      { type: "streaming", seq: 1, rev: 1, message: streamed(9, "Streaming live!") },
    ])
    const view = liveView(state)
    expect(view?.generation?.message?.content).toEqual([{ type: "text", text: "Streaming live!" }])
  })

  it("clears streaming.outputs when a run stops even if streaming.message was already null", () => {
    let state = fold([
      start,
      { type: "update", seq: 1, entries: [user(1, "run")], live: { run: { taskId: "t1", turns: 1 }, tools: [{ callId: "c1", name: "codemode", status: "running" }] } },
      { type: "streaming", seq: 1, rev: 1, outputs: { c1: "partial stdout" } },
    ])
    expect(state.streaming.message).toBeNull()
    expect(state.streaming.outputs).toEqual({ c1: "partial stdout" })
    state = applyServerEvent(state, { type: "update", seq: 2, live: null })
    expect(state.streaming.outputs).toEqual({})
    // Starting a new run must not carry over prior turn tool outputs
    state = applyServerEvent(state, { type: "update", seq: 3, live: { run: { taskId: "t2", turns: 1 }, tools: [{ callId: "c1", name: "codemode", status: "running" }] } })
    expect(liveView(state)?.tools?.[0]?.output).toBeUndefined()
  })

  it("prunes stale unsaved parting answers on new run start, taskId change, or subsequent assistant entry", () => {
    // Case 1: new run starts after idle
    let state = fold([
      start,
      { type: "update", seq: 1, entries: [user(1, "hi")], live: { run: { taskId: "t1", turns: 1 }, generation: { attempt: 1 } } },
      { type: "streaming", seq: 1, rev: 1, message: streamed(99, "Ghost reply") },
      { type: "update", seq: 2, live: null },
    ])
    expect(partingAnswer(state)).toEqual(streamed(99, "Ghost reply"))
    state = applyServerEvent(state, { type: "update", seq: 3, live: { run: { taskId: "t2", turns: 1 } } })
    expect(partingAnswer(state)).toBeNull()
    expect(state.streaming.unsaved).toEqual([])

    // Case 2: subsequent assistant entry with drifted timestamp prunes unsaved
    state = fold([
      start,
      { type: "update", seq: 1, entries: [user(1, "hi")], live: { run: { taskId: "t1", turns: 1 }, generation: { attempt: 1 } } },
      { type: "streaming", seq: 1, rev: 1, message: streamed(99, "Reply") },
      { type: "update", seq: 2, live: null },
    ])
    expect(partingAnswer(state)).toEqual(streamed(99, "Reply"))
    state = applyServerEvent(state, { type: "update", seq: 3, entries: [answer(2, 105, "Reply")] })
    expect(partingAnswer(state)).toBeNull()

    // Case 3: unstamped message in unsaved is evicted when saved or when a subsequent assistant lands
    const unstamped: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "No timestamp" }] }
    expect(saved([{ id: "a1", kind: "pi.assistant", model: [unstamped] }], unstamped)).toBe(true)
    const manyEntries: EntryRecord[] = [
      answer(1, 500, "Old saved answer"),
      ...Array.from({ length: 30 }, (_, i) => user(i + 2, `msg ${i}`)),
    ]
    expect(saved(manyEntries, streamed(500, "Old saved answer"))).toBe(true)

    // Case 4: local abort leaves partial in unsaved, cleared when next run starts
    state = fold([
      start,
      { type: "update", seq: 1, entries: [user(1, "hi")], live: { run: { taskId: "t1", turns: 1 }, generation: { attempt: 1 } } },
      { type: "streaming", seq: 1, rev: 1, message: streamed(99, "Partial") },
    ])
    state = applyLocalEvent(state, { type: "abort" })
    expect(partingAnswer(state)).toEqual(streamed(99, "Partial"))
    state = applyServerEvent(state, { type: "update", seq: 2, live: { run: { taskId: "t2", turns: 1 } } })
    expect(partingAnswer(state)).toBeNull()
  })

  it("accepts full streaming replacement after DO hibernation rev reset and avoids stale resync loops on seq races", () => {
    // DO hibernation rev reset: streaming.rev was 10, server restarts at rev 1 with full message
    let state = fold([
      start,
      { type: "update", seq: 1, entries: [user(1, "hi")], live: { run: { taskId: "t1", turns: 1 }, generation: { attempt: 1 } } },
      { type: "streaming", seq: 1, rev: 10, message: streamed(50, "Before hibernate") },
    ])
    state = applyServerEvent(state, { type: "streaming", seq: 1, rev: 1, message: streamed(60, "After") })
    expect(state.stale).toBe(false)
    expect(state.streaming.rev).toBe(1)
    state = applyServerEvent(state, { type: "streaming", seq: 1, rev: 2, append: [{ index: 0, text: " wakeup" }] })
    expect(state.stale).toBe(false)
    expect(state.streaming.message?.content).toEqual([{ type: "text", text: "After wakeup" }])

    // Stale append/outputs frame with rev <= streaming.rev is ignored
    const beforeStaleAppend = state
    state = applyServerEvent(state, { type: "streaming", seq: 1, rev: 2, append: [{ index: 0, text: " dup" }] })
    expect(state).toBe(beforeStaleAppend)

    // Race: update(seq: 2) arrives before streaming(seq: 1, rev: 1, message) then streaming(seq: 2, rev: 2, append)
    let raced = fold([
      start,
      { type: "update", seq: 1, entries: [user(1, "hi")], live: { run: { taskId: "t1", turns: 1 }, generation: { attempt: 1 } } },
      { type: "update", seq: 2, steps: [{ id: "s1", kind: "thinking", startedAt: 1, status: "running" }] },
    ])
    raced = applyServerEvent(raced, { type: "streaming", seq: 1, rev: 1, message: streamed(70, "Hel") })
    expect(raced.stale).toBe(false)
    expect(raced.streaming.rev).toBe(1)
    raced = applyServerEvent(raced, { type: "streaming", seq: 2, rev: 2, append: [{ index: 0, text: "lo" }] })
    expect(raced.stale).toBe(false)
    expect(raced.streaming.message?.content).toEqual([{ type: "text", text: "Hello" }])

    // Genuine gap on append still marks stale: true
    const gapped = applyServerEvent(raced, { type: "streaming", seq: 2, rev: 5, append: [{ index: 0, text: "!" }] })
    expect(gapped.stale).toBe(true)
  })

  it("settles multi-block, deep-history, and unacked reconnect sends cleanly without false positives", () => {
    const multiBlockEntry: EntryRecord = {
      id: "u-multi",
      kind: "pi.user",
      model: [
        {
          role: "user",
          content: [
            { type: "text", text: "Line one" },
            { type: "text", text: "Line two" },
          ],
          timestamp: 10_000,
        },
      ],
    }

    // Acked send with multi-block text & CRLF/whitespace settles even 25 entries back (> 16)
    const filler = Array.from({ length: 25 }, (_, i) => answer(i + 10, 11_000 + i, `reply ${i}`))
    let state = fold([start, { type: "send", operationId: "op-multi", text: "Line one\r\nLine two  ", at: 9_500 }, { type: "acked", operationId: "op-multi" }])
    state = applyServerEvent(state, {
      type: "snapshot",
      streamId: "s",
      seq: 5,
      entries: [multiBlockEntry, ...filler],
      live: null,
      streaming: null,
      rev: 0,
      steps: [],
      queued: [],
      placed: [],
      window: { hasOlder: false, oldestCursor: null },
    })
    expect(pendingSends(state)).toEqual([])
    expect(isWorking(state, true)).toBe(false)

    // Unacked local send settles on fresh snapshot when entry timestamp >= send.at - 5_000
    let unacked = fold([start, { type: "send", operationId: "op-unacked", text: "Line one\nLine two", at: 12_000 }])
    expect(isWorking(unacked, true)).toBe(true)
    unacked = applyServerEvent(unacked, {
      type: "snapshot",
      streamId: "s",
      seq: 2,
      entries: [multiBlockEntry],
      live: null,
      streaming: null,
      rev: 0,
      steps: [],
      queued: [],
      placed: [],
      window: { hasOlder: false, oldestCursor: null },
    })
    expect(pendingSends(unacked)).toEqual([])
    expect(isWorking(unacked, true)).toBe(false)

    // Unacked local send does NOT settle against a much older entry (> 5_000ms earlier)
    let tooOld = fold([start, { type: "send", operationId: "op-new", text: "Line one\nLine two", at: 20_000 }])
    tooOld = applyServerEvent(tooOld, {
      type: "snapshot",
      streamId: "s",
      seq: 2,
      entries: [multiBlockEntry],
      live: null,
      streaming: null,
      rev: 0,
      steps: [],
      queued: [],
      placed: [],
      window: { hasOlder: false, oldestCursor: null },
    })
    expect(pendingSends(tooOld)).toHaveLength(1)

    // Unacked local send does NOT settle on an unrelated update with no new entries even if prior entry was recent
    let repeated = fold([
      {
        type: "snapshot",
        streamId: "s",
        seq: 1,
        entries: [{ id: "u1", kind: "pi.user", model: [{ role: "user", content: "ok", timestamp: 10_000 }] }],
        live: null,
        streaming: null,
        rev: 0,
        steps: [],
        queued: [],
        placed: [],
        window: { hasOlder: false, oldestCursor: null },
      },
      { type: "send", operationId: "op-again", text: "ok", at: 11_000 },
    ])
    repeated = applyServerEvent(repeated, { type: "update", seq: 2, queued: [] })
    expect(pendingSends(repeated)).toHaveLength(1)
  })

  it("clears stale local error on a fresh idle server snapshot", () => {
    let state = fold([start, { type: "send", operationId: "op", text: "hey", at: 1 }, { type: "failed", operationId: "op", error: "Network blip" }])
    expect(state.error).toBe("Network blip")
    state = applyServerEvent(state, {
      type: "snapshot",
      streamId: "s",
      seq: 1,
      entries: [],
      live: null,
      streaming: null,
      rev: 0,
      steps: [],
      queued: [],
      placed: [],
      window: { hasOlder: false, oldestCursor: null },
    })
    expect(state.error).toBeNull()
  })
})

describe("lenient protocol decoding", () => {
  const decodeChat = Schema.decodeUnknownSync(ChatEvent)
  const decodeApp = Schema.decodeUnknownSync(AppEvent)

  it("decodes ChatUpdate.live leniently while keeping absent distinct from null", () => {
    const absent = decodeChat({ type: "update", seq: 1 })
    expect(absent.type === "update" && absent.live).toBeUndefined()
    expect("live" in absent).toBe(false)

    const cleared = decodeChat({ type: "update", seq: 2, live: null })
    expect(cleared.type === "update" && cleared.live).toBeNull()

    const withNullFields = decodeChat({
      type: "update",
      seq: 3,
      live: {
        run: null,
        generation: { attempt: null, message: null, retry: null },
        tools: [{ callId: "c1", name: "codemode", status: "running", output: null }],
        runFailure: { reason: "timeout", detail: null },
      },
    })
    expect(withNullFields.type).toBe("update")
    if (withNullFields.type === "update") {
      expect(withNullFields.live?.run).toBeUndefined()
      expect(withNullFields.live?.generation).toEqual({ attempt: 1 })
      expect(withNullFields.live?.tools).toEqual([{ callId: "c1", name: "codemode", status: "running" }])
      expect(withNullFields.live?.runFailure).toEqual({ reason: "timeout" })
    }

    const corruptLive = decodeChat({ type: "update", seq: 4, live: "not-an-object" })
    expect(corruptLive.type === "update" && corruptLive.live).toBeUndefined()
  })

  it("decodes ChatStreaming.message leniently while keeping append frames distinct", () => {
    const appendFrame = decodeChat({ type: "streaming", seq: 1, rev: 2, append: [{ index: 0, text: "hi" }] })
    expect(appendFrame.type === "streaming" && appendFrame.message).toBeUndefined()

    const nullFields = decodeChat({
      type: "streaming",
      seq: 1,
      rev: 1,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        model: null,
        stopReason: null,
        errorMessage: null,
        timestamp: null,
      },
    })
    expect(nullFields.type).toBe("streaming")
    if (nullFields.type === "streaming") {
      expect(nullFields.message).toEqual({ role: "assistant", content: [{ type: "text", text: "ok" }] })
    }

    const corruptMsg = decodeChat({ type: "streaming", seq: 1, rev: 3, message: { role: "broken" } })
    expect(corruptMsg.type === "streaming" && corruptMsg.message).toBeNull()
  })

  it("never drops known AppEvents into UnknownAppEvent when optional fields are null", () => {
    const status = decodeApp({
      seq: 1,
      event: "session.status",
      payload: {
        sessionId: "s1",
        busy: false,
        failure: null,
        failureKind: null,
        failureHint: null,
        retryable: null,
      },
    })
    expect(status.event).toBe("session.status")
    if (status.event === "session.status") {
      expect(status.payload.busy).toBe(false)
      expect(status.payload.failure).toBeUndefined()
    }

    const statusWithNullDetail = decodeApp({
      seq: 2,
      event: "session.status",
      payload: {
        sessionId: "s1",
        busy: false,
        failure: { reason: "provider", detail: null },
      },
    })
    expect(statusWithNullDetail.event).toBe("session.status")
    if (statusWithNullDetail.event === "session.status") {
      expect(statusWithNullDetail.payload.failure).toEqual({ reason: "provider" })
    }

    const ws = decodeApp({
      seq: 3,
      event: "workspace.updated",
      payload: { path: "notes.md", action: "write", channelId: null, toPath: null },
    })
    expect(ws.event).toBe("workspace.updated")

    const meta = decodeApp({ seq: 5, event: "thread.meta", payload: { threadId: "t1", meta: null } })
    expect(meta.event).toBe("thread.meta")

    const err = decodeApp({ seq: 6, event: "session.error", payload: { sessionId: "s1", error: null } })
    expect(err.event).toBe("session.error")
  })
})

describe("what the chat shows from the server's run state", () => {
  const start: ChatEvent = { type: "snapshot", streamId: "s", seq: 0, entries: [], live: null, streaming: null, rev: 0, steps: [], queued: [], placed: [], window: { hasOlder: false, oldestCursor: null } }
  const snapshot = (overrides: Partial<Extract<ChatEvent, { type: "snapshot" }>>): ChatEvent => ({ ...start, seq: 1, ...overrides })

  it("shows how the last run failed, preferring its detail, but not an abort", () => {
    expect(fold([snapshot({ live: { runFailure: { reason: "provider_error", detail: "Rate limited" } } })]).error).toBe("Rate limited")
    expect(fold([snapshot({ live: { runFailure: { reason: "provider_error" } } })]).error).toBe("provider_error")
    expect(fold([snapshot({ live: { runFailure: { reason: "aborted", detail: "Stopped" } } })]).error).toBeNull()
    expect(fold([start, { type: "update", seq: 1, live: { runFailure: { reason: "crashed", detail: "Worker died" } } }]).error).toBe("Worker died")
    expect(fold([start, { type: "update", seq: 1, live: { runFailure: { reason: "aborted" } } }]).error).toBeNull()
  })

  it("draws the answer being generated only from the stream, never from the logged live state", () => {
    const live: LiveState = { run: { taskId: "t", turns: 1 }, generation: { attempt: 2, message: streamed(9, "Stale") } }
    const fromSnapshot = fold([snapshot({ live })])
    expect(liveView(fromSnapshot)?.generation).toEqual({ attempt: 2 })
    const fromUpdate = fold([start, { type: "update", seq: 1, live }])
    expect(liveView(fromUpdate)?.generation).toEqual({ attempt: 2 })
    expect(liveView(fold([snapshot({ live: { run: { taskId: "t", turns: 1 } } })]))).toEqual({ run: { taskId: "t", turns: 1 } })
  })

  it("keeps an acked send pending while the transcript holds only other text, and settles it across line endings", () => {
    const sent = fold([start, { type: "send", operationId: "op", text: "first line\r\nsecond  ", at: 1 }, { type: "acked", operationId: "op" }])
    const other = applyServerEvent(sent, snapshot({ seq: 2, entries: [user(1, "something else")] }))
    expect(pendingSends(other).map((send) => send.id)).toEqual(["op"])
    const same = applyServerEvent(sent, snapshot({ seq: 2, entries: [user(1, "first line\nsecond")] }))
    expect(pendingSends(same)).toEqual([])
  })
})

describe("mid-run side replies", () => {
  const start: ChatEvent = { type: "snapshot", streamId: "s", seq: 0, entries: [], live: null, streaming: null, rev: 0, steps: [], queued: [], placed: [], window: { hasOlder: false, oldestCursor: null } }
  const snapshot = (overrides: Partial<Extract<ChatEvent, { type: "snapshot" }>>): ChatEvent => ({ ...start, seq: 1, ...overrides })
  const initial = applyServerEvent(initialChatState, start)
  const midrunEntry = (operationId: string): EntryRecord => ({
    id: `midrun-${operationId}`,
    kind: "kiko.midrun",
    data: { operationId, text: "t", reply: "r", route: "answer", status: "answered", at: 1, repliedAt: 2 },
  })

  it("merges string values and removes keys cleared with null", () => {
    let state = applyServerEvent(initial, { type: "streaming", seq: 0, rev: 0, midrun: { op1: "Hel" } })
    expect(state.sideReplies).toEqual({ op1: "Hel" })
    state = applyServerEvent(state, { type: "streaming", seq: 0, rev: 0, midrun: { op1: "Hello", op2: "Hi" } })
    expect(state.sideReplies).toEqual({ op1: "Hello", op2: "Hi" })
    state = applyServerEvent(state, { type: "streaming", seq: 0, rev: 0, midrun: { op1: null } })
    expect(state.sideReplies).toEqual({ op2: "Hi" })
  })

  it("ignores midrun updates on a stale state", () => {
    const stale = fold([start, { type: "update", seq: 2 }])
    expect(stale.stale).toBe(true)
    const next = applyServerEvent(stale, { type: "streaming", seq: 0, rev: 0, midrun: { op1: "Hi" } })
    expect(next).toBe(stale)
    expect(next.sideReplies).toEqual({})
  })

  it("leaves streaming and stale identical on a midrun-only event", () => {
    const base = applyLocalEvent(initial, { type: "send", operationId: "op1", text: "hey", at: 1 })
    const next = applyServerEvent(base, { type: "streaming", seq: 0, rev: 0, midrun: { op1: "Hi" } })
    expect(next.streaming).toBe(base.streaming)
    expect(next.stale).toBe(base.stale)
  })

  it("removes the key when an update brings the kiko.midrun entry", () => {
    let state = applyServerEvent(initial, { type: "streaming", seq: 0, rev: 0, midrun: { op1: "Hel" } })
    state = applyServerEvent(state, { type: "update", seq: 1, entries: [midrunEntry("op1")] })
    expect(state.sideReplies).toEqual({})
  })

  it("removes the key when a snapshot contains the kiko.midrun entry", () => {
    let state = applyServerEvent(initial, { type: "streaming", seq: 0, rev: 0, midrun: { op1: "Hel" } })
    state = applyServerEvent(state, snapshot({ entries: [midrunEntry("op1")] }))
    expect(state.sideReplies).toEqual({})
  })

  it("settles a send whose operationId lands in a kiko.midrun entry and keeps others", () => {
    let settled = applyLocalEvent(initial, { type: "send", operationId: "op1", text: "hey", at: 1 })
    settled = applyLocalEvent(settled, { type: "acked", operationId: "op1" })
    settled = applyServerEvent(settled, { type: "update", seq: 1, entries: [midrunEntry("op1")] })
    expect(pendingSends(settled)).toEqual([])

    let kept = applyLocalEvent(initial, { type: "send", operationId: "op1", text: "hey", at: 1 })
    kept = applyLocalEvent(kept, { type: "acked", operationId: "op1" })
    kept = applyServerEvent(kept, { type: "update", seq: 1, entries: [midrunEntry("op2")] })
    expect(pendingSends(kept)).toEqual([{ id: "op1", text: "hey", status: "sending" }])
  })

  it("hides queued handoffs from pendingSends", () => {
    const state = applyServerEvent(initial, {
      type: "update",
      seq: 1,
      queued: [
        { operationId: "x:handoff", text: "handoff text" },
        { operationId: "q1", text: "queued" },
      ],
    })
    expect(pendingSends(state)).toEqual([{ id: "q1", text: "queued", status: "queued" }])
  })

  it("shows a side-replying send as placed with its sideReply", () => {
    let state = applyLocalEvent(initial, { type: "send", operationId: "op1", text: "hey", at: 1 })
    state = applyServerEvent(state, { type: "streaming", seq: 0, rev: 0, midrun: { op1: "Working on it" } })
    expect(pendingSends(state)).toEqual([{ id: "op1", text: "hey", status: "placed", sideReply: "Working on it" }])
  })

  it("returns the same state for a midrun event repeating the same value", () => {
    const state = applyServerEvent(initial, { type: "streaming", seq: 0, rev: 0, midrun: { op1: "Hel" } })
    const same = applyServerEvent(state, { type: "streaming", seq: 0, rev: 0, midrun: { op1: "Hel" } })
    expect(same).toBe(state)
  })
})

describe("saved", () => {
  const unstamped = (text: string): AssistantMessage => ({ role: "assistant", content: [{ type: "text", text }] })
  const entry = (id: string, message: AssistantMessage): EntryRecord => ({ id, kind: "pi.assistant", model: [message] })

  it("matches an unstamped answer by its content", () => {
    expect(saved([entry("1", unstamped("Hello"))], unstamped("Hello"))).toBe(true)
    expect(saved([entry("1", unstamped("Goodbye"))], unstamped("Hello"))).toBe(false)
    expect(saved([entry("1", { role: "assistant", content: [{ type: "thinking", thinking: "Hmm" }] })], { role: "assistant", content: [{ type: "text", text: "Hmm" }] })).toBe(false)
    expect(saved([entry("1", { role: "assistant", content: [] })], { role: "assistant", content: [] })).toBe(false)
  })

  it("matches a stamped answer by its timestamp", () => {
    expect(saved([answer(1, 9, "Edited")], streamed(9, "Hello"))).toBe(true)
    expect(saved([answer(1, 8, "Hello")], streamed(9, "Hello"))).toBe(false)
  })
})
