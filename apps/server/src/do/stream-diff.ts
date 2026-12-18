import { SystemEntry } from "@earendil-works/pi-durable";
import { entryWindow, OAuthNeedsData, WINDOW_MAX_ENTRIES, WINDOW_TURN_OVERFLOW_ENTRIES } from "@kiko/protocol";
import type { AssistantMessage, EntryRecord, LiveState, PendingAskItem } from "@kiko/protocol";
import * as Schema from "effect/Schema";
import { decodeJsonOr } from "../platform/Json.js";
import type { OwnerAsk } from "../runtime/tools/helpers.js";

const decodePendingOAuthAsk = decodeJsonOr(
  Schema.NullOr(Schema.Struct({ kind: Schema.Literal("oauth"), oauth: OAuthNeedsData })),
  null,
);

/** Reads an unanswered inline OAuth / MCP connect ask directly from SQLite so snapshots stay independent of RunState. */
export function pendingOAuthForSession(sql: SqlStorage, sessionId: string): OAuthNeedsData | null {
  const rows = sql
    .exec<{ ask: string }>(
      "SELECT ask FROM pending_asks WHERE session_id = ? AND answered = 0 ORDER BY created_at ASC",
      sessionId,
    )
    .toArray();
  for (const row of rows) {
    const ask = decodePendingOAuthAsk(row.ask);
    if (ask?.kind === "oauth") return ask.oauth;
  }
  return null;
}

/** Reads all unanswered pending asks for a session directly from SQLite for ChatSnapshot / ChatSynced hydration. */
export function pendingAsksForSession(sql: SqlStorage, sessionId: string): PendingAskItem[] {
  const rows = sql
    .exec<{ ask_id: string; ask: string; created_at: number; answered: number }>(
      "SELECT ask_id, ask, created_at, answered FROM pending_asks WHERE session_id = ? AND answered = 0 ORDER BY created_at ASC",
      sessionId,
    )
    .toArray();
  const items: PendingAskItem[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.ask) as Partial<OwnerAsk> | null;
      if (!parsed || typeof parsed !== "object" || typeof parsed.question !== "string" || typeof parsed.kind !== "string") {
        continue;
      }
      items.push({
        askId: row.ask_id,
        ...(typeof parsed.callId === "string" && parsed.callId ? { callId: parsed.callId } : {}),
        kind: parsed.kind as PendingAskItem["kind"],
        question: parsed.question,
        ...(typeof parsed.summary === "string" && parsed.summary ? { summary: parsed.summary } : {}),
        options: Array.isArray(parsed.options) ? parsed.options.filter((o): o is string => typeof o === "string") : [],
        ...(Array.isArray(parsed.questions) && parsed.questions.length > 0 ? { questions: parsed.questions } : {}),
        ...(parsed.oauth ? { oauth: parsed.oauth } : {}),
        ...(typeof parsed.method === "string" && parsed.method ? { method: parsed.method } : {}),
        ...(typeof parsed.groupKey === "string" && parsed.groupKey ? { groupKey: parsed.groupKey } : {}),
        ...(typeof parsed.targetLabel === "string" && parsed.targetLabel ? { targetLabel: parsed.targetLabel } : {}),
        createdAt: Number(row.created_at),
        answered: Number(row.answered) === 1,
      });
    } catch {
      // Skip malformed legacy rows instead of breaking chat hydration.
    }
  }
  return items;
}

type RawEntry = { readonly id: unknown };
const isPublic = (entry: RawEntry) => !SystemEntry.is(entry as Parameters<typeof SystemEntry.is>[0]);
const asPublic = (entry: RawEntry) => ({ ...entry, id: String(entry.id) }) as EntryRecord;

export const publicEntries = (entries: readonly RawEntry[]): readonly EntryRecord[] =>
  entries.filter(isPublic).map(asPublic);

/** Leave huge live toolResult bodies (>256 KiB, e.g. high-res images) for on-demand chat.toolOutput so live WS frames never hit Cloudflare's 1 MiB limit or bloat tock_chat_events. */
const LIVE_TOOL_RESULT_MAX_BYTES = 256 * 1024;
const liveToolResultEncoder = new TextEncoder();

export function omitOversizedLiveToolResults(entry: EntryRecord): EntryRecord {
  if (!entry.model?.some((m) => m.role === "toolResult" && m.content.length > 0)) return entry;
  let changed = false;
  const model = entry.model.map((message) => {
    if (message.role !== "toolResult" || message.content.length === 0) return message;
    const bytes = liveToolResultEncoder.encode(JSON.stringify(message.content) ?? "").byteLength;
    if (bytes <= LIVE_TOOL_RESULT_MAX_BYTES) return message;
    changed = true;
    return { ...message, content: [], body: { omitted: true as const, bytes } };
  });
  return changed ? { ...entry, model } : entry;
}

