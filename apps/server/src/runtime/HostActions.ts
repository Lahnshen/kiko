import type { MemoryTopic } from "@kiko/protocol";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type { HttpMethod } from "effect/http/HttpMethod";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { toStoredFileSummary, type StoredFileSummary } from "../files/file-model.js";
import { Files } from "../files/Files.js";
import { inferMimeFromName } from "../files/mime.js";
import { Workspace, WorkspaceInvalid } from "../files/Workspace.js";
import { normalizeWorkspacePath, resolveWorkspacePath } from "../files/workspace-tree.js";
import { Writers } from "../files/Writers.js";
import { publicUrl } from "../lib/http.js";
import { Memory } from "../memory/Memory.js";
import { Settings } from "../storage/Settings.js";
import { Vault } from "../storage/Vault.js";
import type { MemoryItem } from "../types.js";
import { Guards, SubrequestBudgetError } from "./Guards.js";

/**
 * What the agent's tools and codemode scripts both do on the owner's behalf: fetch with vault secrets, share files,
 * write artifacts, read workspace HTML and save memory. Each is an Effect over the domain services.
 */

export type MemoryItemKind = MemoryItem["kind"];

const MEMORY_ITEM_KINDS: ReadonlySet<string> = new Set([
  "fact",
  "decision",
  "summary",
  "preference",
]);

export function isMemoryItemKind(value: unknown): value is MemoryItemKind {
  return typeof value === "string" && MEMORY_ITEM_KINDS.has(value);
}

