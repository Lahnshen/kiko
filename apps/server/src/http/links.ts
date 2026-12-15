import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { attachmentDisposition, publicUrl, readCapped } from "../lib/http.js";
export { publicUrl };
import { decodeEntities } from "../lib/text.js";

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export interface LinkPreview {
  url: string;
  title: string | null;
  site: string;
  favicon: string | null;
  image: string | null;
}

const TIMEOUT_MS = 3000;
const HTML_CAP = 256 * 1024;
const ICON_CAP = 256 * 1024;
const MAX_ICON_CANDIDATES = 6;
const MAX_REDIRECTS = 3;
const TTL_S = 60 * 60 * 24;
const FAIL_TTL_S = 60;

const SHARED_PARENT_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "co.jp",
  "ne.jp",
  "or.jp",
  "co.kr",
  "co.in",
  "com.br",
  "com.cn",
  "com.hk",
  "com.sg",
  "com.tw",
  "com.mx",
  "github.io",
  "gitlab.io",
  "workers.dev",
  "pages.dev",
  "vercel.app",
  "netlify.app",
  "railway.app",
  "fly.dev",
  "onrender.com",
  "herokuapp.com",
  "supabase.co",
  "firebaseapp.com",
  "web.app",
  "appspot.com",
  "azurewebsites.net",
  "cloudfront.net",
  "amazonaws.com",
  "r2.dev",
  "ngrok.io",
  "ngrok-free.app",
  "trycloudflare.com",
  "deno.dev",
  "replit.app",
  "lovable.app",
]);

function parentDomainOf(host: string): string | null {
  const lower = host.toLowerCase();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(lower)) return null;
  const labels = lower.split(".").filter(Boolean);
  if (labels.length < 3) return null;
  const root = labels.slice(-2).join(".");
  if (SHARED_PARENT_SUFFIXES.has(root)) return null;
  return root;
}

const decode = (text: string): string => decodeEntities(text).replace(/\s+/g, " ").trim();

const resolve = (href: string | undefined, base: URL) => {
  if (!href) return null;
  try {
    const url = new URL(decode(href), base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
};

const ICON_REL_SET = new Set(["icon", "shortcut icon", "apple-touch-icon", "apple-touch-icon-precomposed"]);

function scoreIconLink(rel: string, type: string, sizes: string, href: string): number {
  const lowerRel = rel.toLowerCase().trim();
  if (!ICON_REL_SET.has(lowerRel)) return -1;
  const lowerType = type.toLowerCase().trim();
  if (lowerType === "image/svg+xml" || /\.svg(?:$|\?)/i.test(href)) return 100;
  let maxDim = 0;
  for (const token of sizes.toLowerCase().split(/\s+/)) {
    const m = /^(\d+)x(\d+)$/.exec(token);
    if (m) maxDim = Math.max(maxDim, Math.min(Number(m[1]), Number(m[2])));
  }
  const sizeBonus = maxDim >= 128 ? 15 : maxDim >= 64 ? 10 : maxDim >= 32 ? 5 : 0;
  if (lowerRel === "apple-touch-icon" || lowerRel === "apple-touch-icon-precomposed") {
    return 88 + Math.min(10, sizeBonus);
  }
  return (maxDim >= 64 ? 75 : 50) + sizeBonus;
}

function capStream(
  body: ReadableStream<Uint8Array>,
  cap: number,
  shouldStop: () => boolean,
): { stream: ReadableStream<Uint8Array>; cancel: () => Promise<void> } {
  const reader = body.getReader();
  let total = 0;
  let cancelled = false;
  const cancelUpstream = async () => {
    if (cancelled) return;
    cancelled = true;
    await reader.cancel().catch(() => undefined);
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled || shouldStop() || total >= cap) {
        await cancelUpstream();
        controller.close();
        return;
      }
      const { done, value } = await reader.read();
      if (done || !value) {
        controller.close();
        return;
      }
      const remaining = cap - total;
      if (value.byteLength >= remaining) {
        controller.enqueue(value.subarray(0, remaining));
        total = cap;
        await cancelUpstream();
        controller.close();
        return;
      }
      total += value.byteLength;
      controller.enqueue(value);
    },
    async cancel() {
      await cancelUpstream();
    },
  });
  return { stream, cancel: cancelUpstream };
}

