import { ROOT_SESSION } from "agents/harness/pi";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { formatFileRef } from "../files/file-model.js";
import { Files, type FileTooLarge } from "../files/Files.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DoSessions } from "../platform/DoSessions.js";
import { DoStorage } from "../platform/DoStorage.js";
import { buildRawMime, type EmailThreadRecord, parseMimeEmail } from "./email-mime.js";
import { Threads } from "./Threads.js";

export interface InboundEmailResult {
  readonly accepted: boolean;
  readonly channelId?: string;
  readonly emailId: string;
  readonly attachmentIds?: string[];
  readonly skippedAutoReply?: boolean;
  readonly duplicate?: boolean;
}

export interface OutboundEmailResult {
  readonly ok: boolean;
  readonly messageId?: string;
  readonly error?: string;
}

export interface OutboundEmail {
  readonly channelId?: string | null;
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly inReplyTo?: string | null;
  readonly references?: string | null;
}

/**
 * Email in and out: inbound mail is recorded, its attachments stored, and the channel it is addressed to (by alias)
 * woken; outbound mail goes through the SEND_EMAIL binding from the channel's alias address.
 */
export class Email extends Context.Service<
  Email,
  {
    readonly get: (id: string) => Effect.Effect<EmailThreadRecord | undefined>;
    readonly latestForChannel: (
      channelId?: string | null,
    ) => Effect.Effect<EmailThreadRecord | undefined>;
    readonly listRecent: (sinceMs: number, limit?: number) => Effect.Effect<EmailThreadRecord[]>;
    readonly recordInbound: (input: {
      channelId: string | null;
      messageId: string | null;
      fromAddr: string;
      toAddr: string;
      subject: string;
    }) => Effect.Effect<EmailThreadRecord>;
    readonly handleInbound: (
      from: string,
      to: string,
      subject: string,
      rawBody: string,
      messageId?: string | null,
    ) => Effect.Effect<InboundEmailResult, FileTooLarge>;
    readonly send: (input: OutboundEmail) => Effect.Effect<OutboundEmailResult>;
    readonly reply: (input: {
      channelId?: string | null;
      emailId?: string;
      body: string;
    }) => Effect.Effect<OutboundEmailResult>;
  }
>()("@kiko/server/channels/Email") {}

const EMAIL_THREAD_COLUMNS = "id, channel_id, message_id, from_addr, to_addr, subject, received_at";

