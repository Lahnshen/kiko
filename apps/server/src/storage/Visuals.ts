import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { DoStorage } from "../platform/DoStorage.js";
import * as Clock from "effect/Clock";
import {
  extractInlineScripts,
  HTML_RENDER_MAX_HEIGHT,
  HTML_RENDER_MIN_HEIGHT,
  validateHtmlRender,
  type HtmlRenderMeta,
} from "@kiko/protocol/html-render";
import { newVisualId } from "@kiko/protocol";
import { constantTimeEqual, createHmacTokenCodec } from "../lib/crypto.js";
import { escapeHtml } from "../lib/text.js";

const MAX_STORED_VISUALS = 100;
const MAX_CACHED_VISUALS = 8;
const ROUGH_JS_PATH = "/vendor/rough.js?v=4.6.6";

export interface ShareTokenPayload {
  readonly owner: string;
  readonly visualId: string;
  readonly nonce: string;
  readonly exp?: number;
}

export interface HtmlVisualRecord extends HtmlRenderMeta {
  readonly channelId: string | null;
  readonly html: string;
  readonly shareToken?: string | null;
}

function validateShareTokenPayload(value: unknown): ShareTokenPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const parsed = value as Partial<ShareTokenPayload>;
  if (
    typeof parsed.owner !== "string" ||
    !parsed.owner ||
    typeof parsed.visualId !== "string" ||
    !parsed.visualId ||
    typeof parsed.nonce !== "string" ||
    !parsed.nonce
  ) {
    return null;
  }
  if (
    parsed.exp !== undefined &&
    (typeof parsed.exp !== "number" || !Number.isFinite(parsed.exp))
  ) {
    return null;
  }
  return {
    owner: parsed.owner,
    visualId: parsed.visualId,
    nonce: parsed.nonce,
    ...(parsed.exp !== undefined ? { exp: parsed.exp } : {}),
  };
}

const shareTokenCodec = createHmacTokenCodec<ShareTokenPayload>({
  domain: "kiko-share-page-v1",
  validate: validateShareTokenPayload,
});

export async function signShareToken(payload: ShareTokenPayload, secret: string): Promise<string> {
  if (!secret.trim()) {
    throw new Error("share_signing_key_required");
  }
  return shareTokenCodec.sign(payload, secret);
}

export async function verifyShareToken(
  token: string,
  secret: string,
  nowMs: number,
): Promise<ShareTokenPayload | null> {
  if (!secret.trim()) return null;
  const parsed = await shareTokenCodec.verify(token, secret);
  if (!parsed) return null;
  if (parsed.exp !== undefined && nowMs > parsed.exp) {
    return null;
  }
  return parsed;
}

const BASE_CSS =
  "html{box-sizing:border-box;padding:8px;background:transparent;color:var(--foreground,#f4f4f6);font-family:var(--font-sans,system-ui,-apple-system,sans-serif);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;overflow-x:hidden;scrollbar-width:none}" +
  "html::-webkit-scrollbar{display:none}body{margin:0;padding:0;background:transparent}*,*::before,*::after{box-sizing:inherit}code,kbd,pre,samp{font-family:var(--font-mono,ui-monospace,monospace)}" +
  ":where(:focus-visible){outline:2px solid var(--ring,var(--accent))}:focus-visible{outline-width:2px!important;outline-offset:-2px!important}";