interface ParsedHead extends Omit<LinkPreview, "url"> {
  readonly icons: readonly string[];
}

async function consumeHeadResponse(
  input: Response,
  base: URL,
  capBytes = HTML_CAP,
): Promise<ParsedHead> {
  const meta: Record<string, string> = {};
  const titleParts: string[] = [];
  const state: {
    icons: Map<string, number>;
    inTitle: boolean;
    sawTitle: boolean;
    inBody: boolean;
    headDone: boolean;
  } = {
    icons: new Map(),
    inTitle: false,
    sawTitle: false,
    inBody: false,
    headDone: false,
  };

  const capped = input.body ? capStream(input.body, capBytes, () => state.headDone) : null;
  const response = capped
    ? new Response(capped.stream, { headers: input.headers })
    : new Response("", { headers: input.headers });

  const transformed = new HTMLRewriter()
    .on("head", {
      element(el) {
        el.onEndTag(() => {
          state.headDone = true;
        });
      },
    })
    .on("body", {
      element() {
        state.inBody = true;
        state.headDone = true;
      },
    })
    .on("meta", {
      element(el) {
        if (state.inBody) return;
        const key = (el.getAttribute("property") ?? el.getAttribute("name") ?? "").toLowerCase();
        const content = el.getAttribute("content");
        if (key && content !== null && !(key in meta)) meta[key] = content;
      },
    })
    .on("link", {
      element(el) {
        if (state.inBody) return;
        const href = resolve(el.getAttribute("href") ?? undefined, base);
        if (!href) return;
        const score = scoreIconLink(
          el.getAttribute("rel") ?? "",
          el.getAttribute("type") ?? "",
          el.getAttribute("sizes") ?? "",
          href,
        );
        if (score >= 0) {
          const prev = state.icons.get(href);
          if (prev === undefined || score > prev) {
            state.icons.set(href, score);
          }
        }
      },
    })
    .on("title", {
      element(el) {
        if (state.inBody || state.sawTitle) return;
        state.inTitle = true;
        el.onEndTag(() => {
          state.inTitle = false;
          state.sawTitle = true;
        });
      },
      text(chunk) {
        if (state.inTitle && !state.inBody) titleParts.push(chunk.text);
      },
    })
    .transform(response);

  const reader = transformed.body?.getReader();
  if (reader) {
    try {
      for (;;) {
        if (state.headDone) {
          await reader.cancel().catch(() => undefined);
          break;
        }
        const { done } = await reader.read();
        if (done) break;
      }
    } finally {
      reader.releaseLock();
      await capped?.cancel();
    }
  } else {
    await capped?.cancel();
  }

  const rankedIcons = [...state.icons.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_ICON_CANDIDATES)
    .map(([href]) => href);
  const tagTitle = titleParts.join("");
  const title = decode(meta["og:title"] ?? meta["twitter:title"] ?? tagTitle) || null;
  return {
    title: title?.slice(0, 300) ?? null,
    site: decode(meta["og:site_name"] ?? "") || base.hostname.replace(/^www\./, ""),
    favicon: rankedIcons[0] ?? new URL("/favicon.ico", base).href,
    image: resolve(meta["og:image"] ?? meta["twitter:image"], base),
    icons: rankedIcons,
  };
}

export async function parseHead(html: string, base: URL): Promise<Omit<LinkPreview, "url">> {
  const { icons: _icons, ...preview } = await consumeHeadResponse(
    new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
    base,
    HTML_CAP,
  );
  return preview;
}

class LinkFetchFailed extends Schema.TaggedError<LinkFetchFailed, { readonly brand: unique symbol }>()("LinkFetchFailed", {
  cause: Schema.Defect(),
}) {}

const attempt = <A>(run: (signal: AbortSignal) => PromiseLike<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new LinkFetchFailed({ cause }) });

const discard = (response: Response) => Effect.promise(async () => void (await response.body?.cancel().catch(() => undefined)));