const mapRow = (r: Record<string, SqlStorageValue>): EmailThreadRecord => ({
  id: String(r.id),
  channelId: r.channel_id ? String(r.channel_id) : null,
  messageId: r.message_id ? String(r.message_id) : null,
  fromAddr: String(r.from_addr),
  toAddr: String(r.to_addr),
  subject: String(r.subject),
  receivedAt: Number(r.received_at),
});

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const env = yield* DoEnv;
  const threads = yield* Threads;
  const files = yield* Files;
  const sessions = yield* DoSessions;
  const random = yield* SecureRandom.SecureRandom;

  const first = (query: string, ...params: SqlStorageValue[]) => {
    const row = sql.exec(query, ...params).toArray()[0];
    return row ? mapRow(row) : undefined;
  };

  const get = Effect.fn("Email.get")((id: string) =>
    Effect.sync(() => first(`SELECT ${EMAIL_THREAD_COLUMNS} FROM tock_email_threads WHERE id = ?`, id)),
  );

  const findByMessageId = (messageId: string) =>
    first(
      `SELECT ${EMAIL_THREAD_COLUMNS} FROM tock_email_threads WHERE message_id = ? ORDER BY received_at DESC LIMIT 1`,
      messageId.trim(),
    );

  const latestForChannel = Effect.fn("Email.latestForChannel")((channelId?: string | null) =>
    Effect.sync(() =>
      channelId
        ? first(
            `SELECT ${EMAIL_THREAD_COLUMNS} FROM tock_email_threads WHERE channel_id = ? ORDER BY received_at DESC LIMIT 1`,
            channelId,
          )
        : first(
            `SELECT ${EMAIL_THREAD_COLUMNS} FROM tock_email_threads WHERE channel_id IS NULL ORDER BY received_at DESC LIMIT 1`,
          ),
    ),
  );

  const listRecent = Effect.fn("Email.listRecent")((sinceMs: number, limit = 15) =>
    Effect.sync(() =>
      sql
        .exec(
          `SELECT ${EMAIL_THREAD_COLUMNS} FROM tock_email_threads WHERE received_at >= ? ORDER BY received_at DESC LIMIT ?`,
          sinceMs,
          Math.max(1, Math.min(100, Math.floor(limit))),
        )
        .toArray()
        .map(mapRow),
    ),
  );

  const recordInbound = Effect.fn("Email.recordInbound")(function* (input: {
    channelId: string | null;
    messageId: string | null;
    fromAddr: string;
    toAddr: string;
    subject: string;
  }) {
    const id = yield* random.uuidV4();
    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      `INSERT INTO tock_email_threads (id, channel_id, message_id, from_addr, to_addr, subject, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.channelId,
      input.messageId,
      input.fromAddr,
      input.toAddr,
      input.subject,
      now,
    );
    // Deterministic per-insert pruning survives DO hibernation and keeps the table strictly bounded.
    sql.exec(
      `DELETE FROM tock_email_threads
       WHERE id NOT IN (
         SELECT id FROM tock_email_threads ORDER BY received_at DESC, id DESC LIMIT 250
       )`,
    );
    return { ...input, id, receivedAt: now } satisfies EmailThreadRecord;
  });

  const recordLock = yield* Semaphore.make(1);
  const handleInbound = Effect.fn("Email.handleInbound")(function* (
    from: string,
    to: string,
    subject: string,
    rawBody: string,
    messageId?: string | null,
  ) {
    const localPart = to.split("@")[0]?.trim().toLowerCase() ?? "";
    const routed = localPart ? yield* threads.findByEmailAlias(localPart) : undefined;
    const targetSession = routed?.session ?? ROOT_SESSION;
    const duplicateOf = (existing: EmailThreadRecord): InboundEmailResult => ({
      accepted: true,
      emailId: existing.id,
      duplicate: true,
      ...(existing.channelId
        ? { channelId: existing.channelId }
        : routed
          ? { channelId: routed.threadId }
          : {}),
    });
    // Dedupe by Message-ID before storing attachments or waking the session.
    const inboundMessageId = messageId?.trim() || null;
    const parsed = yield* Effect.promise(() => parseMimeEmail(rawBody));
    const effectiveMessageId = inboundMessageId ?? parsed.messageId?.trim() ?? null;
    const cleanSubject = parsed.subject || subject;
    // Two copies can finish MIME parsing together. Claim the row and check for a duplicate in one scan under the lock.
    const claim = yield* recordLock.withPermits(1)(Effect.gen(function* () {
      const existing = effectiveMessageId ? findByMessageId(effectiveMessageId) : undefined;
      if (existing) return { duplicate: true, record: existing } as const;
      const record = yield* recordInbound({
        channelId: routed?.threadId ?? null,
        messageId: effectiveMessageId,
        fromAddr: from,
        toAddr: to,
        subject: cleanSubject,
      });
      return { duplicate: false, record } as const;
    }));
    if (claim.duplicate) return duplicateOf(claim.record);
    const recorded = claim.record;
    if (parsed.isAutoReply) {
      return {
        accepted: true,
        emailId: recorded.id,
        ...(routed ? { channelId: routed.threadId } : {}),
        skippedAutoReply: true,
      } satisfies InboundEmailResult;
    }

    const [stored] = yield* Effect.all(
      [
        Effect.forEach(parsed.attachments, (att) =>
          files.put(att.filename, att.mime, att.bytes, targetSession),
        ),
        sessions.syncModel(targetSession),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      // Before wake, no turn could have been submitted. Let a redelivery retry setup.
      Effect.onError(() => Effect.sync(() => { sql.exec("DELETE FROM tock_email_threads WHERE id = ?", recorded.id); })),
    );
    const attachmentIds = stored.map((file) => file.id);
    const attachmentBlock =
      stored.length > 0
        ? `\n\nAttachments:\n${stored.map((file) => `- ${formatFileRef(file.id, file.name)}`).join("\n")}`
        : "";
    const cleanText = parsed.text.slice(0, 8000);
    yield* sessions.wake({
      sessionId: targetSession,
      text: `[inbound-email:${recorded.id}]\nFrom: ${from}\nTo: ${to}\nSubject: ${cleanSubject}\n\n${cleanText}${attachmentBlock}`,
      runContextQuery: `${cleanSubject} ${cleanText.slice(0, 200)}`,
      background: true,
      skipModelSync: true,
      entry: {
        kind: "kiko.email",
        data: {
          emailId: recorded.id,
          from,
          to,
          subject: cleanSubject,
          ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
          ...(routed ? { channelId: routed.threadId } : {}),
        },
      },
    });
    return {
      accepted: true,
      emailId: recorded.id,
      ...(routed ? { channelId: routed.threadId } : {}),
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    } satisfies InboundEmailResult;
  });

  /** The channel's alias at EMAIL_DOMAIN, else EMAIL_OWNER, else kiko@EMAIL_DOMAIN. */
  const fromAddress = Effect.fnUntraced(function* (channelId?: string | null) {
    const domain = env.EMAIL_DOMAIN?.trim().toLowerCase();
    if (channelId && domain) {
      const alias = (yield* threads.channelConfig(channelId))?.emailAlias;
      if (alias) return `${alias}@${domain}`;
    }
    if (env.EMAIL_OWNER?.trim()) return env.EMAIL_OWNER.trim();
    if (domain) return `kiko@${domain}`;
    return undefined;
  });

  const send = Effect.fn("Email.send")(function* (input: OutboundEmail) {
    const binding = env.SEND_EMAIL;
    if (!binding)
      return { ok: false, error: "email_sending_not_configured" } satisfies OutboundEmailResult;
    const from = yield* fromAddress(input.channelId);
    if (!from)
      return { ok: false, error: "email_from_not_configured" } satisfies OutboundEmailResult;
    return yield* Effect.promise(async (): Promise<OutboundEmailResult> => {
      try {
        const { messageId, raw } = buildRawMime({ ...input, from });
        const mod = (await import("cloudflare:email").catch(() => ({}))) as {
          EmailMessage?: new (from: string, to: string, raw: string) => unknown;
        };
        const msg = mod.EmailMessage
          ? new mod.EmailMessage(from, input.to, raw)
          : { from, to: input.to, raw };
        await binding.send(msg as never);
        return { ok: true, messageId };
      } catch (cause) {
        return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
      }
    });
  });

  const reply = Effect.fn("Email.reply")(function* (input: {
    channelId?: string | null;
    emailId?: string;
    body: string;
  }) {
    const target = input.emailId
      ? yield* get(input.emailId)
      : yield* latestForChannel(input.channelId);
    if (!target)
      return { ok: false, error: "no_inbound_email_to_reply" } satisfies OutboundEmailResult;
    return yield* send({
      channelId: input.channelId ?? target.channelId,
      to: target.fromAddr,
      subject: /^re:/i.test(target.subject) ? target.subject : `Re: ${target.subject}`,
      body: input.body,
      inReplyTo: target.messageId,
      references: target.messageId,
    });
  });

  return Email.of({ get, latestForChannel, listRecent, recordInbound, handleInbound, send, reply });
});

export const layer = Layer.effect(Email, make);
