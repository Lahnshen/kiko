import type { SlateApp, SlateSurface, SlateVersionDetail } from "@kiko/protocol/slate";
import { parse } from "parse5";
import { bytesToBase64, sha256Bytes, sha256Hex } from "../lib/crypto.js";
import { buildSlateHtml } from "./http-html.js";

export const SLATE_PUBLIC_PREFIX = "slate/public";
export const SLATE_PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=(), payment=(), usb=()";
export const SLATE_DEFAULT_FRAME_ANCESTORS = [
  "'self'",
  "https://app.kiko.works",
] as const;

export interface SlateSecurityHeaderOptions {
  readonly surface?: SlateSurface;
  readonly scriptHashes?: readonly string[];
}

interface HtmlNode {
  readonly tagName?: string;
  readonly attrs?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  readonly childNodes?: ReadonlyArray<HtmlNode>;
  readonly content?: HtmlNode;
  readonly value?: string;
}

function scriptText(node: HtmlNode): string {
  let text = "";
  for (const child of node.childNodes ?? []) {
    if (typeof child.value === "string") text += child.value;
    else text += scriptText(child);
  }
  return text;
}

/** Returns CSP script hashes for every real inline script (and import map) in generated HTML. */
export async function inlineScriptHashes(html: string): Promise<string[]> {
  const hashes = new Set<string>();
  const visit = async (node: HtmlNode): Promise<void> => {
    if (node.tagName?.toLowerCase() === "script") {
      const hasSrc = (node.attrs ?? []).some((attr) => attr.name.toLowerCase() === "src");
      if (!hasSrc) hashes.add(bytesToBase64(await sha256Bytes(scriptText(node))));
    }
    for (const child of node.childNodes ?? []) await visit(child);
    if (node.content) await visit(node.content);
  };
  await visit(parse(html) as unknown as HtmlNode);
  return Array.from(hashes);
}

export type SlateFrameAncestors = readonly string[] | string;

const INTERNAL_ORIGIN = "https://_tock.internal";

export interface PublicSlateMeta {
  readonly slug: string;
  readonly appId: string;
  readonly versionId: string;
  readonly etag: string;
  readonly hosts: readonly string[];
  readonly surface: SlateSurface;
  readonly revoked: boolean;
  readonly assets?: readonly string[];
}

export interface UnpublishPublicSlateInput {
  readonly owner: string;
  readonly slug: string;
}

export interface MaterializePublicSlateInput {
  readonly owner: string;
  readonly app: SlateApp;
  readonly version: SlateVersionDetail;
  readonly html: string;
}

export interface ReconcilePublicSlateInput {
  readonly r2?: R2Bucket | null;
  readonly owner: string;
  readonly app: SlateApp;
  readonly getVersion: (app: SlateApp) => Promise<SlateVersionDetail | null | undefined>;
  readonly runtimeOrigin?: string;
  readonly basePath?: string;
  readonly forceUnpublish?: boolean;
}