/** A host action this turn may not take (a write in a background turn, or a private URL). */
class HostActionRefused extends Schema.TaggedError<HostActionRefused>()("HostActionRefused", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export interface VaultFetchInput {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly query?: Record<string, string>;
  readonly body?: string;
  readonly readOnly?: boolean;
}

export interface VaultFetchResult {
  readonly status: number;
  readonly ok: boolean;
  readonly location?: string;
  readonly body: string;
}

export const MAX_FETCH_BODY_BYTES = 2 * 1024 * 1024;
const utf8Decoder = new TextDecoder();

/** One outbound request with `{{secret:…}}` placeholders resolved for its origin; the response comes back redacted. */
export const vaultFetch = Effect.fn("HostActions.vaultFetch")(function* (input: VaultFetchInput) {
  const vault = yield* Vault;
  const guards = yield* Guards;
  const http = yield* HttpClient.HttpClient;
  const method = (input.method ?? "GET").toUpperCase();
  if (input.readOnly && method !== "GET") {
    return yield* new HostActionRefused({
      reason: `background_read_only: fetch ${method} is blocked during background turns`,
    });
  }
  const check = yield* guards.recordSubrequest(1);
  if (!check.allowed) return yield* new SubrequestBudgetError({ limit: check.limit });
  let finalUrl = yield* vault.injectForUrl(input.url, input.url);
  if (input.query && Object.keys(input.query).length > 0) {
    const parsedUrl = new URL(finalUrl);
    for (const [k, v] of Object.entries(input.query)) {
      parsedUrl.searchParams.set(k, yield* vault.injectForUrl(parsedUrl.toString(), v));
    }
    finalUrl = parsedUrl.toString();
  }
  const headers = input.headers
    ? yield* vault.injectRecordForUrl(finalUrl, input.headers)
    : undefined;
  const body =
    input.body !== undefined ? yield* vault.injectForUrl(finalUrl, input.body) : undefined;
  // SSRF guard: only public URLs, checked after secret injection resolves the real URL.
  if (!publicUrl(finalUrl)) {
    return yield* new HostActionRefused({
      reason: "vault_fetch_blocked_by_ssrf_guard_disallowed_url",
    });
  }
  let request = HttpClientRequest.make(method as HttpMethod)(finalUrl, {
    headers: headers ?? {},
  });
  if (body !== undefined) request = HttpClientRequest.bodyText(request, body);
  const res = yield* Effect.provideService(http.execute(request), FetchHttpClient.RequestInit, {
    redirect: "manual",
  });
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  yield* res.stream.pipe(
    Stream.takeUntil((chunk) => {
      const remaining = MAX_FETCH_BODY_BYTES - totalBytes;
      if (remaining <= 0) return true;
      if (chunk.byteLength >= remaining) {
        chunks.push(chunk.subarray(0, remaining));
        totalBytes = MAX_FETCH_BODY_BYTES;
        return true;
      }
      chunks.push(chunk);
      totalBytes += chunk.byteLength;
      return false;
    }),
    Stream.runDrain,
  );
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const safeText = yield* vault.redact(utf8Decoder.decode(merged));
  const rawLocation = res.headers["location"];
  const location = rawLocation ? yield* vault.redact(rawLocation) : undefined;
  return {
    status: res.status,
    ok: res.status >= 200 && res.status < 300,
    ...(location !== undefined ? { location } : {}),
    body: safeText,
  } satisfies VaultFetchResult;
});

export type ShareFileInput =
  | { readonly kind: "fileId"; readonly fileId: string }
  | {
      readonly kind: "workspacePath";
      readonly path: string;
      readonly name?: string;
      readonly mime?: string;
      readonly sourceSessionId?: string | null;
      readonly readOnly?: boolean;
    }
  | {
      readonly kind: "auto";
      readonly target: string;
      readonly name?: string;
      readonly mime?: string;
      readonly sourceSessionId?: string | null;
      readonly readOnly?: boolean;
    };

export type ShareFileResult =
  | { readonly ok: true; readonly file: StoredFileSummary }
  | {
      readonly ok: false;
      readonly error: string;
      readonly message: string;
      readonly detail?: Record<string, unknown>;
    };

const utf8Encoder = new TextEncoder();

const workspacePath = (resolve: () => string) =>
  Effect.try({ try: resolve, catch: (cause) => new WorkspaceInvalid({ reason: "path", detail: (cause as Error).message }) });

const shareWorkspaceFile = Effect.fnUntraced(function* (input: {
  readonly path: string;
  readonly name?: string;
  readonly mime?: string;
  readonly sourceSessionId?: string | null;
  readonly readOnly?: boolean;
}) {
  if (input.readOnly) {
    return {
      ok: false,
      error: "background_read_only",
      message: "background_read_only: shareFile workspace copy blocked",
    } satisfies ShareFileResult;
  }
  const workspace = yield* Workspace;
  const files = yield* Files;
  const norm = yield* workspacePath(() => normalizeWorkspacePath(input.path));
  const text = yield* workspace.read(norm);
  if (text === null) {
    return {
      ok: false,
      error: "workspace_file_not_found",
      message: `workspace_file_not_found:${norm}`,
      detail: { path: norm },
    } satisfies ShareFileResult;
  }
  const fileName = input.name?.trim() || norm.split("/").pop() || "workspace-file.txt";
  const mime = input.mime?.trim() || inferMimeFromName(fileName);
  const meta = yield* files.put(fileName, mime, utf8Encoder.encode(text), input.sourceSessionId ?? null).pipe(
    Effect.orDie,
  );
  return { ok: true, file: toStoredFileSummary(meta) } satisfies ShareFileResult;
});

/** A stored file as a shareable summary, copying a workspace file into Files first when that is what was named. */
export const shareFile = Effect.fn("HostActions.shareFile")(function* (input: ShareFileInput) {
  const files = yield* Files;
  switch (input.kind) {
    case "fileId": {
      const meta = yield* files.getMeta(input.fileId);
      if (!meta) {
        return {
          ok: false,
          error: "file_not_found",
          message: `file_not_found:${input.fileId}`,
          detail: { fileId: input.fileId },
        } satisfies ShareFileResult;
      }
      return { ok: true, file: toStoredFileSummary(meta) } satisfies ShareFileResult;
    }
    case "workspacePath":
      return yield* shareWorkspaceFile(input);
    case "auto": {
      const target = input.target.trim();
      if (!target) {
        return {
          ok: false,
          error: "share_file_target_required",
          message: "share_file_target_required",
        } satisfies ShareFileResult;
      }
      const existing = yield* files.getMeta(target);
      if (existing)
        return { ok: true, file: toStoredFileSummary(existing) } satisfies ShareFileResult;
      return yield* shareWorkspaceFile({ ...input, path: target });
    }
  }
});

/** Writes artifact files (json, md, xlsx, pdf, …) into Files. */
export const createArtifacts = Effect.fn("HostActions.createArtifacts")(function* (
  specs: readonly unknown[],
  opts?: { readonly readOnly?: boolean; readonly sourceSessionId?: string | null },
) {
  if (opts?.readOnly) {
    return yield* new HostActionRefused({
      reason: "background_read_only: artifact creation blocked",
    });
  }
  const writers = yield* Writers;
  return yield* writers.createStored(specs, opts?.sourceSessionId ?? null);
});

export type HtmlSourceResult =
  | { readonly ok: true; readonly html: string }
  | { readonly ok: false; readonly error: string };

/** HTML given inline, or read from one /workspace file (resolved in the channel's folder first). */
export const resolveHtmlSource = Effect.fn("HostActions.resolveHtmlSource")(function* (
  input: { readonly html?: unknown; readonly path?: unknown },
  channelId?: string | null,
) {
  const rawHtml = typeof input.html === "string" && input.html.length > 0 ? input.html : undefined;
  const rawPath =
    typeof input.path === "string" && input.path.trim().length > 0 ? input.path : undefined;
  if ((rawHtml !== undefined) === (rawPath !== undefined)) {
    return {
      ok: false,
      error: "Pass exactly one of html or path (a /workspace/*.html file).",
    } satisfies HtmlSourceResult;
  }
  if (rawPath === undefined) return { ok: true, html: rawHtml! } satisfies HtmlSourceResult;
  const workspace = yield* Workspace;
  const read = Effect.gen(function* () {
    const resolved = yield* workspacePath(() => resolveWorkspacePath(rawPath, channelId));
    return (
      (yield* workspace.read(resolved)) ??
      (resolved !== normalizeWorkspacePath(rawPath) ? yield* workspace.read(rawPath) : null)
    );
  });
  const content = yield* Effect.result(read);
  if (content._tag === "Failure") {
    return { ok: false, error: content.failure.message } satisfies HtmlSourceResult;
  }
  if (content.success === null) {
    return { ok: false, error: `Workspace file not found: ${rawPath}` } satisfies HtmlSourceResult;
  }
  return { ok: true, html: content.success } satisfies HtmlSourceResult;
});

export interface SaveRedactedMemoryInput {
  readonly kind: MemoryItemKind;
  readonly content: string;
  readonly topic?: MemoryTopic;
  readonly sourceSessionId?: string;
  readonly channelId?: string | null;
  readonly supersedesId?: string;
  readonly readOnly?: boolean;
}

/** One memory item, secrets redacted first; nothing is written while the owner has memory paused. */
export const saveRedactedMemory = Effect.fn("HostActions.saveRedactedMemory")(function* (
  input: SaveRedactedMemoryInput,
) {
  if (input.readOnly) {
    return yield* new HostActionRefused({
      reason: "background_read_only: memorySave is blocked during background turns",
    });
  }
  const settings = yield* Settings;
  if ((yield* settings.get()).memoryPaused)
    return { paused: true as const, addedIds: [] as string[] };
  const vault = yield* Vault;
  const memory = yield* Memory;
  const safeContent = yield* vault.redact(input.content);
  return yield* memory.applyBatchWithEmbeddings({
    addItems: [
      {
        kind: input.kind,
        topic: input.topic ?? "other",
        content: safeContent,
        ...(input.sourceSessionId !== undefined ? { sourceSessionId: input.sourceSessionId } : {}),
        channelId: input.channelId ?? null,
        ...(input.supersedesId !== undefined ? { supersedesId: input.supersedesId } : {}),
      },
    ],
  });
});
