import {
  normalizeSlateSlug,
  type SlateApp,
  type SlateVersionDetail,
} from "@kiko/protocol/slate";
import type { SlateRouterDeps } from "./http-types.js";

export const MAX_ERROR_BODY_BYTES = 4 * 1024;
export const MAX_CONTROL_BODY_BYTES = 16 * 1024;
export const MAX_MCP_BODY_BYTES = 256 * 1024;
export const MAX_ERROR_MESSAGE_CHARS = 2048;
export const MAX_ERROR_STACK_CHARS = 8192;
export const MCP_PROTOCOL_VERSION = "2025-06-18";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function jsonResponse(
  body: unknown,
  init?: { readonly status?: number; readonly headers?: Record<string, string> },
): Response {
  return Response.json(body, {
    status: init?.status ?? 200,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...init?.headers,
    },
  });
}

export function jsonError(error: string, status: number, extra?: Record<string, unknown>): Response {
  return jsonResponse({ ok: false, error, ...extra }, { status });
}

export async function readCappedText(
  request: Request,
  maxBytes: number,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly response: Response }> {
  const declaredRaw = request.headers.get("content-length");
  if (declaredRaw !== null) {
    const declared = Number(declaredRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, response: jsonError("payload_too_large", 413) };
    }
  }
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    total += chunk.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, response: jsonError("payload_too_large", 413) };
    }
    chunks.push(chunk.value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

export function parseRuntimePath(pathname: string): { readonly slug: string; readonly rest: string } | null {
  if (!pathname.startsWith("/s/")) return null;
  const remainder = pathname.slice("/s/".length);
  if (!remainder) return null;
  const slash = remainder.indexOf("/");
  const rawSlug = slash === -1 ? remainder : remainder.slice(0, slash);
  if (!rawSlug) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSlug);
  } catch {
    return null;
  }
  const slug = normalizeSlateSlug(decoded);
  if (!slug) return null;
  const rest = slash === -1 ? "/" : remainder.slice(slash);
  return { slug, rest };
}

export function decodeAssetPath(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (!decoded || decoded.startsWith("/") || decoded.includes("\\")) return null;
  const segments = decoded.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") return null;
    if (/[\u0000-\u001f\u007f]/.test(segment)) return null;
  }
  return segments.join("/");
}

export function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

export async function resolveSessionOwner(request: Request, deps: SlateRouterDeps): Promise<string | null> {
  try {
    const owner = await deps.resolveOwner(request);
    return typeof owner === "string" && owner.trim() ? owner : null;
  } catch {
    return null;
  }
}

export function currentTimeMs(deps: SlateRouterDeps): number {
  return deps.now ? deps.now() : Date.now();
}

export async function loadActiveVersion(
  deps: SlateRouterDeps,
  owner: string,
  app: SlateApp,
): Promise<SlateVersionDetail | null> {
  return deps.getVersion(owner, app, app.activeVersionId);
}