export function publicEntryById(entries: readonly RawEntry[], id: string): EntryRecord | undefined {
  const match = entries.find((entry) => String(entry.id) === id && isPublic(entry));
  return match && asPublic(match);
}

/** Project one extra visible entry so entryWindow can still report hasOlder. */
export function publicWindow(
  entries: readonly RawEntry[],
  before?: string,
  limit?: number,
  options?: { readonly alignToTurn?: boolean | undefined },
) {
  const end = before === undefined ? entries.length : entries.findIndex((e) => String(e.id) === before && isPublic(e));
  const scanLimit = options?.alignToTurn ? WINDOW_MAX_ENTRIES + WINDOW_TURN_OVERFLOW_ENTRIES : WINDOW_MAX_ENTRIES;
  const tail: EntryRecord[] = [];
  for (let i = end - 1; i >= 0 && tail.length <= scanLimit; i--) {
    const entry = entries[i]!;
    if (isPublic(entry)) tail.push(asPublic(entry));
  }
  return entryWindow(tail.reverse(), { limit, ...(options?.alignToTurn ? { alignToTurn: true } : {}) });
}

export const loggedLive = (live: LiveState | null): LiveState | null => {
  if (live === null) return null;
  const run = live.run === undefined ? undefined : { ...live.run, taskId: String(live.run.taskId) };
  const withRun = run === undefined ? live : { ...live, run };
  if (withRun.generation?.message === undefined) return withRun;
  const { message: _message, ...generation } = withRun.generation;
  return { ...withRun, generation };
};

export const inputText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part) => (part && typeof part === "object" && part.type === "text" ? String(part.text) : ""))
          .join("")
      : "";

export const liveMarker = (logged: LiveState | null): string => {
  const toolSig = (logged?.tools ?? []).map((slot) => `${slot.callId}:${slot.status}`).join(",");
  const retrySig = logged?.generation?.retry?.error ?? null;
  return JSON.stringify([logged?.run !== undefined, logged?.runFailure?.reason ?? null, toolSig, retrySig]);
};

export const blockLengthsOf = (message: AssistantMessage): readonly number[] =>
  message.content.map((block) =>
    block.type === "text" ? block.text.length : block.type === "thinking" ? block.thinking.length : -1,
  );

export type StreamingEmitted = {
  readonly message: AssistantMessage | null;
  readonly blockLengths: readonly number[];
};

export type StreamingDiff =
  | { readonly kind: "same" }
  | { readonly kind: "append"; readonly append: ReadonlyArray<{ readonly index: number; readonly text: string }> }
  | { readonly kind: "full" };

export function computeStreamingDiff(prev: StreamingEmitted | undefined, next: AssistantMessage): StreamingDiff {
  const before = prev?.message;
  if (!before) return { kind: "full" };
  if (
    before.role !== next.role ||
    before.model !== next.model ||
    before.stopReason !== next.stopReason ||
    before.errorMessage !== next.errorMessage ||
    before.timestamp !== next.timestamp ||
    before.content.length !== next.content.length
  ) {
    return { kind: "full" };
  }
  const append: Array<{ readonly index: number; readonly text: string }> = [];
  for (let index = 0; index < next.content.length; index += 1) {
    const prevBlock = before.content[index]!;
    const nextBlock = next.content[index]!;
    if (prevBlock.type !== nextBlock.type) return { kind: "full" };
    if (nextBlock.type === "text" && prevBlock.type === "text") {
      const emittedLen = prev.blockLengths[index] ?? prevBlock.text.length;
      if (nextBlock.text.length < emittedLen || !nextBlock.text.startsWith(prevBlock.text)) return { kind: "full" };
      if (nextBlock.text.length > emittedLen) append.push({ index, text: nextBlock.text.slice(emittedLen) });
    } else if (nextBlock.type === "thinking" && prevBlock.type === "thinking") {
      const emittedLen = prev.blockLengths[index] ?? prevBlock.thinking.length;
      if (nextBlock.thinking.length < emittedLen || !nextBlock.thinking.startsWith(prevBlock.thinking)) {
        return { kind: "full" };
      }
      if (nextBlock.thinking.length > emittedLen) append.push({ index, text: nextBlock.thinking.slice(emittedLen) });
    } else if (JSON.stringify(prevBlock) !== JSON.stringify(nextBlock)) {
      return { kind: "full" };
    }
  }
  return append.length === 0 ? { kind: "same" } : { kind: "append", append };
}
