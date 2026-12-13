import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { base64ToBytes, bytesToBase64, sha256Bytes } from "../lib/crypto.js";
import { deleteReturningChanged } from "../lib/sql.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DoStorage } from "../platform/DoStorage.js";
import type { SecretMeta } from "../types.js";

export class VaultKeyMissing extends Schema.TaggedError<VaultKeyMissing>()("VaultKeyMissing", {}) {
  override get message(): string {
    return "VAULT_MASTER_KEY is required";
  }
}

export class SecretNotFound extends Schema.TaggedError<SecretNotFound>()("SecretNotFound", {
  secret: Schema.String,
}) {
  override get message(): string {
    return `secret_not_found:${this.secret}`;
  }
}

export class SecretExists extends Schema.TaggedError<SecretExists>()("SecretExists", {
  secret: Schema.String,
}) {
  override get message(): string {
    return `secret_exists:${this.secret}`;
  }
}

/** A secret's origin binding is invalid, or a change needs the value re-entered. */
export class SecretInvalid extends Schema.TaggedError<SecretInvalid>()("SecretInvalid", {
  reason: Schema.Literals([
    "origin_unparseable",
    "origin_not_https",
    "value_required_for_origin_change",
  ]),
  value: Schema.String,
}) {
  override get message(): string {
    switch (this.reason) {
      case "origin_unparseable":
        return `Invalid secret origin: "${this.value}". Expected https://host`;
      case "origin_not_https":
        return `Secret origin must use https:// (got "${this.value}")`;
      case "value_required_for_origin_change":
        return "secret_value_required_for_origin_change";
    }
  }
}

/** The vault refused to put a secret into a request. */
export class SecretRefused extends Schema.TaggedError<SecretRefused>()("SecretRefused", {
  reason: Schema.Literals(["target_unparseable", "target_not_https", "unbound", "origin_mismatch"]),
  secret: Schema.String,
  origin: Schema.String,
  target: Schema.String,
}) {
  override get message(): string {
    switch (this.reason) {
      case "target_unparseable":
        return "Invalid target URL for secret injection";
      case "target_not_https":
        return "Secrets can only be injected into https:// requests";
      case "unbound":
        return `Secret "${this.secret}" is not bound to an https:// origin and cannot be sent in HTTP requests`;
      case "origin_mismatch":
        return `Secret "${this.secret}" is locked to ${this.origin}, refusing to send to ${this.target}`;
    }
  }
}

const SECRET_TEMPLATE_RE = /\{\{secret:([a-zA-Z0-9_.-]+)\}\}/g;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

const parseUrl = (raw: string): URL | null => {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
};

const BARE_HTTPS_HOST_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)+(?::\d{1,5})?(?:\/.*)?$/;

const normalizeOrigin = Effect.fnUntraced(function* (origin: string) {
  const trimmed = origin.trim();
  if (!trimmed) return "";
  const candidate =
    !trimmed.includes("://") && !/\s/.test(trimmed) && BARE_HTTPS_HOST_RE.test(trimmed)
      ? `https://${trimmed}`
      : trimmed;
  const parsed = parseUrl(candidate);
  if (!parsed) return yield* new SecretInvalid({ reason: "origin_unparseable", value: origin });
  if (parsed.protocol !== "https:")
    return yield* new SecretInvalid({ reason: "origin_not_https", value: parsed.protocol });
  return parsed.origin;
});

interface PlainSecret {
  readonly value: string;
  readonly origin: string;
  /** The value as it may appear in text: raw, URL-encoded and base64. */
  readonly needles: readonly string[];
}

const plainSecret = (value: string, origin: string): PlainSecret => {
  const needles: string[] = [];
  if (value.length >= 6) {
    needles.push(value);
    const urlEncoded = encodeURIComponent(value);
    if (urlEncoded !== value) needles.push(urlEncoded);
    const b64 = bytesToBase64(utf8Encoder.encode(value));
    if (b64.length >= 8 && b64 !== value) needles.push(b64);
  }
  return { value, origin, needles };
};

