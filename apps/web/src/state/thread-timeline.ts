import type { EntryRecord, SubagentRecord } from "@kiko/protocol"
import type { ThreadPendingApproval } from "@kiko/client/state/threadRequests"
import { kikoTimelineInput, type KikoTimelineInput, type KikoTimelineSource, type PendingQuestion } from "@kiko/client/tock/turnItems"
import { type AppStoreState, EMPTY_COMMITTED, useAppStore } from "./app-store"

export type ThreadTimelineSource = Omit<KikoTimelineSource, "now"> & { readonly now?: number }

const derived = new WeakMap<
  readonly EntryRecord[],
  Map<string, { readonly source: ThreadTimelineSource; readonly input: KikoTimelineInput }>
>()

const sameSource = (a: ThreadTimelineSource, b: ThreadTimelineSource): boolean =>
  a.threadId === b.threadId &&
  a.live === b.live &&
  a.steps === b.steps &&
  a.placed === b.placed &&
  a.parting === b.parting &&
  a.subagentsByCallId === b.subagentsByCallId &&
  a.pendingOAuth === b.pendingOAuth &&
  a.pendingAsks === b.pendingAsks &&
  a.now === b.now

/** One thread's timeline input, derived once per thread state and shared by its readers: the transcript and the composer dock. */
export function threadTimelineInput(source: ThreadTimelineSource): KikoTimelineInput {
  let byThread = derived.get(source.entries)
  const cached = byThread?.get(source.threadId)
  if (cached && sameSource(cached.source, source)) return cached.input
  const input = kikoTimelineInput({ ...source, now: source.now ?? Date.now() })
  if (!byThread) {
    byThread = new Map()
    derived.set(source.entries, byThread)
  }
  byThread.set(source.threadId, { source, input })
  return input
}

const byCallId = new WeakMap<readonly SubagentRecord[], ReadonlyMap<string, SubagentRecord>>()

export function subagentsByCallIdOf(subagents: readonly SubagentRecord[]): ReadonlyMap<string, SubagentRecord> | undefined {
  if (subagents.length === 0) return undefined
  let map = byCallId.get(subagents)
  if (!map) {
    const next = new Map<string, SubagentRecord>()
    for (const sub of subagents) if (sub.callId) next.set(sub.callId, sub)
    byCallId.set(subagents, (map = next))
  }
  return map
}

const NO_SUBAGENTS: readonly SubagentRecord[] = []

const threadTimelineOf = (s: AppStoreState, id: string): KikoTimelineInput => {
  const committed = s.committed[id] ?? EMPTY_COMMITTED
  const live = s.liveStructure[id]
  const session = s.sessions.find((item) => item.id === id)
  return threadTimelineInput({
    threadId: id,
    entries: committed.entries,
    live: live?.live ?? null,
    steps: committed.steps,
    placed: committed.placed,
    parting: live?.parting ?? null,
    subagentsByCallId: subagentsByCallIdOf(s.subagentsByParent[id] ?? NO_SUBAGENTS),
    pendingOAuth: s.pendingOAuthByThread[id] ?? session?.needsData ?? null,
    pendingAsks: s.pendingAsksByThread[id],
  })
}

export const pendingAskIds = (s: AppStoreState, id: string): readonly string[] => {
  const timeline = threadTimelineOf(s, id)
  const ids = new Set<string>()
  for (const q of timeline.pendingQuestions) ids.add(q.requestId)
  for (const a of timeline.pendingApprovals) {
    ids.add(a.requestId)
    if (a.askId) ids.add(a.askId)
  }
  return Array.from(ids)
}

const unanswered = new WeakMap<
  readonly { readonly requestId: string; readonly askId?: string }[],
  {
    readonly answered: readonly string[]
    readonly result: readonly { readonly requestId: string; readonly askId?: string }[]
  }
>()

const EMPTY_ASKS: readonly never[] = []

export const withoutAnswered = <A extends { readonly requestId: string; readonly askId?: string }>(
  asks: readonly A[],
  answered: readonly string[] | undefined,
): readonly A[] => {
  if (asks.length === 0) return EMPTY_ASKS
  const isAnswered = (ask: A): boolean =>
    answered !== undefined &&
    (answered.includes(ask.requestId) || (ask.askId !== undefined && answered.includes(ask.askId)))
  if (!answered || !asks.some(isAnswered)) return asks
  const cached = unanswered.get(asks)
  if (cached?.answered === answered) return cached.result as readonly A[]
  const result = asks.filter((ask) => !isAnswered(ask))
  const stable = result.length === 0 ? EMPTY_ASKS : result
  unanswered.set(asks, { answered, result: stable })
  return stable as readonly A[]
}

export const useThreadPendingQuestions = (id: string): readonly PendingQuestion[] =>
  useAppStore((s) => withoutAnswered(threadTimelineOf(s, id).pendingQuestions, s.answeredAsks[id]))

export const useThreadPendingApprovals = (id: string): readonly ThreadPendingApproval[] =>
  useAppStore((s) => withoutAnswered(threadTimelineOf(s, id).pendingApprovals, s.answeredAsks[id]))