export interface ServePublicSlateOptions {
  readonly owner: string;
  readonly slug: string;
  readonly subpath: string;
  readonly runtimeOrigin?: string;
  readonly basePath?: string;
  readonly frameAncestors?: SlateFrameAncestors;
  readonly cache?: Cache | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function publicSlateEtag(versionId: string): string {
  return `W/"ver_${versionId}"`;
}

export function matchesSlateEtag(header: string | null, etag: string): boolean {
  if (!header) return false;
  const normalize = (value: string): string => value.trim().replace(/^W\//, "");
  const target = normalize(etag);
  return header.split(",").some((part) => {
    const candidate = part.trim();
    return candidate === "*" || normalize(candidate) === target;
  });
}

export async function publicSlateOwnerHash(owner: string): Promise<string> {
  return (await sha256Hex(owner)).slice(0, 32);
}

function publicSlateRoot(ownerHash: string, slug: string): string {
  return `${SLATE_PUBLIC_PREFIX}/${ownerHash}/${slug}`;
}

function publicSlateMetaKey(ownerHash: string, slug: string): string {
  return `${publicSlateRoot(ownerHash, slug)}/meta.json`;
}

function publicSlateHtmlKey(ownerHash: string, slug: string): string {
  return `${publicSlateRoot(ownerHash, slug)}/index.html`;
}

function publicSlateAssetKey(ownerHash: string, slug: string, assetPath: string): string {
  return `${publicSlateRoot(ownerHash, slug)}/_app/${assetPath}`;
}

function normalizeHostSource(raw: string): string | null {
  const value = raw.trim();
  if (!value || /[\s;'",]/.test(value)) return null;
  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      return parsed.origin;
    } catch {
      return null;
    }
  }
  if (!/^[a-z0-9*.-]+(?::\d+)?$/i.test(value)) return null;
  return `https://${value}`;
}

function frameAncestorsDirective(override?: SlateFrameAncestors): string {
  const raw =
    typeof override === "string"
      ? [override]
      : Array.isArray(override)
        ? override
        : [...SLATE_DEFAULT_FRAME_ANCESTORS];
  const sources = raw.map((value) => value.trim()).filter((value) => value.length > 0);
  return `frame-ancestors ${(sources.length > 0 ? sources : [...SLATE_DEFAULT_FRAME_ANCESTORS]).join(" ")}`;
}

export function buildSlateContentSecurityPolicy(
  hosts: readonly string[],
  runtimeOrigin?: string,
  frameAncestors?: SlateFrameAncestors,
  options: SlateSecurityHeaderOptions = {},
): string {
  const surface = options.surface ?? "product";
  const connect = new Set<string>(["'self'"]);
  if (surface !== "document") {
    for (const host of hosts) {
      const source = normalizeHostSource(host);
      if (source) connect.add(source);
    }
  }
  const runtime = runtimeOrigin ? normalizeHostSource(runtimeOrigin) : null;
  const scriptHashes = Array.from(new Set(options.scriptHashes ?? [])).map((hash) => `'sha256-${hash}'`);
  const scripts = ["'self'", ...scriptHashes, ...(runtime ? [runtime] : [])];
  const styles = surface === "document"
    ? ["'self'", ...(runtime ? [runtime] : [])]
    : ["'self'", "'unsafe-inline'", ...(runtime ? [runtime] : [])];
  const fonts = ["'self'", "data:", ...(runtime ? [runtime] : [])];
  return [
    "default-src 'none'",
    `script-src ${scripts.join(" ")}`,
    `style-src ${styles.join(" ")}`,
    surface === "document" ? "img-src 'self' data:" : "img-src 'self' data: blob: https:",
    `font-src ${fonts.join(" ")}`,
    `connect-src ${Array.from(connect).join(" ")}`,
    surface === "document" ? "media-src 'self'" : "media-src 'self' data: blob: https:",
    surface === "document" ? "worker-src 'none'" : "worker-src 'self' blob:",
    surface === "document" ? "frame-src 'none'" : "frame-src 'self' blob: data:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    frameAncestorsDirective(frameAncestors),
  ].join("; ");
}

export function slateSecurityHeaders(
  hosts: readonly string[],
  runtimeOrigin?: string,
  frameAncestors?: SlateFrameAncestors,
  options: SlateSecurityHeaderOptions = {},
): Record<string, string> {
  return {
    "content-security-policy": buildSlateContentSecurityPolicy(hosts, runtimeOrigin, frameAncestors, options),
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": SLATE_PERMISSIONS_POLICY,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex",
  };
}

export function slateContentTypeForPath(path: string): string {
  const dot = path.lastIndexOf(".");
  const ext = dot >= 0 ? path.slice(dot).toLowerCase() : "";
  switch (ext) {
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".html":
      return "text/html; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".woff2":
      return "font/woff2";
    case ".txt":
      return "text/plain; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

function safeAssetPath(raw: string): string | null {
  if (!raw || raw.startsWith("/") || raw.includes("\\")) return null;
  const segments = raw.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") return null;
    if (/[\u0000-\u001f\u007f]/.test(segment)) return null;
  }
  return segments.join("/");
}

export function parsePublicSlateMeta(raw: unknown): PublicSlateMeta | null {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  if (!isRecord(value)) return null;
  const { slug, appId, versionId, etag, hosts, surface, revoked } = value;
  if (typeof slug !== "string" || !slug) return null;
  if (typeof appId !== "string" || !appId) return null;
  if (typeof versionId !== "string" || !versionId) return null;
  if (typeof etag !== "string" || etag !== publicSlateEtag(versionId)) return null;
  if (!Array.isArray(hosts) || !hosts.every((host): host is string => typeof host === "string")) return null;
  if (surface !== "document" && surface !== "product") return null;
  if (typeof revoked !== "boolean") return null;
  const rawAssets = (value as { readonly assets?: unknown }).assets;
  const assets =
    Array.isArray(rawAssets) && rawAssets.every((asset): asset is string => typeof asset === "string")
      ? [...rawAssets]
      : undefined;
  return {
    slug,
    appId,
    versionId,
    etag,
    hosts: [...hosts],
    surface,
    revoked,
    ...(assets !== undefined ? { assets } : {}),
  };
}

async function readR2Text(r2: R2Bucket, key: string): Promise<string | null> {
  const object = await r2.get(key);
  if (!object) return null;
  return object.text();
}

function resolveCache(cache: Cache | null | undefined): Cache | null {
  if (cache !== undefined) return cache;
  try {
    if (typeof caches === "undefined") return null;
    return (caches as CacheStorage & { readonly default?: Cache }).default ?? null;
  } catch {
    return null;
  }
}

async function cacheMatch(cache: Cache | null, key: string): Promise<Response | null> {
  if (!cache) return null;
  try {
    return (await cache.match(key)) ?? null;
  } catch {
    return null;
  }
}

async function cachePut(cache: Cache | null, key: string, response: Response): Promise<void> {
  if (!cache) return;
  try {
    await cache.put(key, response);
  } catch {
    // Best-effort: R2 remains the source of truth.
  }
}

function notFoundResponse(headers: Record<string, string>): Response {
  return Response.json(
    { ok: false, error: "not_found" },
    { status: 404, headers: { ...headers, "cache-control": "no-store" } },
  );
}

export async function materializePublicSlateApp(
  r2: R2Bucket,
  input: MaterializePublicSlateInput,
): Promise<PublicSlateMeta> {
  const ownerHash = await publicSlateOwnerHash(input.owner);
  const assetPaths: string[] = [];
  const compiledPaths = Object.keys(input.version.compiledFiles).sort();
  for (const rawPath of compiledPaths) {
    const assetPath = safeAssetPath(rawPath.replace(/^\/+/, ""));
    if (!assetPath || assetPath === "server.js" || assetPath === "server.ts" || assetPath === "index.html") continue;
    if (typeof input.version.compiledFiles[rawPath] !== "string") continue;
    assetPaths.push(assetPath);
  }
  const meta: PublicSlateMeta = {
    slug: input.app.slug,
    appId: input.app.id,
    versionId: input.version.id,
    etag: publicSlateEtag(input.version.id),
    hosts: [...(input.version.serverMeta?.config.hosts ?? [])],
    surface: input.app.surface,
    revoked: false,
    assets: assetPaths,
  };

  await r2.put(publicSlateHtmlKey(ownerHash, input.app.slug), input.html, {
    httpMetadata: {
      contentType: "text/html; charset=utf-8",
      cacheControl: "public, max-age=31536000, immutable",
    },
  });

  for (const assetPath of assetPaths) {
    const rawPath = compiledPaths.find((path) => safeAssetPath(path.replace(/^\/+/, "")) === assetPath);
    const content = rawPath !== undefined ? input.version.compiledFiles[rawPath] : undefined;
    if (typeof content !== "string") continue;
    await r2.put(publicSlateAssetKey(ownerHash, input.app.slug, assetPath), content, {
      httpMetadata: {
        contentType: slateContentTypeForPath(assetPath),
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
  }

  await r2.put(publicSlateMetaKey(ownerHash, input.app.slug), JSON.stringify(meta), {
    httpMetadata: {
      contentType: "application/json; charset=utf-8",
      cacheControl: "no-cache",
    },
  });

  return meta;
}

export async function unpublishPublicSlateApp(
  r2: R2Bucket,
  input: UnpublishPublicSlateInput,
): Promise<void> {
  const ownerHash = await publicSlateOwnerHash(input.owner);
  const key = publicSlateMetaKey(ownerHash, input.slug);
  const existingRaw = await readR2Text(r2, key);
  const existing = existingRaw === null ? null : parsePublicSlateMeta(existingRaw);
  if (!existing) {
    await r2.delete(key);
    return;
  }
  const revoked: PublicSlateMeta = { ...existing, revoked: true };
  await r2.put(key, JSON.stringify(revoked), {
    httpMetadata: {
      contentType: "application/json; charset=utf-8",
      cacheControl: "no-cache",
    },
  });
}

/**
 * Reconciles the public R2 edge store with an app's current visibility/lifecycle/version.
 * Materializes active public apps and revokes everything else.
 */
export async function reconcilePublicSlateApp(
  input: ReconcilePublicSlateInput,
): Promise<PublicSlateMeta | null> {
  const r2 = input.r2;
  if (!r2) return null;
  const shouldPublish =
    !input.forceUnpublish &&
    input.app.visibility === "public" &&
    input.app.lifecycle === "active";
  if (!shouldPublish) {
    await unpublishPublicSlateApp(r2, { owner: input.owner, slug: input.app.slug });
    return null;
  }
  const version = await input.getVersion(input.app);
  if (!version) {
    await unpublishPublicSlateApp(r2, { owner: input.owner, slug: input.app.slug });
    return null;
  }
  const html = buildSlateHtml({
    app: input.app,
    version,
    viewer: "public",
    ...(input.runtimeOrigin ? { runtimeOrigin: input.runtimeOrigin } : {}),
    ...(input.basePath ? { basePath: input.basePath } : {}),
  });
  return materializePublicSlateApp(r2, {
    owner: input.owner,
    app: input.app,
    version,
    html,
  });
}

function resolveSubpath(rawSubpath: string): { readonly kind: "html" } | { readonly kind: "asset"; readonly path: string } | null {
  const withoutQuery = rawSubpath.split("?")[0] ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutQuery || "/");
  } catch {
    return null;
  }
  if (decoded === "" || decoded === "/") return { kind: "html" };
  if (!decoded.startsWith("/_app/")) return null;
  const assetPath = safeAssetPath(decoded.slice("/_app/".length));
  return assetPath ? { kind: "asset", path: assetPath } : null;
}

function applyRuntimeOrigin(html: string, runtimeOrigin: string | undefined): string {
  if (!runtimeOrigin) return html;
  const origin = runtimeOrigin.replace(/\/+$/, "");
  if (!origin) return html;
  return html.split('"/slate-runtime/').join(`"${origin}/slate-runtime/`);
}

function applySlateBasePath(html: string, basePath: string | undefined): string {
  if (!basePath) return html;
  const tag = `<meta name="slate-base" content="${basePath}">`;
  if (/<meta\s+name=["']slate-base["'][^>]*>/i.test(html)) {
    return html.replace(/<meta\s+name=["']slate-base["'][^>]*>/i, tag);
  }
  return html;
}

export async function servePublicSlateApp(
  request: Request,
  r2: R2Bucket,
  options: ServePublicSlateOptions,
): Promise<Response | null> {
  const target = resolveSubpath(options.subpath);
  if (!target) return null;
  if (request.method !== "GET" && request.method !== "HEAD") return null;

  const ownerHash = await publicSlateOwnerHash(options.owner);
  const metaRaw = await readR2Text(r2, publicSlateMetaKey(ownerHash, options.slug));
  if (metaRaw === null) return null;
  const meta = parsePublicSlateMeta(metaRaw);
  if (!meta || meta.revoked || meta.slug !== options.slug) return null;

  const securityHeaders = slateSecurityHeaders(
    meta.hosts,
    options.runtimeOrigin,
    options.frameAncestors,
    { surface: meta.surface },
  );
  const cache = resolveCache(options.cache);
  const versionKey = encodeURIComponent(meta.etag);

  if (target.kind === "html") {
    const cacheKey = `${INTERNAL_ORIGIN}/${SLATE_PUBLIC_PREFIX}/${ownerHash}/${options.slug}/${versionKey}/index.html`;
    let body: string | null = null;
    const cached = await cacheMatch(cache, cacheKey);
    if (cached) {
      body = await cached.text();
    }
    if (body === null) {
      body = await readR2Text(r2, publicSlateHtmlKey(ownerHash, options.slug));
      if (body === null) return notFoundResponse(securityHeaders);
      await cachePut(
        cache,
        cacheKey,
        new Response(body, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "public, max-age=31536000, immutable",
          },
        }),
      );
    }
    const basePath = options.basePath ?? (options.runtimeOrigin?.trim() ? "/" : undefined);
    const html = applySlateBasePath(applyRuntimeOrigin(body, options.runtimeOrigin), basePath);
    const headers = new Headers({
      ...slateSecurityHeaders(meta.hosts, options.runtimeOrigin, options.frameAncestors, {
        surface: meta.surface,
        scriptHashes: await inlineScriptHashes(html),
      }),
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, no-cache",
      etag: meta.etag,
      vary: "Accept-Encoding",
    });
    if (matchesSlateEtag(request.headers.get("if-none-match"), meta.etag)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(request.method === "HEAD" ? null : html, { status: 200, headers });
  }
  if (target.path === "server.js" || target.path === "server.ts") {
    return notFoundResponse(securityHeaders);
  }
  if (meta.assets !== undefined && !meta.assets.includes(target.path)) {
    return notFoundResponse(securityHeaders);
  }

  const cacheKey = `${INTERNAL_ORIGIN}/${SLATE_PUBLIC_PREFIX}/${ownerHash}/${options.slug}/${versionKey}/_app/${encodeURIComponent(target.path)}`;
  let body: string | null = null;
  const cached = await cacheMatch(cache, cacheKey);
  if (cached) {
    body = await cached.text();
  }
  if (body === null) {
    body = await readR2Text(r2, publicSlateAssetKey(ownerHash, options.slug, target.path));
    if (body === null) return notFoundResponse(securityHeaders);
    await cachePut(
      cache,
      cacheKey,
      new Response(body, {
        status: 200,
        headers: {
          "content-type": slateContentTypeForPath(target.path),
          "cache-control": "public, max-age=31536000, immutable",
        },
      }),
    );
  }

  const versionQuery = new URL(request.url).searchParams.get("v");
  const immutable = versionQuery !== null && versionQuery === meta.versionId;
  const headers = new Headers({
    ...securityHeaders,
    "content-type": slateContentTypeForPath(target.path),
    "cache-control": immutable ? "public, max-age=31536000, immutable" : "public, no-cache",
  });
  return new Response(request.method === "HEAD" ? null : body, { status: 200, headers });
}