// Port of t3code's CONTAINED_SCROLL_INTO_VIEW (packages/shared/src/htmlRender.ts:450 @66526def):
// keeps element focus / scrollIntoView inside inline frames from hijacking the outer chat timeline scroller.
const CONTAINED_SCROLL_INTO_VIEW = `Element.prototype.scrollIntoView=function(v){var o=v!==null&&(typeof v==="object"||typeof v==="function")?v:{block:v===undefined||v===null||v?"start":"end"},B=o.block||"start",I=o.inline||"nearest",H=o.behavior||"auto",m=function(z){return parseFloat(z)||0;},g=getComputedStyle(this),r=this.getBoundingClientRect(),t=r.top-m(g.scrollMarginTop),b=r.bottom+m(g.scrollMarginBottom),l=r.left-m(g.scrollMarginLeft),R=r.right+m(g.scrollMarginRight),x=0,y=0,e=this,f=g.position==="fixed",d=function(a,z,lo,hi,k){var L=z-a>hi-lo;return k==="start"?a-lo:k==="end"?z-hi:k==="center"?(a+z-lo-hi)/2:a<lo&&z>hi?0:a<lo?L?z-hi:a-lo:z>hi?L?a-lo:z-hi:0;},w=function(top,left,c,s,go){var p=function(n){return m(s["scrollPadding"+n]);},n=s.direction==="rtl"?c.clientWidth-c.scrollWidth:0,dy=d(t-y,b-y,top+p("Top"),top+c.clientHeight-p("Bottom"),B),dx=d(l-x,R-x,left+p("Left"),left+c.clientWidth-p("Right"),I);dy=Math.max(-c.scrollTop,Math.min(c.scrollHeight-c.clientHeight-c.scrollTop,dy));dx=Math.max(n-c.scrollLeft,Math.min(n+c.scrollWidth-c.clientWidth-c.scrollLeft,dx));if(dx||dy)go({left:dx,top:dy,behavior:H});x+=dx;y+=dy;},u=document.scrollingElement||document.documentElement;while(!f){e=e.parentElement||(e.getRootNode&&e.getRootNode().host);if(!e)break;if(e===u||e===document.documentElement)continue;var h=getComputedStyle(document.documentElement),s=getComputedStyle(e),c=e.getBoundingClientRect();if(e===document.body&&h.overflowX+h.overflowY==="visiblevisible")continue;if(/auto|scroll|hidden/.test(s.overflowX+s.overflowY))w(c.top+e.clientTop,c.left+e.clientLeft,e,s,e.scrollBy.bind(e));f=s.position==="fixed";}if(!f)w(0,0,u,getComputedStyle(u),window.scrollBy.bind(window));};`;

/**
 * Bootstrap injected into served HTML visuals, modeled 1:1 on t3code's HtmlRenderDocument:
 * - synchronously parses #kiko-theme=<json> before <body> paints (zero 1-frame light/dark flash)
 * - strips the theme hash cleanly via replaceState
 * - applies live theme updates via postMessage
 * - contains scrollIntoView when #kiko-contain-scroll is present
 * - opens external https links safely in a new tab (noopener)
 * - reports exact content height via ResizeObserver
 * - forwards Escape and Cmd/Ctrl chords to host
 */
const BRIDGE_SCRIPT = `<style id="kiko-theme">${BASE_CSS}</style><script>(function(){
var s=document.getElementById("kiko-theme"),base=${JSON.stringify(BASE_CSS)};
var containScroll=/[#&]kiko-contain-scroll(?:&|$)/.test(location.hash);
function applyTheme(t){
  if(!t||typeof t!=="object"||!s)return;
  var scheme=t.scheme==="light"?"light":"dark";
  var css=":root{color-scheme:"+scheme+";";
  if(t.vars&&typeof t.vars==="object"){
    for(var k in t.vars){
      if(/^--[a-z0-9-]+$/i.test(k))css+=k+":"+String(t.vars[k]).replace(/[;{}<>]/g,"")+";";
    }
  }
  s.textContent=css+"}"+base;
  document.documentElement.style.colorScheme=scheme;
  window.dispatchEvent(new CustomEvent("themechange",{detail:t}));
}
try{
  var m=/[#&]kiko-theme=([^&]*)/.exec(location.hash);
  if(m){
    applyTheme(JSON.parse(decodeURIComponent(m[1])));
    try{history.replaceState(history.state,"",location.pathname+location.search);}catch(e){}
  }
}catch(e){}
document.addEventListener("click",function(e){
  var l=e.isTrusted?e.composedPath().find(function(t){return t&&t.matches&&t.matches("a[href]");}):null,u;
  if(!l)return;
  try{u=new URL(l.getAttribute("href"),document.baseURI);}catch(x){return;}
  if(!/^https?:$/.test(u.protocol)||u.href.split("#")[0]===location.href.split("#")[0])return;
  l.setAttribute("target","_blank");
  l.setAttribute("rel","noopener noreferrer");
},true);
if(window.parent!==window&&containScroll){${CONTAINED_SCROLL_INTO_VIEW}}
var lastH=0;
function report(){
  var r=document.documentElement,b=document.body;if(!b)return;
  var h=Math.ceil(Math.max(b.scrollHeight,b.offsetHeight,r.scrollHeight>r.clientHeight?r.scrollHeight:r.getBoundingClientRect().height));
  if(h>0&&h!==lastH){lastH=h;parent.postMessage({kikoHtml:1,type:"height",height:h},"*");}
}
window.addEventListener("message",function(e){
  var d=e.data;if(!d||d.kikoHtml!==1)return;
  if(d.type==="theme")applyTheme(d.theme);
  if(d.type==="measure")report();
});
window.addEventListener("keydown",function(e){
  if(e.key==="Escape"||e.metaKey||e.ctrlKey){
    parent.postMessage({kikoHtml:1,type:"key",key:e.key,code:e.code,metaKey:e.metaKey,ctrlKey:e.ctrlKey,shiftKey:e.shiftKey,altKey:e.altKey},"*");
  }
});
if(typeof ResizeObserver!=="undefined"){
  var ro=new ResizeObserver(report);
  ro.observe(document.documentElement);
  window.addEventListener("DOMContentLoaded",function(){if(document.body)ro.observe(document.body);report();});
}
window.addEventListener("load",report);
parent.postMessage({kikoHtml:1,type:"ready"},"*");
})();</script>`;

