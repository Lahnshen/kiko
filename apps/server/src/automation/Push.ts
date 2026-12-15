import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Jwk from "effect/jose/Jwk";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { base64UrlToBytes, bytesToBase64Url } from "../lib/crypto.js";
import { deleteReturningChanged } from "../lib/sql.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { Guards } from "../runtime/Guards.js";
import type {
  NotificationUrgency,
  PushDevice,
  PushSubscriptionRecord,
  QueuedNotificationRecord,
} from "../types.js";
import { encryptWebPushPayload, fitPushPayload } from "./web-push.js";

const VapidClaims = Schema.Struct({
  aud: Schema.String,
  exp: Schema.Number,
  sub: Schema.String,
});

const DELIVERY_CONCURRENCY = 6;
const LAST_SEEN_THROTTLE_MS = 3_600_000;
const VAPID_JWT_TTL_MS = 10 * 3_600_000;
const MAX_VAPID_JWT_ORIGINS = 32;
const MAX_QUEUED_NOTIFICATIONS = 100;

/** Imported P-256 VAPID keys keyed by their private key scalar, safely reusable across service instances. */
const vapidPrivateKeyCache = new Map<string, Jwk.PrivateKey>();

type Delivery = "ok" | "gone" | "failed" | "skip";

function originOf(endpoint: string): string | null {
  try {
    return new URL(endpoint).origin;
  } catch {
    return null;
  }
}

const urgencyHeader = (urgency: NotificationUrgency) =>
  urgency === "urgent" ? "high" : urgency === "low" ? "low" : "normal";

/** Web Push to the owner's devices, and the quiet-hours queue that holds alerts for the morning digest. */
export class Push extends Context.Service<
  Push,
  {
    readonly subscribe: (
      endpoint: string,
      p256dh: string,
      auth: string,
      label?: string,
    ) => Effect.Effect<PushSubscriptionRecord>;
    readonly listDevices: (seen?: string) => Effect.Effect<PushDevice[]>;
    readonly unsubscribe: (endpoint: string) => Effect.Effect<boolean>;
    readonly enqueue: (
      title: string,
      body: string,
      urgency?: NotificationUrgency,
    ) => Effect.Effect<QueuedNotificationRecord>;
    readonly listQueued: () => Effect.Effect<QueuedNotificationRecord[]>;
    readonly drainQueued: () => Effect.Effect<QueuedNotificationRecord[]>;
    readonly deliverOffline: (
      title: string,
      body: string,
      urgency?: NotificationUrgency,
      sessionId?: string,
    ) => Effect.Effect<{ sent: number; failed: number }>;
    /** Sends every queued alert as one digest, live and to offline devices. */
    readonly flush: () => Effect.Effect<{ flushed: number; items: QueuedNotificationRecord[] }>;
  }
