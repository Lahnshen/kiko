import { buildSandboxCsp, buildSandboxDocumentHtml } from "@kiko/artifact-runtime/sandbox-html";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const FORWARDABLE_ORIGIN = /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/;
const SAFE_HANDLE = /^[a-z0-9_-]{8,64}$/i;

const PUBLIC_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow",
};

const RegistryRow = Schema.Struct({
  handle: Schema.String,
  clerk_user_id: Schema.String,
  owner_key: Schema.String,
  backend_origin: Schema.String,
  publication_id: Schema.String,
  created_at: Schema.Number,
});
const decodeRegistryRow = Schema.decodeUnknownOption(RegistryRow);

export interface RegisteredPublication {
  readonly handle: string
  readonly publicationId: string
  readonly createdAt: number
}

interface RegistryEntry {
  readonly handle: string;
  readonly clerk_user_id: string;
  readonly owner_key: string;
  readonly backend_origin: string;
  readonly publication_id: string;
  readonly created_at: number;
}

interface CachedRegistryEntry {
  readonly entry: RegistryEntry;
  readonly expiresAt: number;
}

const ENTRY_CACHE_TTL_MS = 60_000;
const ENTRY_CACHE_MAX_ENTRIES = 256;
const entryCaches = new WeakMap<D1Database, Map<string, CachedRegistryEntry>>();

const cacheFor = (db: D1Database): Map<string, CachedRegistryEntry> => {
  let cache = entryCaches.get(db);
  if (!cache) {
    cache = new Map();
    entryCaches.set(db, cache);
  }
  return cache;
};

const cacheEntry = (db: D1Database, handle: string, entry: RegistryEntry, expiresAt: number): void => {
  const cache = cacheFor(db);
  cache.delete(handle);
  cache.set(handle, { entry, expiresAt });
  while (cache.size > ENTRY_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
};

const readCachedEntry = (db: D1Database, handle: string, now: number): RegistryEntry | null => {
  const cache = entryCaches.get(db);
  const cached = cache?.get(handle);
  if (!cache || !cached) return null;
  if (cached.expiresAt <= now) {
    cache.delete(handle);
    return null;
  }
  // Refresh recency so this entry is not the oldest when the cache fills.
  cache.delete(handle);
  cache.set(handle, cached);
  return cached.entry;
};

const invalidateEntry = (db: D1Database, handle: string): void => {
  entryCaches.get(db)?.delete(handle);
};

const discardBody = (response: Response): Effect.Effect<void> =>
  Effect.promise(() => {
    const body = response.body;
    if (!body) return Promise.resolve();
    return Promise.resolve()
      .then(() => body.cancel())
      .then(
        () => undefined,
        () => undefined,
      );
  });

const ensuredDbs = new WeakSet<D1Database>();

const ensureTable = (db: D1Database) => {
  if (ensuredDbs.has(db)) return Effect.void;
  return Effect.promise(() =>
    db
      .prepare(
        `CREATE TABLE IF NOT EXISTS artifact_publications_registry (
          handle TEXT PRIMARY KEY,
          clerk_user_id TEXT NOT NULL,
          owner_key TEXT NOT NULL,
          backend_origin TEXT NOT NULL,
          publication_id TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`,
      )
      .run(),
  ).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        ensuredDbs.add(db);
      }),
    ),
  );
};