// 1:1 port of t3code's blankNonMarkup (packages/shared/src/htmlRender.ts:497-521 @66526def):
// Blanks comments, raw text elements, and <template> contents without shifting offsets so the
// head injector never injects inside a script string, comment, or template.
function blankNonMarkup(html: string): string {
  const scan = html.replace(
    /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)|<plaintext\b[\s\S]*$/gi,
    (match) => " ".repeat(match.length),
  );
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let at = 0;
  for (const match of scan.matchAll(/<(\/?)template(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/gi)) {
    if (!match[1]) {
      if (depth++ === 0) start = match.index;
    } else if (depth > 0 && --depth === 0) {
      const end = match.index + match[0].length;
      parts.push(scan.slice(at, start), " ".repeat(end - start));
      at = end;
    }
  }
  if (depth > 0) {
    parts.push(scan.slice(at, start), " ".repeat(scan.length - start));
    at = scan.length;
  }
  parts.push(scan.slice(at));
  return parts.join("");
}

function hasViewportMeta(markup: string): boolean {
  for (const [, attrs = ""] of markup.matchAll(/<meta(?=[\s/])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi)) {
    for (const [, attrName, doubleQuoted, singleQuoted, unquoted] of attrs.matchAll(
      /([^\s"'/<=>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
    )) {
      if (attrName?.toLowerCase() === "name") {
        const value = doubleQuoted ?? singleQuoted ?? unquoted;
        if (value?.toLowerCase() === "viewport") return true;
        break;
      }
    }
  }
  return false;
}

function bootstrapMarkup(
  scan: string,
  rawHtml: string,
  safeTitle: string,
  roughUrl?: string,
): string {
  const safeRoughUrl =
    roughUrl && /^https?:\/\/[^\s"'<>]+$/.test(roughUrl) ? escapeHtml(roughUrl) : undefined;
  const scripts = safeRoughUrl ? extractInlineScripts(rawHtml) : [];
  const needsRough =
    Boolean(safeRoughUrl) &&
    scripts.some((s) => /\brough\s*(?:\.|\[)|\bwindow\s*\.\s*rough\b/.test(s.code)) &&
    !/<script[^>]+rough/i.test(scan);
  return [
    /<meta\s[^<>]*charset/i.test(scan.slice(0, 4096)) ? "" : '<meta charset="utf-8">',
    hasViewportMeta(scan)
      ? ""
      : '<meta name="viewport" content="width=device-width,initial-scale=1">',
    /<title[\s>]/i.test(scan) ? "" : `<title>${safeTitle}</title>`,
    BRIDGE_SCRIPT,
    needsRough && safeRoughUrl ? `<script src="${safeRoughUrl}"></script>` : "",
  ].join("");
}

/** 1:1 port of t3code's injectHtmlRenderBootstrap (packages/shared/src/htmlRender.ts:523-542 @66526def). */
export function wrapHtmlVisualDocument(
  title: string,
  html: string,
  opts?: { readonly roughUrl?: string },
): string {
  const safeTitle = escapeHtml(title);
  const trimmed = html.trim();
  const scan = blankNonMarkup(trimmed);
  const markup = bootstrapMarkup(scan, trimmed, safeTitle, opts?.roughUrl);
  const headOpen = /<head(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length;
    return trimmed.slice(0, at) + markup + trimmed.slice(at);
  }
  const htmlOpen = /<html(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(scan);
  if (htmlOpen) {
    const at = htmlOpen.index + htmlOpen[0].length;
    return `${trimmed.slice(0, at)}<head>${markup}</head>${trimmed.slice(at)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(trimmed);
  if (doctype) {
    const at = doctype[0].length;
    return `${trimmed.slice(0, at)}<head>${markup}</head>${trimmed.slice(at)}`;
  }
  return `<!doctype html><html><head>${markup}</head><body>${trimmed}</body></html>`;
}

export class Visuals extends Context.Service<
  Visuals,
  {
    readonly get: (id: string) => Effect.Effect<HtmlVisualRecord | undefined>;
    readonly renderDocument: (
      id: string,
      origin?: string,
      expectedNonce?: string,
    ) => Effect.Effect<{ readonly document: string; readonly version: number } | null>;
    readonly setShareToken: (
      id: string,
      nonce: string | null,
    ) => Effect.Effect<HtmlVisualRecord | null>;
    readonly createShareToken: (
      visualId: string,
      owner: string,
      masterKey: string,
      ttlSeconds?: number,
    ) => Effect.Effect<{ readonly token: string; readonly urlPath: string; readonly exp?: number }>;
    readonly upsert: (input: {
      id?: string;
      channelId?: string | null;
      title: string;
      html: string;
      height?: number;
    }) => Effect.Effect<
      | { readonly ok: true; readonly visual: HtmlVisualRecord }
      | { readonly ok: false; readonly problems: readonly string[] }
    >;
  }
>()("@kiko/server/storage/Visuals") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const random = yield* SecureRandom.SecureRandom;
  // Bounded LRU over full visual documents; rows are loaded one at a time on demand so the
  // service never pins the whole visuals table (up to 100 full HTML documents) in DO memory.
  const cache = new Map<string, HtmlVisualRecord>();

  function cacheGet(id: string): HtmlVisualRecord | undefined {
    const cached = cache.get(id);
    if (!cached) return undefined;
    cache.delete(id);
    cache.set(id, cached);
    return cached;
  }

  function cacheSet(record: HtmlVisualRecord): void {
    cache.delete(record.id);
    cache.set(record.id, record);
    while (cache.size > MAX_CACHED_VISUALS) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function readVisual(id: string): HtmlVisualRecord | undefined {
    const row = sql
      .exec(
        `SELECT id, channel_id, title, html, height, version, updated_at, share_token
         FROM tock_html_visuals WHERE id = ?`,
        id,
      )
      .toArray()[0];
    return row ? mapRow(row) : undefined;
  }

  function pruneExcessVisuals(): void {
    const countRow = sql
      .exec<{ total: number }>(`SELECT COUNT(*) AS total FROM tock_html_visuals`)
      .toArray()[0];
    if (Number(countRow?.total ?? 0) <= MAX_STORED_VISUALS) return;
    const removed = sql
      .exec<{ id: string }>(
        `DELETE FROM tock_html_visuals
         WHERE id NOT IN (
           SELECT id FROM tock_html_visuals
           ORDER BY updated_at DESC, id DESC
           LIMIT ?
         )
         RETURNING id`,
        MAX_STORED_VISUALS,
      )
      .toArray();
    for (const row of removed) cache.delete(String(row.id));
  }

  const get = Effect.fn("Visuals.get")((id: string) =>
    Effect.sync((): HtmlVisualRecord | undefined => {
      const cached = cacheGet(id);
      if (cached) return cached;
      const found = readVisual(id);
      if (found) cacheSet(found);
      return found;
    }),
  );

  const renderDocument = Effect.fn("Visuals.renderDocument")(function* (
    id: string,
    origin?: string,
    expectedNonce?: string,
  ): Effect.fn.Return<{ readonly document: string; readonly version: number } | null> {
    const found = yield* get(id);
    if (!found) return null;
    if (expectedNonce !== undefined) {
      if (!found.shareToken || !constantTimeEqual(found.shareToken, expectedNonce)) {
        return null;
      }
    }
    const roughUrl = origin ? `${origin.replace(/\/+$/, "")}${ROUGH_JS_PATH}` : undefined;
    // Legacy visuals written before `--muted-foreground` was documented used `color: var(--muted)`
    // (or aliased `--dim/--sub/--ink-muted: var(--muted)`), which renders near-black on dark surfaces.
    // Upgrade text/fill/text-alias uses at serve time while keeping `background: var(--muted)` intact.
    const readableHtml = found.html
      .replace(
        /(?<![-\w])(color|fill)\s*:\s*var\(\s*--muted\s*(?=[,)])/gi,
        "$1: var(--muted-foreground",
      )
      .replace(
        /(--(?:text|ink|fg|sub|dim|label|caption|meta|quiet|secondary)[a-z0-9-]*\s*:\s*)var\(\s*--muted\s*(?=[,)])/gi,
        "$1var(--muted-foreground",
      );
    return {
      document: wrapHtmlVisualDocument(found.title, readableHtml, { roughUrl }),
      version: found.version,
    };
  });

  const setShareToken = Effect.fn("Visuals.setShareToken")(function* (
    id: string,
    nonce: string | null,
  ): Effect.fn.Return<HtmlVisualRecord | null> {
    const existing = yield* get(id);
    if (!existing) return null;
    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      `UPDATE tock_html_visuals SET share_token = ?, updated_at = ? WHERE id = ?`,
      nonce,
      now,
      id,
    );
    const updated: HtmlVisualRecord = { ...existing, shareToken: nonce, updatedAt: now };
    cacheSet(updated);
    return updated;
  });

  const createShareToken = Effect.fn("Visuals.createShareToken")(function* (
    visualId: string,
    owner: string,
    masterKey: string,
    ttlSeconds?: number,
  ): Effect.fn.Return<{ readonly token: string; readonly urlPath: string; readonly exp?: number }> {
    if (!(yield* get(visualId))) throw new Error(`visual_not_found:${visualId}`);
    const nonce = (yield* random.uuidV4()).replace(/-/g, "");
    const exp =
      ttlSeconds !== undefined ? (yield* Clock.currentTimeMillis) + ttlSeconds * 1000 : undefined;
    // Sign BEFORE rotating the stored nonce: if signing fails (e.g. missing
    // master key) the previously issued link must remain valid.
    const token = yield* Effect.promise(() =>
      signShareToken({ owner, visualId, nonce, ...(exp !== undefined ? { exp } : {}) }, masterKey),
    );
    yield* setShareToken(visualId, nonce);
    return { token, urlPath: `/p/${token}`, ...(exp !== undefined ? { exp } : {}) };
  });

  const upsert = Effect.fn("Visuals.upsert")(function* (input: {
    id?: string;
    channelId?: string | null;
    title: string;
    html: string;
    height?: number;
  }): Effect.fn.Return<
    | { readonly ok: true; readonly visual: HtmlVisualRecord }
    | { readonly ok: false; readonly problems: readonly string[] }
  > {
    const problems = validateHtmlRender(input.title, input.html);
    if (problems.length > 0) return { ok: false, problems };

    // Caller-supplied ids (including legacy non-prefixed ids) are preserved; only mint when absent.
    const sanitizedId = input.id?.trim().replace(/[^a-zA-Z0-9._-]/g, "-");
    const id = (sanitizedId || newVisualId()).slice(0, 64);
    const existing = yield* get(id);
    if (
      existing &&
      existing.channelId &&
      input.channelId &&
      existing.channelId !== input.channelId
    ) {
      return { ok: false, problems: [`Visual "${id}" belongs to another channel.`] };
    }
    const title = input.title.trim().slice(0, 120);
    const height =
      typeof input.height === "number" && Number.isFinite(input.height)
        ? Math.max(
            HTML_RENDER_MIN_HEIGHT,
            Math.min(HTML_RENDER_MAX_HEIGHT, Math.round(input.height)),
          )
        : existing?.height;
    const now = yield* Clock.currentTimeMillis;
    const version = (existing?.version ?? 0) + 1;
    const channelId =
      input.channelId !== undefined ? input.channelId : (existing?.channelId ?? null);

    sql.exec(
      `INSERT INTO tock_html_visuals (id, channel_id, title, html, height, version, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         channel_id = excluded.channel_id,
         title = excluded.title,
         html = excluded.html,
         height = excluded.height,
         version = excluded.version,
         updated_at = excluded.updated_at`,
      id,
      channelId,
      title,
      input.html,
      height ?? null,
      version,
      now,
    );

    const record: HtmlVisualRecord = {
      id,
      channelId,
      title,
      html: input.html,
      ...(height !== undefined ? { height } : {}),
      version,
      updatedAt: now,
      shareToken: existing?.shareToken ?? null,
    };
    cacheSet(record);
    pruneExcessVisuals();
    return { ok: true, visual: record };
  });

  function mapRow(r: Record<string, unknown>): HtmlVisualRecord {
    const height = r.height === null || r.height === undefined ? undefined : Number(r.height);
    return {
      id: String(r.id),
      channelId: r.channel_id === null || r.channel_id === undefined ? null : String(r.channel_id),
      title: String(r.title ?? ""),
      html: String(r.html ?? ""),
      ...(height !== undefined && Number.isFinite(height) ? { height } : {}),
      version: Number(r.version ?? 1),
      updatedAt: Number(r.updated_at ?? 0),
      shareToken:
        r.share_token === null || r.share_token === undefined ? null : String(r.share_token),
    };
  }

  return Visuals.of({ get, renderDocument, setShareToken, createShareToken, upsert });
});

export const layer = Layer.effect(Visuals, make);