>()("@kiko/server/automation/Push") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const env = yield* DoEnv;
  const guards = yield* Guards;
  const events = yield* DomainEvents;
  const http = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const signature = yield* Signature.Signature;
  const vapid = { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT };
  const vapidJwtCache = new Map<string, { readonly jwt: string; readonly signedAt: number }>();
  /** In-memory presence timestamps updated on throttled read RPCs without extra SQLite writes. */
  const lastSeenOverrides = new Map<string, number>();

  const subscribe = Effect.fn("Push.subscribe")(function* (
    endpoint: string,
    p256dh: string,
    auth: string,
    label = "",
  ) {
    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      `INSERT INTO tock_push_subs (endpoint, p256dh, auth, created_at, label, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         label = excluded.label,
         last_seen_at = excluded.last_seen_at`,
      endpoint,
      p256dh,
      auth,
      now,
      label,
      now,
    );
    lastSeenOverrides.delete(endpoint);
    return { endpoint, p256dh, auth, createdAt: now };
  });

  const listDevices = Effect.fn("Push.listDevices")(function* (seen?: string) {
    let seenNow: number | undefined;
    if (seen !== undefined) {
      const now = yield* Clock.currentTimeMillis;
      seenNow = now;
      // Throttle presence writes to once per hour so repeated UI opens never write on a read RPC.
      sql.exec(
        `UPDATE tock_push_subs SET last_seen_at = ?
         WHERE endpoint = ? AND (last_seen_at IS NULL OR last_seen_at < ?)`,
        now,
        seen,
        now - LAST_SEEN_THROTTLE_MS,
      );
    }
    return sql
      .exec(
        `SELECT endpoint, label, created_at, last_seen_at, last_delivered_at, failed_at
         FROM tock_push_subs ORDER BY created_at DESC`,
      )
      .toArray()
      .map((r): PushDevice => {
        const endpoint = String(r.endpoint);
        const persistedLastSeen = Number(r.last_seen_at ?? r.created_at);
        if (seen !== undefined && endpoint === seen && seenNow !== undefined) {
          const prev = Math.max(persistedLastSeen, lastSeenOverrides.get(endpoint) ?? 0);
          lastSeenOverrides.set(endpoint, Math.max(seenNow, prev));
        }
        const lastSeenAt = Math.max(persistedLastSeen, lastSeenOverrides.get(endpoint) ?? 0);
        return {
          endpoint,
          label: String(r.label),
          lastSeenAt,
          lastDeliveredAt: r.last_delivered_at === null ? null : Number(r.last_delivered_at),
          failedAt: r.failed_at === null ? null : Number(r.failed_at),
        };
      });
  });

  const unsubscribe = Effect.fn("Push.unsubscribe")((endpoint: string) =>
    Effect.sync(() => {
      lastSeenOverrides.delete(endpoint);
      return deleteReturningChanged(sql, `DELETE FROM tock_push_subs WHERE endpoint = ?`, endpoint);
    }),
  );

  const listSubscriptions = (): PushSubscriptionRecord[] =>
    sql
      .exec(`SELECT endpoint, p256dh, auth, created_at FROM tock_push_subs ORDER BY created_at DESC`)
      .toArray()
      .map((r) => ({
        endpoint: String(r.endpoint),
        p256dh: String(r.p256dh),
        auth: String(r.auth),
        createdAt: Number(r.created_at),
      }));

  const enqueue = Effect.fn("Push.enqueue")(function* (
    title: string,
    body: string,
    urgency: NotificationUrgency = "normal",
  ) {
    const id = yield* random.uuidV4();
    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      `INSERT INTO tock_notification_queue (id, title, body, urgency, created_at) VALUES (?, ?, ?, ?, ?)`,
      id,
      title,
      body,
      urgency,
      now,
    );
    // Keep the queue strictly bounded regardless of hibernation or drain cadence.
    sql.exec(
      `DELETE FROM tock_notification_queue
       WHERE id NOT IN (
         SELECT id FROM tock_notification_queue ORDER BY created_at DESC, id DESC LIMIT ${MAX_QUEUED_NOTIFICATIONS}
       )`,
    );
    return { id, title, body, urgency, createdAt: now };
  });

  const readQueued = (): QueuedNotificationRecord[] =>
    sql
      .exec(`SELECT id, title, body, urgency, created_at FROM tock_notification_queue ORDER BY created_at ASC`)
      .toArray()
      .map((r) => ({
        id: String(r.id),
        title: String(r.title),
        body: String(r.body),
        urgency: (String(r.urgency) as NotificationUrgency) || "normal",
        createdAt: Number(r.created_at),
      }));

  const listQueued = Effect.fn("Push.listQueued")(() => Effect.sync(readQueued));

  const drainQueued = Effect.fn("Push.drainQueued")(() =>
    Effect.sync(() => {
      const items = readQueued();
      if (items.length > 0) sql.exec(`DELETE FROM tock_notification_queue`);
      return items;
    }),
  );

  /** A VAPID JWT for one push service origin, or null when the keys are missing or unusable. */
  const signVapidJwt = Effect.fnUntraced(function* (audience: string) {
    const { publicKey, privateKey } = vapid;
    if (!publicKey || !privateKey) return null;
    const pubBytes = base64UrlToBytes(publicKey);
    if (pubBytes.length !== 65 || pubBytes[0] !== 4) return null;
    const nowMs = yield* Clock.currentTimeMillis;
    const cachedJwt = vapidJwtCache.get(audience);
    if (cachedJwt && nowMs - cachedJwt.signedAt < VAPID_JWT_TTL_MS) return cachedJwt.jwt;
    let key = vapidPrivateKeyCache.get(privateKey);
    if (!key) {
      const x = bytesToBase64Url(pubBytes.slice(1, 33));
      const y = bytesToBase64Url(pubBytes.slice(33, 65));
      const imported = yield* Effect.option(
        Jwk.importPrivate(Redacted.make({ kty: "EC", crv: "P-256", x, y, d: privateKey } as const), "ES256"),
      );
      if (Option.isNone(imported)) return null;
      key = imported.value;
      vapidPrivateKeyCache.set(privateKey, key);
    }
    const token = yield* Effect.option(
      Jwt.sign(
        VapidClaims,
        { aud: audience, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: vapid.subject || "mailto:kiko@local" },
        key,
        { typ: "JWT" },
      ),
    );
    if (Option.isNone(token)) return null;
    const jwt = Redacted.value(token.value);
    if (!vapidJwtCache.has(audience) && vapidJwtCache.size >= MAX_VAPID_JWT_ORIGINS) {
      const oldest = vapidJwtCache.keys().next().value;
      if (oldest !== undefined) vapidJwtCache.delete(oldest);
    }
    vapidJwtCache.set(audience, { jwt, signedAt: nowMs });
    return jwt;
  }, Effect.provideService(Signature.Signature, signature));

  const send = Effect.fnUntraced(function* (
    sub: PushSubscriptionRecord,
    jwt: string | null,
    payload: Uint8Array,
    urgency: NotificationUrgency,
  ) {
    if (!jwt) return "skip" satisfies Delivery;
    const encrypted = yield* Effect.promise(() =>
      encryptWebPushPayload({ p256dh: sub.p256dh, auth: sub.auth }, payload),
    );
    const request = HttpClientRequest.post(sub.endpoint).pipe(
      HttpClientRequest.setHeaders({
        TTL: "86400",
        Urgency: urgencyHeader(urgency),
        Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
        "Content-Encoding": "aes128gcm",
      }),
      HttpClientRequest.bodyUint8Array(encrypted, "application/octet-stream"),
    );
    const res = yield* http
      .execute(request)
      .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
    if (res.status === 404 || res.status === 410) return "gone" satisfies Delivery;
    return (res.status >= 200 && res.status < 300 ? "ok" : "failed") satisfies Delivery;
  });

  const recordDelivery = (endpoint: string, column: "last_delivered_at" | "failed_at", at: number) =>
    sql.exec(`UPDATE tock_push_subs SET ${column} = ? WHERE endpoint = ?`, at, endpoint);

  const deliverOffline = Effect.fn("Push.deliverOffline")(function* (
    title: string,
    body: string,
    urgency: NotificationUrgency = "normal",
    sessionId?: string,
  ) {
    if (!vapid.publicKey || !vapid.privateKey) return { sent: 0, failed: 0 };
    const all = listSubscriptions();
    const budget = yield* guards.recordSubrequest(0);
    const affordable = Math.max(0, Math.min(all.length, budget.limit - budget.used));
    const subs =
      affordable > 0 && (yield* guards.recordSubrequest(affordable)).allowed ? all.slice(0, affordable) : [];
    if (subs.length === 0) return { sent: 0, failed: 0 };

    const now = yield* Clock.currentTimeMillis;
    const payload = fitPushPayload(title, body, sessionId ? `/t/${sessionId}` : "/", now);
    const origins = [...new Set(subs.map((sub) => originOf(sub.endpoint)).filter((o): o is string => o !== null))];
    const jwts = new Map(
      yield* Effect.forEach(origins, (origin) => Effect.map(signVapidJwt(origin), (jwt) => [origin, jwt] as const)),
    );
    const outcomes = yield* Effect.forEach(
      subs,
      (sub) => {
        const origin = originOf(sub.endpoint);
        return origin === null
          ? Effect.succeed(Exit.succeed<Delivery>("failed"))
          : Effect.exit(send(sub, jwts.get(origin) ?? null, payload, urgency));
      },
      { concurrency: DELIVERY_CONCURRENCY },
    );

    const at = yield* Clock.currentTimeMillis;
    let sent = 0;
    let failed = 0;
    subs.forEach((sub, i) => {
      const outcome = outcomes[i]!;
      if (Exit.isFailure(outcome) || outcome.value === "failed") {
        recordDelivery(sub.endpoint, "failed_at", at);
        failed += 1;
      } else if (outcome.value === "gone") {
        sql.exec(`DELETE FROM tock_push_subs WHERE endpoint = ?`, sub.endpoint);
        failed += 1;
      } else if (outcome.value === "ok") {
        recordDelivery(sub.endpoint, "last_delivered_at", at);
        sent += 1;
      } else {
        // "skip" (VAPID signing unavailable) counts as failed, never silently dropped.
        failed += 1;
      }
    });
    return { sent, failed };
  });

  const flush = Effect.fn("Push.flush")(function* () {
    const items = yield* drainQueued();
    if (items.length > 0) {
      const summary = items.map((n) => `- [${n.urgency}] ${n.title}: ${n.body}`).join("\n");
      yield* events.announce("notification.digest", { count: items.length, items, ts: yield* Clock.currentTimeMillis });
      yield* deliverOffline(`Kiko Digest (${items.length})`, summary, "normal");
    }
    return { flushed: items.length, items };
  });

  return Push.of({ subscribe, listDevices, unsubscribe, enqueue, listQueued, drainQueued, deliverOffline, flush });
});

export const layer = Layer.effect(Push, make).pipe(Layer.provide(Signature.layerWebCrypto));