function randomHandle(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export const register = Effect.fn("Publications.register")(function* (
  db: D1Database,
  input: {
    readonly clerkUserId: string
    readonly ownerKey: string
    readonly backendOrigin: string
    readonly publicationId: string
  },
) {
  if (!FORWARDABLE_ORIGIN.test(input.backendOrigin)) {
    return null;
  }
  yield* ensureTable(db);
  const handle = randomHandle();
  const now = yield* Clock.currentTimeMillis;
  yield* Effect.promise(() =>
    db
      .prepare(
        `INSERT INTO artifact_publications_registry (handle, clerk_user_id, owner_key, backend_origin, publication_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      )
      .bind(handle, input.clerkUserId, input.ownerKey, input.backendOrigin, input.publicationId, now)
      .run(),
  );
  cacheEntry(
    db,
    handle,
    {
      handle,
      clerk_user_id: input.clerkUserId,
      owner_key: input.ownerKey,
      backend_origin: input.backendOrigin,
      publication_id: input.publicationId,
      created_at: now,
    },
    now + ENTRY_CACHE_TTL_MS,
  );
  return { handle, publicationId: input.publicationId, createdAt: now } satisfies RegisteredPublication;
});

export const unregister = Effect.fn("Publications.unregister")(function* (
  db: D1Database,
  clerkUserId: string,
  handle: string,
) {
  if (!SAFE_HANDLE.test(handle)) return false;
  yield* ensureTable(db);
  const res = yield* Effect.promise(() =>
    db
      .prepare(`DELETE FROM artifact_publications_registry WHERE handle = ?1 AND clerk_user_id = ?2`)
      .bind(handle, clerkUserId)
      .run(),
  );
  invalidateEntry(db, handle);
  return (res.meta?.changes ?? 0) > 0;
});

class PublicationUpstreamUnreachable extends Schema.TaggedError<
  PublicationUpstreamUnreachable,
  { readonly brand: unique symbol }
>()("PublicationUpstreamUnreachable", { cause: Schema.Defect() }) {}

const unavailable = (): Response =>
  Response.json({ ok: false, error: "unavailable" }, { status: 404, headers: PUBLIC_HEADERS });

function extractSecret(request: Request): string {
  // Prefer dedicated header over Authorization Bearer to match apps/server/src/http/artifacts.ts.
  const headerSecret = (request.headers.get("x-artifact-secret") ?? "").trim();
  const auth = request.headers.get("authorization") ?? "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  return headerSecret || bearer;
}

const lookupEntry = Effect.fn("Publications.lookupEntry")(function* (db: D1Database, handle: string) {
  if (!SAFE_HANDLE.test(handle)) return null;
  const now = yield* Clock.currentTimeMillis;
  const cached = readCachedEntry(db, handle, now);
  if (cached) return cached;
  yield* ensureTable(db);
  const rawRow = yield* Effect.promise(() =>
    db.prepare(`SELECT * FROM artifact_publications_registry WHERE handle = ?1`).bind(handle).first(),
  );
  if (!rawRow) return null;
  const parsed = decodeRegistryRow(rawRow);
  if (parsed._tag === "None") return null;
  const entry = parsed.value;
  if (!FORWARDABLE_ORIGIN.test(entry.backend_origin)) return null;
  cacheEntry(db, handle, entry, now + ENTRY_CACHE_TTL_MS);
  return entry;
});

export const resolve = Effect.fn("Publications.resolve")(function* (
  request: Request,
  db: D1Database,
  handle: string,
) {
  const secret = extractSecret(request);
  if (!secret) return unavailable();
  const entry = yield* lookupEntry(db, handle);
  if (!entry) return unavailable();

  const upstreamUrl = `${entry.backend_origin}/a/pub/${encodeURIComponent(entry.owner_key)}/${encodeURIComponent(entry.publication_id)}`;
  const fetched = yield* Effect.tryPromise({
    try: () =>
      // Never forward cookies, never attach owner gateway access keys, never follow redirects.
      // @effect-diagnostics-next-line globalFetchInEffect:off
      fetch(upstreamUrl, {
        method: "GET",
        headers: { "x-artifact-secret": secret },
        redirect: "manual",
      }),
    catch: (cause) => new PublicationUpstreamUnreachable({ cause }),
  }).pipe(Effect.result);

  if (fetched._tag === "Failure") {
    return unavailable();
  }
  const upstream = fetched.success;
  if (!upstream.ok) {
    yield* discardBody(upstream);
    return unavailable();
  }
  const headers = { "content-type": "application/json; charset=utf-8", ...PUBLIC_HEADERS };
  if (request.method === "HEAD") {
    yield* discardBody(upstream);
    return new Response(null, { status: 200, headers });
  }
  return new Response(upstream.body, { status: 200, headers });
});

/**
 * Proxies public publication sub-routes (`/_error`, `/db/:collection`, `/db/:collection/:receiptId`)
 * to the owner's backend without forwarding cookies or owner gateway credentials, while preserving
 * visitor IP (for per-IP sliding-window rate limiting) and `429` + `Retry-After` responses.
 */
export const forwardSubpath = Effect.fn("Publications.forwardSubpath")(function* (
  request: Request,
  db: D1Database,
  handle: string,
  subpath: string,
  search = "",
) {
  const secret = extractSecret(request);
  if (!secret) return unavailable();
  if (!subpath.startsWith("/") || subpath.includes("..")) return unavailable();
  const entry = yield* lookupEntry(db, handle);
  if (!entry) return unavailable();

  const upstreamUrl = `${entry.backend_origin}/a/pub/${encodeURIComponent(entry.owner_key)}/${encodeURIComponent(entry.publication_id)}${subpath}${search}`;
  const headers: Record<string, string> = { "x-artifact-secret": secret };
  const contentType = request.headers.get("content-type");
  if (contentType) headers["content-type"] = contentType;
  const viewerReceipt = request.headers.get("x-artifact-receipt")?.trim();
  if (viewerReceipt) headers["x-artifact-receipt"] = viewerReceipt;
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  const xff = request.headers.get("x-forwarded-for")?.trim();
  if (cfIp) headers["cf-connecting-ip"] = cfIp;
  if (xff) headers["x-forwarded-for"] = xff;

  const bodyText =
    request.method !== "GET" && request.method !== "HEAD"
      ? yield* Effect.promise(() => request.text())
      : undefined;

  const fetched = yield* Effect.tryPromise({
    try: () =>
      // Never forward cookies, never attach owner gateway access keys, never follow redirects.
      // @effect-diagnostics-next-line globalFetchInEffect:off
      fetch(upstreamUrl, {
        method: request.method,
        headers,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
        redirect: "manual",
      }),
    catch: (cause) => new PublicationUpstreamUnreachable({ cause }),
  }).pipe(Effect.result);

  if (fetched._tag === "Failure") return unavailable();
  const upstream = fetched.success;
  if (upstream.status >= 300 && upstream.status < 400) {
    yield* discardBody(upstream);
    return unavailable();
  }
  const respHeaders: Record<string, string> = {
    "content-type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
    ...PUBLIC_HEADERS,
  };
  const retryAfter = upstream.headers.get("retry-after");
  if (retryAfter) respHeaders["retry-after"] = retryAfter;
  if (request.method === "HEAD") {
    yield* discardBody(upstream);
    return new Response(null, { status: upstream.status, headers: respHeaders });
  }
  return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
});

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/**
 * Minimal zero-cookie full-viewport viewer shell for direct branded publication links:
 * extracts #secret (caching in sessionStorage for reload), strips fragment, loads sandbox via
 * buildSandboxDocumentHtml, and services publication-safe RPCs (`context`, `data.read`, `export`).
 */
export function renderViewerShell(handle: string, origin: string, method = "GET"): Response {
  if (!SAFE_HANDLE.test(handle)) {
    return new Response(method === "HEAD" ? null : "Unavailable", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", ...PUBLIC_HEADERS },
    });
  }
  const runtimeOrigin = origin.replace(/\/$/, "");
  const runtimeBase = `${runtimeOrigin}/artifact-runtime/v1`;
  // Build a template sandbox HTML with placeholders replaced per-load with fresh nonce/frameId/reducedMotion.
  const templateHtml = buildSandboxDocumentHtml({
    runtimeBaseUrl: runtimeBase,
    nonce: "__TOCK_NONCE__",
    frameInstanceId: "__TOCK_FRAME_ID__",
    theme: "lighter",
    surface: "standalone",
    reducedMotion: false,
  });
  const safeOrigin = runtimeOrigin.replace(/[\r\n;]/g, "");
  // Keep buildSandboxCsp referenced so the inner sandbox CSP contract stays aligned with parent CSP.
  void buildSandboxCsp(runtimeOrigin);

  const html = `<!doctype html>
<html lang="en" data-theme="lighter" data-accent="dusk">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="color-scheme" content="dark" />
  <meta name="theme-color" content="#141414" />
  <meta name="referrer" content="no-referrer" />
  <meta name="robots" content="noindex, nofollow" />
  <link rel="icon" href="${escapeHtmlAttr(safeOrigin)}/brand/yuki-fuji.svg" type="image/svg+xml" />
  <title>Tock Artifact</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100dvh; overflow: hidden; background: #141414; color: #f3f3f3; font-family: ui-sans-serif, system-ui, sans-serif; }
    #status { position: fixed; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 24px; font-size: 14px; color: #9a9a9a; text-align: center; background: #141414; z-index: 10; }
    #status button { height: 32px; padding: 0 14px; border: 0; border-radius: 8px; background: rgba(255,255,255,0.08); color: #f3f3f3; font: inherit; cursor: pointer; }
    #sandbox { position: fixed; inset: 0; width: 100%; height: 100%; border: 0; display: block; visibility: hidden; }
  </style>
</head>
<body>
  <div id="status">Loading artifact…</div>
  <iframe id="sandbox" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
  <script type="module">
    const handle = ${safeInlineJson(handle)};
    const templateHtml = ${safeInlineJson(templateHtml)};
    const storageKey = "tock:pub-secret:" + handle;
    const rawHash = location.hash ? location.hash.slice(1) : "";
    if (location.hash) history.replaceState(null, "", location.pathname + location.search);
    let secret = rawHash ? (rawHash.includes("=") ? (new URLSearchParams(rawHash).get("secret") || "").trim() : rawHash.trim()) : "";
    if (secret) {
      try { sessionStorage.setItem(storageKey, secret); } catch {}
    } else {
      try { secret = (sessionStorage.getItem(storageKey) || "").trim(); } catch {}
    }
    const status = document.getElementById("status");
    const frame = document.getElementById("sandbox");
    const showStatus = (text, canRetry = false) => {
      status.textContent = "";
      const p = document.createElement("div");
      p.textContent = text;
      status.appendChild(p);
      if (canRetry) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = "Retry";
        btn.onclick = () => location.reload();
        status.appendChild(btn);
      }
      status.style.display = "flex";
    };
    if (!secret) {
      showStatus("This artifact link is unavailable.");
    } else {
      fetch("/api/pub/" + encodeURIComponent(handle), {
        headers: { "x-artifact-secret": secret },
        credentials: "omit",
        referrerPolicy: "no-referrer",
      }).then(async (res) => {
        if (!res.ok) { showStatus("This artifact link is unavailable."); return; }
        const pub = await res.json();
        document.title = pub.title || pub.manifest?.title || "Tock Artifact";
        const nonce = crypto.randomUUID();
        const frameId = crypto.randomUUID();
        const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
        const perms = pub.manifest?.permissions || { stateScopes: [], datasets: [], actions: [], filesPick: false, export: false, navigate: false };
        const normPerms = {
          stateScopes: Array.isArray(perms.stateScopes) ? perms.stateScopes : [],
          datasets: Array.isArray(perms.datasets) ? perms.datasets : [],
          actions: Array.isArray(perms.actions) ? perms.actions : [],
          filesPick: Boolean(perms.filesPick),
          export: Boolean(perms.export || pub.allowDownload),
          navigate: Boolean(perms.navigate),
        };
        const contextPayload = {
          artifactId: pub.artifactId,
          revisionId: pub.revisionId,
          revisionNumber: typeof pub.revisionNumber === "number" ? pub.revisionNumber : 1,
          mode: "publication",
          publicationMode: pub.mode === "submit" ? "submit" : "view",
          submitCollections: Array.isArray(pub.submitCollections) ? pub.submitCollections : [],
          readCollections: Array.isArray(pub.readCollections) ? pub.readCollections : [],
          theme: "lighter",
          accent: "dusk",
          surface: "standalone",
          reducedMotion,
          locale: navigator.language || "en-US",
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          permissions: normPerms,
        };
        const pubApiBase = "/api/pub/" + encodeURIComponent(handle);
        const receiptKeyFor = (col) => "tock:pub-rcpt:" + handle + ":" + col;
        const readReceipt = (col) => { try { return (sessionStorage.getItem(receiptKeyFor(col)) || "").trim(); } catch { return ""; } };
        const saveReceipt = (col, rcpt) => { if (rcpt) { try { sessionStorage.setItem(receiptKeyFor(col), rcpt); } catch {} } };
        const channel = new MessageChannel();
        let readyTimer = setTimeout(() => {
          showStatus("Artifact runtime did not respond.", true);
        }, 12000);
        const replyRpc = (response) => {
          channel.port1.postMessage({ protocol: "tock.artifact.bridge.v1", kind: "rpc_response", response });
        };
        channel.port1.onmessage = (event) => {
          const msg = event.data;
          if (!msg || msg.protocol !== "tock.artifact.bridge.v1") return;
          if (msg.kind === "ready") {
            clearTimeout(readyTimer);
            status.style.display = "none";
            frame.style.visibility = "visible";
          } else if (msg.kind === "report_error") {
            clearTimeout(readyTimer);
            status.style.display = "none";
            frame.style.visibility = "visible";
            fetch(pubApiBase + "/_error", {
              method: "POST",
              headers: { "content-type": "application/json", "x-artifact-secret": secret },
              credentials: "omit",
              referrerPolicy: "no-referrer",
              body: JSON.stringify({
                message: msg.message,
                stack: msg.stack,
                phase: msg.phase,
                source: msg.source || "public_runtime",
                revisionId: msg.revisionId || pub.revisionId,
                revisionNumber: typeof msg.revisionNumber === "number" ? msg.revisionNumber : contextPayload.revisionNumber,
              }),
            }).catch(() => {});
          } else if (msg.kind === "rpc_request" && msg.request) {
            const req = msg.request;
            switch (req.method) {
              case "context":
                replyRpc({ id: req.id, ok: true, result: contextPayload });
                break;
              case "data.read": {
                const slot = req.params?.slot;
                if (!normPerms.datasets.includes(slot)) {
                  replyRpc({ id: req.id, ok: false, code: "permission_denied", message: "Dataset not permitted." });
                } else {
                  const entry = pub.datasets?.[slot];
                  replyRpc({
                    id: req.id,
                    ok: true,
                    result: entry
                      ? { slot, sequence: entry.sequence, snapshot: entry.snapshot, updatedAt: entry.updatedAt }
                      : { slot, sequence: 0, snapshot: null, updatedAt: 0 },
                  });
                }
                break;
              }
              case "data.subscribe":
              case "data.unsubscribe": {
                const slot = req.params?.slot;
                if (!normPerms.datasets.includes(slot)) {
                  replyRpc({ id: req.id, ok: false, code: "permission_denied", message: "Dataset not permitted." });
                } else {
                  replyRpc({ id: req.id, ok: true, result: { subscribed: req.method === "data.subscribe" } });
                }
                break;
              }
              case "db.put": {
                const col = String(req.params?.collection || "");
                if (contextPayload.publicationMode !== "submit" || !contextPayload.submitCollections.includes(col)) {
                  replyRpc({ id: req.id, ok: false, code: "permission_denied", message: "Collection submission not permitted." });
                } else {
                  fetch(pubApiBase + "/db/" + encodeURIComponent(col), {
                    method: "POST",
                    headers: { "content-type": "application/json", "x-artifact-secret": secret },
                    credentials: "omit",
                    referrerPolicy: "no-referrer",
                    body: JSON.stringify({ id: req.params?.id, data: req.params?.data, sortKey: req.params?.sortKey }),
                  })
                    .then(async (r) => {
                      const json = await r.json().catch(() => ({ ok: false, error: "invalid_response" }));
                      if (r.ok && json?.ok) {
                        if (json.receiptId) saveReceipt(col, json.receiptId);
                        replyRpc({ id: req.id, ok: true, result: json });
                      } else {
                        replyRpc({ id: req.id, ok: false, code: json?.error || ("http_" + r.status), message: json?.error || "Submit failed." });
                      }
                    })
                    .catch(() => replyRpc({ id: req.id, ok: false, code: "network_error", message: "Submission failed." }));
                }
                break;
              }
              case "db.query": {
                const col = String(req.params?.collection || "");
                if (!contextPayload.readCollections.includes(col)) {
                  replyRpc({ id: req.id, ok: false, code: "permission_denied", message: "Collection read not permitted." });
                } else {
                  const qs = new URLSearchParams();
                  if (typeof req.params?.limit === "number") qs.set("limit", String(req.params.limit));
                  if (typeof req.params?.offset === "number") qs.set("offset", String(req.params.offset));
                  if (req.params?.order === "asc" || req.params?.order === "desc") qs.set("order", req.params.order);
                  if (typeof req.params?.prefix === "string") qs.set("prefix", req.params.prefix);
                  const headers = { "x-artifact-secret": secret };
                  const ownRcpt = readReceipt(col);
                  if (ownRcpt) headers["x-artifact-receipt"] = ownRcpt;
                  const suffix = qs.toString() ? "?" + qs.toString() : "";
                  fetch(pubApiBase + "/db/" + encodeURIComponent(col) + suffix, {
                    headers,
                    credentials: "omit",
                    referrerPolicy: "no-referrer",
                  })
                    .then(async (r) => {
                      const json = await r.json().catch(() => ({ ok: false, error: "invalid_response" }));
                      replyRpc(r.ok ? { id: req.id, ok: true, result: json } : { id: req.id, ok: false, code: json?.error || "query_failed", message: json?.error || "Query failed." });
                    })
                    .catch(() => replyRpc({ id: req.id, ok: false, code: "network_error", message: "Query failed." }));
                }
                break;
              }
              case "db.get": {
                const col = String(req.params?.collection || "");
                const idOrReceipt = String(req.params?.id || "");
                const allowedCol = contextPayload.submitCollections.includes(col) || contextPayload.readCollections.includes(col);
                if (!allowedCol || !idOrReceipt.startsWith("rcpt_")) {
                  replyRpc({ id: req.id, ok: false, code: "permission_denied", message: "Receipt lookup not permitted." });
                } else {
                  fetch(pubApiBase + "/db/" + encodeURIComponent(col) + "/" + encodeURIComponent(idOrReceipt), {
                    headers: { "x-artifact-secret": secret },
                    credentials: "omit",
                    referrerPolicy: "no-referrer",
                  })
                    .then(async (r) => {
                      const json = await r.json().catch(() => ({ ok: false, error: "invalid_response" }));
                      replyRpc(r.ok ? { id: req.id, ok: true, result: json } : { id: req.id, ok: false, code: json?.error || "not_found", message: json?.error || "Record not found." });
                    })
                    .catch(() => replyRpc({ id: req.id, ok: false, code: "network_error", message: "Lookup failed." }));
                }
                break;
              }
              case "export": {
                if (!normPerms.export) {
                  replyRpc({ id: req.id, ok: false, code: "permission_denied", message: "Export permission not granted." });
                } else {
                  const blob = new Blob([String(req.params?.content ?? "")], { type: String(req.params?.mime || "text/plain") });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = String(req.params?.filename || "export.txt").replace(/[/\\\\]/g, "_").replace(/^\\.+/, "") || "export.txt";
                  a.style.display = "none";
                  document.body.appendChild(a);
                  a.click();
                  a.remove();
                  setTimeout(() => URL.revokeObjectURL(url), 60000);
                  replyRpc({ id: req.id, ok: true, result: { exported: true } });
                }
                break;
              }
              case "state.get":
              case "state.patch":
              case "actions.invoke":
                replyRpc({ id: req.id, ok: false, code: "permission_denied", message: "Read-only publication mode." });
                break;
              default:
                replyRpc({ id: req.id, ok: false, code: "unsupported", message: "Unsupported in publication mode." });
            }
          }
        };
        channel.port1.start();
        frame.addEventListener("load", () => {
          frame.contentWindow.postMessage({ protocol: "tock.artifact.bridge.v1", kind: "handshake", nonce, frameInstanceId: frameId }, "*", [channel.port2]);
          channel.port1.postMessage({
            protocol: "tock.artifact.bridge.v1",
            kind: "init",
            entry: pub.manifest.entry,
            files: pub.files,
            initialDatasets: pub.datasets,
            context: contextPayload,
          });
        }, { once: true });
        frame.srcdoc = templateHtml
          .replace("__TOCK_NONCE__", nonce)
          .replace("__TOCK_FRAME_ID__", frameId)
          .replace('data-reduced-motion="false"', 'data-reduced-motion="' + (reducedMotion ? "true" : "false") + '"');
      }).catch(() => {
        showStatus("This artifact link is unavailable.", true);
      });
    }
  </script>
</body>
</html>`;
  return new Response(method === "HEAD" ? null : html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      // An <iframe srcdoc> inherits its parent document's HTTP CSP (intersected with its own <meta> CSP).
      // Allow the pinned runtime origin + blob: modules/styles/fonts/images here while the inner sandbox <meta> CSP locks connect-src to 'none'.
      "content-security-policy": `default-src 'none'; script-src 'unsafe-inline' blob: ${safeOrigin}; style-src 'unsafe-inline' ${safeOrigin}; font-src ${safeOrigin} data:; img-src 'self' ${safeOrigin} data: blob: https:; connect-src 'self'; frame-src 'self' data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      ...PUBLIC_HEADERS,
      "x-artifact-handle": escapeHtmlAttr(handle),
    },
  });
}