const fetchPublic = Effect.fnUntraced(function* (start: URL, fetcher: Fetcher, accept: string) {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const fetched = yield* Effect.option(
      attempt((signal) => fetcher(url.href, { redirect: "manual", signal, headers: { accept, "user-agent": "KikoLinkPreview/1.0" } })),
    );
    if (Option.isNone(fetched)) return null;
    const response = fetched.value;
    if (response.status >= 300 && response.status < 400) {
      yield* discard(response);
      const next = publicUrl(resolve(response.headers.get("location") ?? "", url) ?? "");
      if (!next) return null;
      url = next;
      continue;
    }
    if (!response.ok) {
      yield* discard(response);
      return null;
    }
    return { url, response, type: (response.headers.get("content-type") ?? "").toLowerCase() };
  }
  return null;
});

const fallbackPreview = (url: URL): LinkPreview => ({
  url: url.href,
  title: null,
  site: url.hostname.replace(/^www\./, ""),
  favicon: new URL("/favicon.ico", url).href,
  image: null,
});

const resolveHead = Effect.fnUntraced(function* (url: URL, fetcher: Fetcher) {
  const page = yield* fetchPublic(url, fetcher, "text/html,application/xhtml+xml");
  if (!page) return null;
  if (!/html|xml/.test(page.type)) {
    yield* discard(page.response);
    return null;
  }
  return yield* attempt(() => consumeHeadResponse(page.response, page.url, HTML_CAP));
});

/** The page's preview, or the bare site when it cannot be read within the timeout. */
export const resolveLink = Effect.fn("Links.resolveLink")(function* (url: URL, fetcher: Fetcher) {
  const preview = yield* Effect.gen(function* () {
    const head = yield* resolveHead(url, fetcher);
    if (!head) return fallbackPreview(url);
    const { icons: _icons, ...rest } = head;
    return { url: url.href, ...rest };
  }).pipe(Effect.timeoutOption(TIMEOUT_MS), Effect.orElseSucceed(() => Option.none<LinkPreview>()));
  return Option.getOrElse(preview, () => fallbackPreview(url));
});

const ICON_TYPE = /^image\/(png|x-icon|vnd\.microsoft\.icon|svg\+xml|gif|jpeg|webp|avif)/;
const textDecoder = new TextDecoder();

function looksLikeValidIconBody(body: Uint8Array, type: string): boolean {
  const prefix = textDecoder.decode(body.subarray(0, 512)).trimStart();
  if (/^<(?:!doctype\s+html|html[\s>])/i.test(prefix)) return false;
  if (type === "image/svg+xml") {
    return /<svg[\s>]/i.test(prefix);
  }
  return true;
}

type Icon = { readonly body: Uint8Array; readonly type: string };

class NoIcon extends Schema.TaggedError<NoIcon, { readonly brand: unique symbol }>()("NoIcon", {}) {}

const fetchIconCandidate = Effect.fnUntraced(function* (href: string, fetcher: Fetcher) {
  const target = publicUrl(href);
  if (!target) return yield* new NoIcon();
  const fetched = yield* fetchPublic(target, fetcher, "image/*").pipe(Effect.timeoutOption(TIMEOUT_MS), Effect.map(Option.flatMap(Option.fromNullishOr)));
  if (Option.isNone(fetched)) return yield* new NoIcon();
  const { response, type: contentType } = fetched.value;
  const declaredLen = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredLen) && declaredLen > ICON_CAP) {
    yield* discard(response);
    return yield* new NoIcon();
  }
  const body = yield* readCapped(response.body, ICON_CAP).pipe(Effect.orElseSucceed(() => null));
  if (!body || body.byteLength === 0) return yield* new NoIcon();
  const type =
    ICON_TYPE.exec(contentType)?.[0] ??
    (/\.ico$/i.test(target.pathname) && /^(application\/octet-stream)?$/.test(contentType.split(";")[0]!) ? "image/x-icon" : null);
  if (!type || !looksLikeValidIconBody(body, type)) return yield* new NoIcon();
  return { body, type } satisfies Icon;
});

