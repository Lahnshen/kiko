import { MAIN_THREAD_ID, newChatId } from "@kiko/protocol";
import { isVerifiedHandoffId, type ChannelReplyMode, type VerifiedChannelHandoff } from "../types.js";

export type ChannelSubscriptionMode = "all" | "mentions" | "replies" | "errors";
export type ChannelSubscriptionDelivery = "wake" | "inbox_only";

export interface ChannelSubscriptionRecord {
  readonly subscriberThreadId: string;
  readonly sourceThreadId: string;
  readonly mode: ChannelSubscriptionMode;
  readonly delivery: ChannelSubscriptionDelivery;
  readonly createdAt: number;
}

export interface ChatInboxItem {
  readonly id: string;
  readonly targetThreadId: string;
  readonly sourceThreadId: string | null;
  readonly kind: "reply" | "handoff" | "mention" | "failure" | "subscription";
  readonly correlationId: string | null;
  readonly payload: {
    readonly fromThreadId?: string;
    readonly fromTitle?: string;
    readonly text: string;
    readonly failed?: boolean;
    readonly handoffId?: string;
  };
  readonly status: "pending" | "delivered" | "read";
  readonly createdAt: number;
  readonly deliveredAt: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates and extracts a server-stamped VerifiedChannelHandoff from a durable `kiko.handoff` entry payload. */
export function parseVerifiedHandoffData(data: unknown): VerifiedChannelHandoff | null {
  if (!isRecord(data)) return null;
  if (!isVerifiedHandoffId(data.handoffId)) return null;
  if (typeof data.fromThreadId !== "string" || typeof data.toThreadId !== "string") return null;
  if (data.fromKind !== "channel" && data.fromKind !== "subagent") return null;
  if (typeof data.depth !== "number" || !Number.isFinite(data.depth) || data.depth < 1) return null;
  const replyMode: ChannelReplyMode | undefined =
    data.replyMode === "none" || data.replyMode === "callback" || data.replyMode === "wait"
      ? data.replyMode
      : undefined;
  return {
    handoffId: data.handoffId,
    fromThreadId: data.fromThreadId,
    fromTitle: typeof data.fromTitle === "string" && data.fromTitle.trim() ? data.fromTitle : "Untitled",
    fromKind: data.fromKind,
    toThreadId: data.toThreadId,
    depth: data.depth,
    expectReply: Boolean(data.expectReply),
    ...(replyMode ? { replyMode } : {}),
    replyToHandoffId: isVerifiedHandoffId(data.replyToHandoffId) ? data.replyToHandoffId : null,
    sentAt: typeof data.sentAt === "number" && Number.isFinite(data.sentAt) ? data.sentAt : 0,
  };
}

interface TranscriptEntryLike {
  readonly kind?: unknown;
  readonly data?: unknown;
  readonly role?: unknown;
  readonly model?: readonly { readonly role?: unknown }[];
}

function isUserTurnEntry(entry: TranscriptEntryLike): boolean {
  if (entry.kind === "kiko.handoff" || entry.kind === "kiko.reply") return true;
  if (entry.role === "user") return true;
  if (Array.isArray(entry.model)) {
    return entry.model.some((m) => m?.role === "user");
  }
  return false;
}

/**
 * Recovers the verified handoff for the ACTIVE turn directly from committed transcript entries.
 * - Ignores queued handoffs sitting in `pi.inbox` (not yet committed).
 * - Survives Durable Object eviction/hibernation.
 * - Returns `null` if the newest turn-start entry was a normal owner `chat.send`, blocking text spoofing.
 */
export function readActiveHandoffFromEntries(
  entriesDescending: readonly unknown[],
): { readonly foundTurnStart: boolean; readonly handoff: VerifiedChannelHandoff | null } {
  for (const raw of entriesDescending) {
    if (!isRecord(raw)) continue;
    const entry = raw as TranscriptEntryLike;
    if (!isUserTurnEntry(entry)) continue;
    if (entry.kind === "kiko.handoff") {
      return { foundTurnStart: true, handoff: parseVerifiedHandoffData(entry.data) };
    }
    return { foundTurnStart: true, handoff: null };
  }
  return { foundTurnStart: false, handoff: null };
}

/** Checks whether a specific `handoffId` was genuinely delivered to this session in its committed transcript history. */
export function hasVerifiedHandoffIdInEntries(
  entriesDescending: readonly unknown[],
  handoffId: string,
): boolean {
  if (!isVerifiedHandoffId(handoffId)) return false;
  for (const raw of entriesDescending) {
    if (!isRecord(raw)) continue;
    const entry = raw as TranscriptEntryLike;
    if (entry.kind !== "kiko.handoff") continue;
    const parsed = parseVerifiedHandoffData(entry.data);
    if (parsed && parsed.handoffId === handoffId) return true;
  }
  return false;
}

const AT_YUKI_RE = /(^|[\s(,:;])@yuki\b/i;

/**
 * Detects explicit live-wakeup mentions in an assistant reply (`@yuki`).
 * Casual `#channel:<id>` chips are display references (per MENTIONS_PROMPT) and must not wake target chats.
 */
export function extractNotifiableMentions(text: string, sourceThreadId: string): string[] {
  const targets: string[] = [];
  if (AT_YUKI_RE.test(text) && sourceThreadId !== MAIN_THREAD_ID) {
    targets.push(MAIN_THREAD_ID);
  }
  return targets;
}

export function subscribeChannelRow(
  sql: SqlStorage,
  input: {
    readonly subscriberThreadId: string;
    readonly sourceThreadId: string;
    readonly mode: ChannelSubscriptionMode;
    readonly delivery: ChannelSubscriptionDelivery;
    readonly now: number;
  },
): ChannelSubscriptionRecord {
  sql.exec(
    `INSERT INTO tock_channel_subscriptions (subscriber_thread_id, source_thread_id, mode, delivery, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(subscriber_thread_id, source_thread_id) DO UPDATE SET
       mode = excluded.mode,
       delivery = excluded.delivery`,
    input.subscriberThreadId,
    input.sourceThreadId,
    input.mode,
    input.delivery,
    input.now,
  );
  return {
    subscriberThreadId: input.subscriberThreadId,
    sourceThreadId: input.sourceThreadId,
    mode: input.mode,
    delivery: input.delivery,
    createdAt: input.now,
  };
}

export function unsubscribeChannelRow(
  sql: SqlStorage,
  subscriberThreadId: string,
  sourceThreadId: string,
): boolean {
  const res = sql.exec(
    "DELETE FROM tock_channel_subscriptions WHERE subscriber_thread_id = ? AND source_thread_id = ?",
    subscriberThreadId,
    sourceThreadId,
  );
  return res.rowsWritten > 0;
}

export function listSubscriptionsForSubscriber(
  sql: SqlStorage,
  subscriberThreadId: string,
): ChannelSubscriptionRecord[] {
  return sql
    .exec<{
      subscriber_thread_id: string;
      source_thread_id: string;
      mode: string;
      delivery: string;
      created_at: number;
    }>(
      `SELECT subscriber_thread_id, source_thread_id, mode, delivery, created_at
       FROM tock_channel_subscriptions
       WHERE subscriber_thread_id = ?
       ORDER BY created_at DESC`,
      subscriberThreadId,
    )
    .toArray()
    .map((r) => ({
      subscriberThreadId: r.subscriber_thread_id,
      sourceThreadId: r.source_thread_id,
      mode: r.mode as ChannelSubscriptionMode,
      delivery: r.delivery as ChannelSubscriptionDelivery,
      createdAt: Number(r.created_at),
    }));
}

export function listSubscriptionsForSource(
  sql: SqlStorage,
  sourceThreadId: string,
): ChannelSubscriptionRecord[] {
  return sql
    .exec<{
      subscriber_thread_id: string;
      source_thread_id: string;
      mode: string;
      delivery: string;
      created_at: number;
    }>(
      `SELECT subscriber_thread_id, source_thread_id, mode, delivery, created_at
       FROM tock_channel_subscriptions
       WHERE source_thread_id = ?
       ORDER BY created_at ASC`,
      sourceThreadId,
    )
    .toArray()
    .map((r) => ({
      subscriberThreadId: r.subscriber_thread_id,
      sourceThreadId: r.source_thread_id,
      mode: r.mode as ChannelSubscriptionMode,
      delivery: r.delivery as ChannelSubscriptionDelivery,
      createdAt: Number(r.created_at),
    }));
}

export function enqueueChatInboxItem(
  sql: SqlStorage,
  input: {
    readonly targetThreadId: string;
    readonly sourceThreadId: string | null;
    readonly kind: ChatInboxItem["kind"];
    readonly correlationId: string | null;
    readonly payload: ChatInboxItem["payload"];
    readonly now: number;
  },
): ChatInboxItem {
  const id = newChatId().replace(/^chat_/, "inbox_");
  sql.exec(
    `INSERT INTO tock_chat_inbox (id, target_thread_id, source_thread_id, kind, correlation_id, payload_json, status, created_at, delivered_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
    id,
    input.targetThreadId,
    input.sourceThreadId,
    input.kind,
    input.correlationId,
    JSON.stringify(input.payload),
    input.now,
  );
  return {
    id,
    targetThreadId: input.targetThreadId,
    sourceThreadId: input.sourceThreadId,
    kind: input.kind,
    correlationId: input.correlationId,
    payload: input.payload,
    status: "pending",
    createdAt: input.now,
    deliveredAt: null,
  };
}

export function markChatInboxDelivered(sql: SqlStorage, ids: readonly string[], now: number): void {
  for (const id of ids) {
    sql.exec(
      "UPDATE tock_chat_inbox SET status = 'delivered', delivered_at = ? WHERE id = ?",
      now,
      id,
    );
  }
}

export function listRecentChatInbox(sql: SqlStorage, targetThreadId?: string, limit = 30): ChatInboxItem[] {
  const clamped = Math.max(1, Math.min(100, limit));
  const rows = targetThreadId
    ? sql
        .exec<{
          id: string;
          target_thread_id: string;
          source_thread_id: string | null;
          kind: string;
          correlation_id: string | null;
          payload_json: string;
          status: string;
          created_at: number;
          delivered_at: number | null;
        }>(
          `SELECT id, target_thread_id, source_thread_id, kind, correlation_id, payload_json, status, created_at, delivered_at
           FROM tock_chat_inbox
           WHERE target_thread_id = ?
           ORDER BY created_at DESC
           LIMIT ?`,
          targetThreadId,
          clamped,
        )
        .toArray()
    : sql
        .exec<{
          id: string;
          target_thread_id: string;
          source_thread_id: string | null;
          kind: string;
          correlation_id: string | null;
          payload_json: string;
          status: string;
          created_at: number;
          delivered_at: number | null;
        }>(
          `SELECT id, target_thread_id, source_thread_id, kind, correlation_id, payload_json, status, created_at, delivered_at
           FROM tock_chat_inbox
           ORDER BY created_at DESC
           LIMIT ?`,
          clamped,
        )
        .toArray();

  return rows.map((row) => {
    let payload: ChatInboxItem["payload"] = { text: "" };
    try {
      const parsed = JSON.parse(row.payload_json) as Partial<ChatInboxItem["payload"]>;
      if (parsed && typeof parsed.text === "string") {
        payload = {
          ...(typeof parsed.fromThreadId === "string" ? { fromThreadId: parsed.fromThreadId } : {}),
          ...(typeof parsed.fromTitle === "string" ? { fromTitle: parsed.fromTitle } : {}),
          text: parsed.text,
          ...(parsed.failed !== undefined ? { failed: Boolean(parsed.failed) } : {}),
          ...(typeof parsed.handoffId === "string" ? { handoffId: parsed.handoffId } : {}),
        };
      }
    } catch {
      // Keep safe fallback payload.
    }
    return {
      id: row.id,
      targetThreadId: row.target_thread_id,
      sourceThreadId: row.source_thread_id,
      kind: row.kind as ChatInboxItem["kind"],
      correlationId: row.correlation_id,
      payload,
      status: row.status as ChatInboxItem["status"],
      createdAt: Number(row.created_at),
      deliveredAt: row.delivered_at === null ? null : Number(row.delivered_at),
    };
  });
}