/** Owner secrets, encrypted at rest with AES-GCM under VAULT_MASTER_KEY, decrypted once into memory on first use. */
export class Vault extends Context.Service<
  Vault,
  {
    readonly set: (
      name: string,
      value: string,
      description?: string,
      scopes?: string,
      origin?: string,
    ) => Effect.Effect<void, SecretInvalid | VaultKeyMissing>;
    readonly update: (
      name: string,
      changes: { rename?: string; value?: string; description?: string; origin?: string },
    ) => Effect.Effect<void, SecretNotFound | SecretExists | SecretInvalid | VaultKeyMissing>;
    readonly delete: (name: string) => Effect.Effect<boolean>;
    readonly listMeta: () => Effect.Effect<SecretMeta[]>;
    readonly resolve: (name: string) => Effect.Effect<string | undefined, VaultKeyMissing>;
    /** Replaces `{{secret:NAME}}` templates, only for https targets on the secret's own origin. */
    readonly injectForUrl: (
      targetUrl: string,
      input: string,
    ) => Effect.Effect<string, SecretRefused | VaultKeyMissing>;
    readonly injectRecordForUrl: (
      targetUrl: string,
      record: Record<string, string>,
    ) => Effect.Effect<Record<string, string>, SecretRefused | VaultKeyMissing>;
    /** Replaces every known secret value (raw, URL-encoded, base64) with `[REDACTED:NAME]`. */
    readonly redact: (text: string) => Effect.Effect<string, VaultKeyMissing>;
    readonly renderManifest: () => Effect.Effect<string>;
  }
