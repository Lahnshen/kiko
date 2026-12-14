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
const ICON_CAP = 64 * 1024;
const MAX_REDIRECTS = 3;
const TTL_S = 60 * 60 * 24;
const FAIL_TTL_S = 60;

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
    return 80 + sizeBonus;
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

async function consumeHeadResponse(
  input: Response,
  base: URL,
  capBytes = HTML_CAP,
): Promise<Omit<LinkPreview, "url">> {
  const meta: Record<string, string> = {};
  const titleParts: string[] = [];
  const state: {
    icon: { rank: number; href: string } | null;
    inTitle: boolean;
    sawTitle: boolean;
    inBody: boolean;
    headDone: boolean;
  } = {
    icon: null,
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
        if (score >= 0 && (!state.icon || score > state.icon.rank)) {
          state.icon = { rank: score, href };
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

  const tagTitle = titleParts.join("");
  const title = decode(meta["og:title"] ?? meta["twitter:title"] ?? tagTitle) || null;
  return {
    title: title?.slice(0, 300) ?? null,
    site: decode(meta["og:site_name"] ?? "") || base.hostname.replace(/^www\./, ""),
    favicon: state.icon?.href ?? new URL("/favicon.ico", base).href,
    image: resolve(meta["og:image"] ?? meta["twitter:image"], base),
  };
}

export async function parseHead(html: string, base: URL): Promise<Omit<LinkPreview, "url">> {
  return consumeHeadResponse(
    new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
    base,
    HTML_CAP,
  );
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

/** The page's preview, or the bare site when it cannot be read within the timeout. */
export const resolveLink = Effect.fn("Links.resolveLink")(function* (url: URL, fetcher: Fetcher) {
  const preview = yield* Effect.gen(function* () {
    const page = yield* fetchPublic(url, fetcher, "text/html,application/xhtml+xml");
    if (!page) return fallbackPreview(url);
    if (!/html|xml/.test(page.type)) {
      yield* discard(page.response);
      return fallbackPreview(url);
    }
    return { url: url.href, ...(yield* attempt(() => consumeHeadResponse(page.response, page.url, HTML_CAP))) };
  }).pipe(Effect.timeoutOption(TIMEOUT_MS), Effect.orElseSucceed(() => Option.none<LinkPreview>()));
  return Option.getOrElse(preview, () => fallbackPreview(url));
});

const ICON_TYPE = /^image\/(png|x-icon|vnd\.microsoft\.icon|svg\+xml|gif|jpeg|webp|avif)/;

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
  if (!type) return yield* new NoIcon();
  return { body, type } satisfies Icon;
});

/** The site's icon: prefers the page's declared high-res/SVG icon and falls back to /favicon.ico. */
export const resolveIcon = Effect.fn("Links.resolveIcon")(function* (host: string, fetcher: Fetcher) {
  const root = publicUrl(`https://${host}/`);
  if (!root || root.hostname !== host.toLowerCase()) return null;
  const defaultFaviconHref = new URL("/favicon.ico", root).href;
  const declared = yield* Effect.gen(function* () {
    const preview = yield* resolveLink(root, fetcher);
    if (!preview.favicon || preview.favicon === defaultFaviconHref) return yield* new NoIcon();
    return yield* fetchIconCandidate(preview.favicon, fetcher);
  }).pipe(Effect.orElseSucceed(() => null));
  if (declared) return declared;
  return yield* fetchIconCandidate(defaultFaviconHref, fetcher).pipe(
    Effect.map((icon): Icon | null => icon),
    Effect.orElseSucceed(() => null),
  );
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
    `icon:${host}`,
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
