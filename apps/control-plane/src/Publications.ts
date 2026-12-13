import { ARTIFACT_RUNTIME_REV, buildRuntimeImportMap, buildSandboxCsp } from "@kiko/artifact-runtime/sandbox-html";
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

const ensureTable = (db: D1Database) =>
  Effect.promise(() =>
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
  );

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
  return (res.meta?.changes ?? 0) > 0;
});

class PublicationUpstreamUnreachable extends Schema.TaggedError<
  PublicationUpstreamUnreachable,
  { readonly brand: unique symbol }
>()("PublicationUpstreamUnreachable", { cause: Schema.Defect() }) {}

const unavailable = (): Response =>
  Response.json({ ok: false, error: "unavailable" }, { status: 404, headers: PUBLIC_HEADERS });

export const resolve = Effect.fn("Publications.resolve")(function* (
  request: Request,
  db: D1Database,
  handle: string,
) {
  if (!SAFE_HANDLE.test(handle)) return unavailable();
  const auth = request.headers.get("authorization") ?? "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const secret = bearer || (request.headers.get("x-artifact-secret") ?? "").trim();
  if (!secret) return unavailable();

  yield* ensureTable(db);
  const rawRow = yield* Effect.promise(() =>
    db.prepare(`SELECT * FROM artifact_publications_registry WHERE handle = ?1`).bind(handle).first(),
  );
  if (!rawRow) return unavailable();
  const parsed = decodeRegistryRow(rawRow);
  if (parsed._tag === "None") return unavailable();
  const entry = parsed.value;
  if (!FORWARDABLE_ORIGIN.test(entry.backend_origin)) return unavailable();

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

  if (fetched._tag === "Failure" || !fetched.success.ok) {
    return unavailable();
  }
  const body = yield* Effect.promise(() => fetched.success.text());
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", ...PUBLIC_HEADERS },
  });
});

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Minimal zero-cookie viewer shell for direct branded publication links: extracts #secret, strips fragment, loads sandbox. */
export function renderViewerShell(handle: string, origin: string): Response {
  if (!SAFE_HANDLE.test(handle)) {
    return new Response("Unavailable", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", ...PUBLIC_HEADERS } });
  }
  const runtimeOrigin = origin.replace(/\/$/, "");
  const runtimeBase = `${runtimeOrigin}/artifact-runtime/v1`;
  const importMapJson = JSON.stringify(buildRuntimeImportMap(runtimeBase));
  const sandboxCsp = buildSandboxCsp(runtimeOrigin);
  const html = `<!doctype html>
<html lang="en" data-theme="lighter" data-accent="dusk">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Tock Artifact</title>
  <style>
    html, body { margin: 0; padding: 0; height: 100%; background: #141414; color: #f3f3f3; font-family: ui-sans-serif, system-ui, sans-serif; }
    #status { padding: 24px; font-size: 14px; color: #9a9a9a; }
    iframe { width: 100%; height: 100%; border: 0; display: none; }
  </style>
</head>
<body>
  <div id="status">Loading artifact…</div>
  <iframe id="sandbox" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
  <script type="module">
    const handle = ${JSON.stringify(handle)};
    const runtimeBase = ${JSON.stringify(runtimeBase)};
    const runtimeQuery = ${JSON.stringify(`?r=${ARTIFACT_RUNTIME_REV}`)};
    const importMap = ${JSON.stringify(importMapJson)};
    const sandboxCsp = ${JSON.stringify(sandboxCsp)};
    const rawHash = location.hash ? location.hash.slice(1) : "";
    if (location.hash) history.replaceState(null, "", location.pathname + location.search);
    const secret = rawHash.includes("=") ? (new URLSearchParams(rawHash).get("secret") || "").trim() : rawHash.trim();
    const status = document.getElementById("status");
    const frame = document.getElementById("sandbox");
    if (!secret) {
      status.textContent = "This artifact link is unavailable.";
    } else {
      fetch("/api/pub/" + encodeURIComponent(handle), {
        headers: { "x-artifact-secret": secret },
        credentials: "omit",
        referrerPolicy: "no-referrer",
      }).then(async (res) => {
        if (!res.ok) { status.textContent = "This artifact link is unavailable."; return; }
        const pub = await res.json();
        document.title = pub.title || "Tock Artifact";
        const nonce = crypto.randomUUID();
        const frameId = crypto.randomUUID();
        const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
        const channel = new MessageChannel();
        channel.port1.onmessage = (event) => {
          const msg = event.data;
          if (!msg || msg.protocol !== "tock.artifact.bridge.v1") return;
          if (msg.kind === "report_error") {
            status.textContent = "Artifact error: " + (msg.message || "Unable to render artifact.");
            status.style.display = "block";
          } else if (msg.kind === "ready") {
            status.style.display = "none";
            frame.style.display = "block";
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
            context: {
              artifactId: pub.artifactId,
              revisionId: pub.revisionId,
              mode: "publication",
              theme: "lighter",
              accent: "dusk",
              surface: "standalone",
              reducedMotion,
              locale: navigator.language || "en-US",
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
              permissions: pub.manifest.permissions,
            },
          });
          status.style.display = "none";
          frame.style.display = "block";
        }, { once: true });
        const safeCsp = sandboxCsp.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
        frame.srcdoc = '<!doctype html><html lang="en" data-theme="lighter" data-accent="dusk" data-surface="standalone" data-reduced-motion="' + (reducedMotion ? "true" : "false") + '" data-nonce="' + nonce + '" data-frame-id="' + frameId + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="' + safeCsp + '"><link rel="stylesheet" href="' + runtimeBase + '/ui-sdk-layer.css' + runtimeQuery + '"><link rel="stylesheet" href="' + runtimeBase + '/ui-sdk-web.css' + runtimeQuery + '"><link rel="stylesheet" href="' + runtimeBase + '/yuki-ui-sdk.css' + runtimeQuery + '"><script type="importmap">' + importMap + '<\\/script></head><body><div id="root"></div><script type="module" src="' + runtimeBase + '/bootstrap.js' + runtimeQuery + '"><\\/script></body></html>';
      }).catch(() => {
        status.textContent = "This artifact link is unavailable.";
      });
    }
  </script>
</body>
</html>`;
  const safeOrigin = runtimeOrigin.replace(/[\r\n;]/g, "");
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      // An <iframe srcdoc> inherits its parent document's HTTP CSP (intersected with its own <meta> CSP).
      // Allow the pinned runtime origin + blob: modules/styles/fonts/images here while the inner sandbox <meta> CSP locks connect-src to 'none'.
      "content-security-policy": `default-src 'none'; script-src 'unsafe-inline' blob: ${safeOrigin}; style-src 'unsafe-inline' ${safeOrigin}; font-src ${safeOrigin} data:; img-src data: blob:; connect-src 'self'; frame-src 'self' data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      ...PUBLIC_HEADERS,
      "x-artifact-handle": escapeHtmlAttr(handle),
    },
  });
}