>()("@kiko/server/storage/Vault") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const env = yield* DoEnv;
  const random = yield* SecureRandom.SecureRandom;
  const lock = yield* Semaphore.make(1);
  let plain: Map<string, PlainSecret> | null = null;

  const key = yield* Effect.cached(
    Effect.gen(function* () {
      const secret = (env.VAULT_MASTER_KEY ?? "").trim();
      if (!secret) return yield* new VaultKeyMissing();
      return yield* Effect.promise(async () =>
        crypto.subtle.importKey("raw", await sha256Bytes(secret), { name: "AES-GCM" }, false, [
          "encrypt",
          "decrypt",
        ]),
      );
    }),
  );

  const decryptRow = (row: Record<string, SqlStorageValue>, cryptoKey: CryptoKey) =>
    Effect.tryPromise({
      try: () =>
        crypto.subtle.decrypt(
          { name: "AES-GCM", iv: base64ToBytes(String(row.iv_b64)) },
          cryptoKey,
          base64ToBytes(String(row.ciphertext_b64)),
        ),
      catch: () => undefined,
    }).pipe(
      Effect.map(
        (pt) =>
          [
            String(row.name),
            plainSecret(utf8Decoder.decode(pt), String(row.origin ?? "")),
          ] as const,
      ),
      Effect.option,
    );

  /** Decrypts every row once; a row that fails to decrypt is left out. Callers hold the lock. */
  const plainSecrets = Effect.fnUntraced(function* () {
    if (plain) return plain;
    const cryptoKey = yield* key;
    const rows = sql
      .exec(`SELECT name, origin, ciphertext_b64, iv_b64 FROM tock_secrets`)
      .toArray();
    const decrypted = yield* Effect.forEach(rows, (row) => decryptRow(row, cryptoKey), {
      concurrency: "unbounded",
    });
    const map = new Map<string, PlainSecret>();
    for (const entry of decrypted)
      if (entry._tag === "Some") map.set(entry.value[0], entry.value[1]);
    plain = map;
    return map;
  });
  const readSecrets = lock.withPermits(1)(Effect.suspend(plainSecrets));

  const write = Effect.fnUntraced(function* (
    name: string,
    value: string,
    description: string,
    scopes: string,
    origin: string,
  ) {
    const cryptoKey = yield* key;
    const iv = yield* random.randomBytes(12);
    const ct = yield* Effect.promise(() =>
      crypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, utf8Encoder.encode(value)),
    );
    sql.exec(
      `INSERT INTO tock_secrets (name, description, scopes, origin, ciphertext_b64, iv_b64, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         description = excluded.description,
         scopes = excluded.scopes,
         origin = excluded.origin,
         ciphertext_b64 = excluded.ciphertext_b64,
         iv_b64 = excluded.iv_b64,
         updated_at = excluded.updated_at`,
      name,
      description,
      scopes,
      origin,
      bytesToBase64(new Uint8Array(ct)),
      bytesToBase64(iv),
      yield* Clock.currentTimeMillis,
    );
    plain?.set(name, plainSecret(value, origin));
  });

  const remove = (name: string) =>
    Effect.sync(() => {
      const removed = deleteReturningChanged(sql, `DELETE FROM tock_secrets WHERE name = ?`, name);
      if (removed) plain?.delete(name);
      return removed;
    });

  const set = Effect.fn("Vault.set")(function* (
    name: string,
    value: string,
    description = "",
    scopes = "",
    origin = "",
  ) {
    const normalized = yield* normalizeOrigin(origin);
    yield* lock.withPermits(1)(write(name, value, description, scopes, normalized));
  });

  const update = Effect.fn("Vault.update")(function* (
    name: string,
    changes: { rename?: string; value?: string; description?: string; origin?: string },
  ) {
    const find = (secret: string) =>
      sql
        .exec(`SELECT description, scopes, origin FROM tock_secrets WHERE name = ?`, secret)
        .toArray()[0];
    const row = find(name);
    if (!row) return yield* new SecretNotFound({ secret: name });
    const target = changes.rename ?? name;
    if (target !== name && find(target)) return yield* new SecretExists({ secret: target });
    const stored = String(row.origin ?? "");
    const origin = changes.origin === undefined ? stored : yield* normalizeOrigin(changes.origin);
    const description = changes.description ?? String(row.description ?? "");
    const { value } = changes;
    if (value === undefined) {
      if (origin !== stored)
        return yield* new SecretInvalid({
          reason: "value_required_for_origin_change",
          value: name,
        });
      const now = yield* Clock.currentTimeMillis;
      yield* lock.withPermits(1)(
        Effect.sync(() => {
          sql.exec(
            `UPDATE tock_secrets SET name = ?, description = ?, updated_at = ? WHERE name = ?`,
            target,
            description,
            now,
            name,
          );
          const cached = plain?.get(name);
          if (cached && target !== name) {
            plain?.set(target, cached);
            plain?.delete(name);
          }
        }),
      );
      return;
    }
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        yield* write(target, value, description, String(row.scopes ?? ""), origin);
        if (target !== name) yield* remove(name);
      }),
    );
  });

  const deleteSecret = Effect.fn("Vault.delete")((name: string) =>
    lock.withPermits(1)(remove(name)),
  );

  const listMeta = Effect.fn("Vault.listMeta")(() =>
    Effect.sync(() =>
      sql
        .exec(
          `SELECT name, description, scopes, origin, updated_at FROM tock_secrets ORDER BY name ASC`,
        )
        .toArray()
        .map((r): SecretMeta => ({
          name: String(r.name),
          description: String(r.description ?? ""),
          scopes: String(r.scopes ?? ""),
          origin: String(r.origin ?? ""),
          updatedAt: Number(r.updated_at),
        })),
    ),
  );

  const resolve = Effect.fn("Vault.resolve")(function* (name: string) {
    return (yield* readSecrets).get(name)?.value;
  });

  const injectForUrl = Effect.fn("Vault.injectForUrl")(function* (
    targetUrl: string,
    input: string,
  ) {
    if (!input.includes("{{secret:")) return input;
    const target = parseUrl(targetUrl);
    if (!target)
      return yield* new SecretRefused({
        reason: "target_unparseable",
        secret: "",
        origin: "",
        target: "",
      });
    if (target.protocol !== "https:") {
      return yield* new SecretRefused({
        reason: "target_not_https",
        secret: "",
        origin: "",
        target: target.protocol,
      });
    }
    const secrets = yield* readSecrets;
    let refused: SecretRefused | undefined;
    const out = input.replace(SECRET_TEMPLATE_RE, (template, name: string) => {
      const entry = secrets.get(name);
      if (!entry || refused) return template;
      if (!entry.origin)
        refused = new SecretRefused({
          reason: "unbound",
          secret: name,
          origin: "",
          target: target.origin,
        });
      else if (entry.origin !== target.origin) {
        refused = new SecretRefused({
          reason: "origin_mismatch",
          secret: name,
          origin: entry.origin,
          target: target.origin,
        });
      }
      return entry.value;
    });
    if (refused) return yield* refused;
    return out;
  });

  const injectRecordForUrl = Effect.fn("Vault.injectRecordForUrl")(function* (
    targetUrl: string,
    record: Record<string, string>,
  ) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(record)) out[k] = yield* injectForUrl(targetUrl, v);
    return out;
  });

  const redact = Effect.fn("Vault.redact")(function* (text: string) {
    if (!text) return text;
    let result = text;
    for (const [name, { needles }] of yield* readSecrets) {
      for (const needle of needles) {
        if (result.includes(needle)) result = result.split(needle).join(`[REDACTED:${name}]`);
      }
    }
    return result;
  });

  const renderManifest = Effect.fn("Vault.renderManifest")(function* () {
    const metas = (yield* listMeta()).filter((m) => m.origin);
    return metas
      .map(
        (m) =>
          `- {{secret:${m.name}}} (origin: ${m.origin}${m.description ? `, ${m.description}` : ""})`,
      )
      .join("\n");
  });

  return Vault.of({
    set,
    update,
    delete: deleteSecret,
    listMeta,
    resolve,
    injectForUrl,
    injectRecordForUrl,
    redact,
    renderManifest,
  });
});

export const layer = Layer.effect(Vault, make);