const resolveHostIcon = Effect.fnUntraced(function* (host: string, fetcher: Fetcher) {
  const root = publicUrl(`https://${host}/`);
  if (!root || root.hostname !== host.toLowerCase()) return null;
  const declaredIcons = yield* resolveHead(root, fetcher).pipe(
    Effect.timeoutOption(TIMEOUT_MS),
    Effect.map((opt) => (Option.isSome(opt) && opt.value ? opt.value.icons : [])),
    Effect.orElseSucceed(() => [] as readonly string[]),
  );
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (href: string) => {
    if (candidates.length >= MAX_ICON_CANDIDATES || seen.has(href)) return;
    seen.add(href);
    candidates.push(href);
  };
  for (const href of declaredIcons) addCandidate(href);
  addCandidate(new URL("/apple-touch-icon.png", root).href);
  addCandidate(new URL("/favicon.ico", root).href);

  for (const href of candidates) {
    const icon = yield* fetchIconCandidate(href, fetcher).pipe(
      Effect.map((value): Icon | null => value),
      Effect.orElseSucceed(() => null),
    );
    if (icon) return icon;
  }
  return null;
});

/** The site's icon: tries ranked declared icons, common fallbacks, and (for API/MCP subdomains) the parent domain. */
export const resolveIcon = Effect.fn("Links.resolveIcon")(function* (host: string, fetcher: Fetcher) {
  const direct = yield* resolveHostIcon(host, fetcher);
  if (direct) return direct;
  const parent = parentDomainOf(host);
  if (!parent || parent === host.toLowerCase()) return null;
  return yield* resolveHostIcon(parent, fetcher);
});

function withPrivateCacheControl(response: Response): Response {
  const cc = response.headers.get("cache-control");
  if (!cc || !/\bpublic\b/i.test(cc)) return response;
  const headers = new Headers(response.headers);
  headers.set("cache-control", cc.replace(/\bpublic\b/gi, "private"));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const cached = Effect.fnUntraced(function* (
  key: string,
  cache: Cache | null,
  make: Effect.Effect<Response>,
  waitUntil?: (p: Promise<unknown>) => void,
) {
  const request = new Request(`https://kiko-link.cache/${encodeURIComponent(key)}`);
  const hit = cache ? yield* Effect.promise(() => cache.match(request)) : undefined;
  if (hit) return withPrivateCacheControl(hit);
  const response = yield* make;
  if (cache) {
    const stored = cache.put(request, response.clone()).catch(() => undefined);
    if (waitUntil) waitUntil(stored);
    else yield* Effect.promise(() => stored);
  }
  return withPrivateCacheControl(response);
});

export const handleLink = Effect.fn("Links.handle")(function* (
  url: URL,
  fetcher: Fetcher,
  cache: Cache | null,
  waitUntil?: (p: Promise<unknown>) => void,
) {
  if (url.pathname === "/api/link") {
    const target = publicUrl(url.searchParams.get("url") ?? "");
    if (!target) return Response.json({ ok: false, error: "invalid_url" }, { status: 400 });
    return yield* cached(
      `page:${target.href}`,
      cache,
      Effect.map(resolveLink(target, fetcher), (preview) =>
        Response.json(preview, { headers: { "cache-control": `public, max-age=${preview.title ? TTL_S : FAIL_TTL_S}` } }),
      ),
      waitUntil,
    );
  }
  const host = (url.searchParams.get("host") ?? "").toLowerCase();
  if (!/^[a-z0-9.-]{1,253}$/.test(host)) return Response.json({ ok: false, error: "invalid_host" }, { status: 400 });
  return yield* cached(
    `icon:v2:${host}`,
    cache,
    Effect.map(resolveIcon(host, fetcher), (icon) => {
      if (!icon) return new Response(null, { status: 404, headers: { "cache-control": `public, max-age=${FAIL_TTL_S}` } });
      const active = icon.type.split(";")[0]!.trim().toLowerCase() === "image/svg+xml";
      return new Response(icon.body, {
        headers: {
          "content-type": icon.type,
          "cache-control": `public, max-age=${TTL_S}`,
          "x-content-type-options": "nosniff",
          ...(active ? { "content-disposition": attachmentDisposition("icon.svg"), "content-security-policy": "sandbox; default-src 'none'" } : {}),
        },
      });
    }),
    waitUntil,
  );
});
