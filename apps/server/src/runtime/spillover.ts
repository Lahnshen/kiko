import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { encodeJson } from "../platform/Json.js";
import { capUtf8Bytes } from "../lib/text.js";
import {
  MAX_WORKSPACE_FILE_BYTES,
  type Workspace,
  type WorkspaceLimit,
} from "../files/Workspace.js";

export const SPILLOVER_MAX_BYTES = 50 * 1024;
export const SPILLOVER_MAX_LINES = 2_000;
const MIN_DYNAMIC_SPILLOVER_BYTES = 8 * 1024;
const MIN_DYNAMIC_SPILLOVER_LINES = 400;
const SPILLOVER_PREVIEW_ITEMS = 8;
const SPILLOVER_TEXT_PREVIEW_CHARS = 2_000;
export const SPILLOVER_SCRATCH_TTL_MS = 24 * 60 * 60 * 1000;
export const SPILLOVER_PRUNE_EVERY = 32;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Dynamic spillover budget: OpenCode's 50 KiB / 2,000-line ceiling, scaling down smoothly for small-context models. */
export function spilloverLimitsForContext(contextWindow?: number): {
  readonly thresholdBytes: number;
  readonly maxLines: number;
} {
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return { thresholdBytes: SPILLOVER_MAX_BYTES, maxLines: SPILLOVER_MAX_LINES };
  }
  const thresholdBytes = Math.min(
    SPILLOVER_MAX_BYTES,
    Math.max(MIN_DYNAMIC_SPILLOVER_BYTES, Math.floor(contextWindow * 0.5)),
  );
  const ratio = thresholdBytes / SPILLOVER_MAX_BYTES;
  const maxLines = Math.min(
    SPILLOVER_MAX_LINES,
    Math.max(MIN_DYNAMIC_SPILLOVER_LINES, Math.round(SPILLOVER_MAX_LINES * ratio)),
  );
  return { thresholdBytes, maxLines };
}

/** How many lines `text` has without splitting into an array (matches OpenCode's ToolOutput.countLines). */
export function countLines(text: string): number {
  if (text === "") return 0;
  let count = 1;
  for (
    let index = text.indexOf("\n");
    index !== -1 && index < text.length - 1;
    index = text.indexOf("\n", index + 1)
  ) {
    count += 1;
  }
  return count;
}

/** Grapheme-safe slice of at most `maxChars` UTF-16 code units without splitting an emoji or CRLF pair. */
function clipTextBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && text.charCodeAt(end - 1) === 13 && text.charCodeAt(end) === 10) {
    end -= 1;
  } else if (end > 0 && (text.charCodeAt(end - 1) >= 0x80 || text.charCodeAt(end) >= 0x80)) {
    const start = text.lastIndexOf("\n", end - 1) + 1;
    const seg = graphemes.segment(text.slice(start, Math.min(text.length, end + 4))).containing(end - start);
    if (seg && seg.index < end - start) end = start + seg.index;
  }
  return text.slice(0, end);
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const SPILLOVER_HINT =
  "Full payload saved to path. Use codemode (djs) with kiko.fsRead(path) to filter, slice, or aggregate without data loss.";
const SPILLOVER_TRUNCATED_HINT = `Payload exceeded the workspace file limit; the saved file at path is capped to ${MAX_WORKSPACE_FILE_BYTES} UTF-8 bytes (trailing bytes omitted). Use codemode (djs) with kiko.fsRead(path) to inspect the saved prefix or re-fetch with tighter filters.`;

const MAX_PREVIEW_STRING_CHARS = 240;
const MAX_PREVIEW_NESTED_ARRAY = 6;
const MAX_PREVIEW_OBJECT_KEYS = 16;
const MAX_PREVIEW_DEPTH = 3;
const MAX_PREVIEW_JSON_CHARS = 3_500;
const MAX_SHAPE_KEYS = 20;

const utf8Encoder = new TextEncoder();

export interface SpilledToolEnvelope {
  readonly spilled: true;
  readonly path: string;
  readonly bytes: number;
  readonly totalLines?: number;
  readonly truncated?: true;
  readonly storedBytes?: number;
  readonly format: "json" | "text";
  readonly shape: string;
  readonly totalItems?: number;
  readonly preview: unknown;
  readonly hint: string;
}

export type SpilloverOutcome =
  | { readonly spilled: false; readonly text: string }
  | { readonly spilled: true; readonly envelope: SpilledToolEnvelope; readonly text: string };

export interface SpilloverOptions {
  readonly prefix?: string;
  readonly thresholdBytes?: number;
  readonly maxLines?: number;
  readonly contextWindow?: number;
  readonly now?: number;
  readonly ttlMs?: number;
  readonly pruneEvery?: number;
}

function clipPreviewValue(value: unknown, depth = 0): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return value;
  }
  if (typeof value === "string") {
    if (value.length <= MAX_PREVIEW_STRING_CHARS) return value;
    return `${value.slice(0, MAX_PREVIEW_STRING_CHARS)}...[+${value.length - MAX_PREVIEW_STRING_CHARS} chars]`;
  }
  if (Array.isArray(value)) {
    if (depth >= MAX_PREVIEW_DEPTH) {
      return `[Array(${value.length})]`;
    }
    const items = value
      .slice(0, MAX_PREVIEW_NESTED_ARRAY)
      .map((item) => clipPreviewValue(item, depth + 1));
    if (value.length > MAX_PREVIEW_NESTED_ARRAY) {
      items.push(`...(+${value.length - MAX_PREVIEW_NESTED_ARRAY} more)`);
    }
    return items;
  }
  if (Predicate.isObject(value)) {
    if (depth >= MAX_PREVIEW_DEPTH) {
      return `[Object(${Object.keys(value).length} keys)]`;
    }
    const keys = Object.keys(value);
    const out: Record<string, unknown> = {};
    for (const key of keys.slice(0, MAX_PREVIEW_OBJECT_KEYS)) {
      out[key] = clipPreviewValue(value[key], depth + 1);
    }
    if (keys.length > MAX_PREVIEW_OBJECT_KEYS) {
      out._moreKeys = keys.length - MAX_PREVIEW_OBJECT_KEYS;
    }
    return out;
  }
  return String(value);
}

function fitPreviewItems(items: readonly unknown[]): unknown[] {
  const clipped = items.slice(0, SPILLOVER_PREVIEW_ITEMS).map((item) => clipPreviewValue(item, 0));
  while (clipped.length > 1 && JSON.stringify(clipped).length > MAX_PREVIEW_JSON_CHARS) {
    clipped.pop();
  }
  return clipped;
}

function describeArrayShape(items: readonly unknown[]): string {
  const len = items.length;
  if (len === 0) return "Array (length 0)";
  const sample = items.slice(0, 20);
  const objectKeys = new Set<string>();
  const primitiveTypes = new Set<string>();
  for (const item of sample) {
    if (Predicate.isObject(item)) {
      for (const k of Object.keys(item)) {
        if (objectKeys.size < MAX_SHAPE_KEYS) objectKeys.add(k);
      }
    } else if (Array.isArray(item)) {
      primitiveTypes.add("array");
    } else if (item === null) {
      primitiveTypes.add("null");
    } else {
      primitiveTypes.add(typeof item);
    }
  }
  if (objectKeys.size > 0) {
    const keyList = [...objectKeys].join(", ");
    return `Array<object{${keyList}}> (length ${len})`;
  }
  const typeLabel = [...primitiveTypes].join(" | ") || "unknown";
  return `Array<${typeLabel}> (length ${len})`;
}

function summarizeJsonPayload(parsed: unknown): {
  readonly shape: string;
  readonly totalItems?: number;
  readonly preview: unknown;
} {
  if (Array.isArray(parsed)) {
    return {
      shape: describeArrayShape(parsed),
      totalItems: parsed.length,
      preview: fitPreviewItems(parsed),
    };
  }
  if (Predicate.isObject(parsed)) {
    const keys = Object.keys(parsed);
    const arrayEntries: Array<{ readonly key: string; readonly items: readonly unknown[] }> = [];
    const fieldShapes: string[] = [];
    for (const key of keys.slice(0, MAX_SHAPE_KEYS)) {
      const val = parsed[key];
      if (Array.isArray(val)) {
        arrayEntries.push({ key, items: val });
        fieldShapes.push(`${key}[${val.length}]`);
      } else {
        fieldShapes.push(key);
      }
    }
    for (const key of keys.slice(MAX_SHAPE_KEYS)) {
      const val = parsed[key];
      if (Array.isArray(val)) {
        arrayEntries.push({ key, items: val });
      }
    }
    const suffix = keys.length > MAX_SHAPE_KEYS ? `, +${keys.length - MAX_SHAPE_KEYS} more` : "";
    const shape = `Object{${fieldShapes.join(", ")}${suffix}}`;

    if (arrayEntries.length > 0) {
      arrayEntries.sort((a, b) => b.items.length - a.items.length);
      const primary = arrayEntries[0]!;
      const previewObj: Record<string, unknown> = {};
      for (const key of keys.slice(0, MAX_PREVIEW_OBJECT_KEYS)) {
        if (key === primary.key) {
          previewObj[key] = fitPreviewItems(primary.items);
          continue;
        }
        const val = parsed[key];
        if (Array.isArray(val)) {
          previewObj[key] = `[Array(${val.length})]`;
        } else {
          previewObj[key] = clipPreviewValue(val, 1);
        }
      }
      if (!(primary.key in previewObj)) {
        previewObj[primary.key] = fitPreviewItems(primary.items);
      }
      return {
        shape,
        totalItems: primary.items.length,
        preview: previewObj,
      };
    }

    return {
      shape,
      preview: clipPreviewValue(parsed, 0),
    };
  }
  return {
    shape: typeof parsed,
    preview: clipPreviewValue(parsed, 0),
  };
}

function sanitizePrefix(prefix: string | undefined): string {
  const cleaned = (prefix ?? "tool")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "tool";
}

/** Saves an oversized tool result to /workspace/.scratch and answers with a bounded envelope pointing at it. */
export function spillToolResult(
  workspace: Workspace["Service"],
  raw: string,
  opts?: SpilloverOptions,
): Effect.Effect<SpilloverOutcome, WorkspaceLimit, SecureRandom.SecureRandom> {
  const dynamic = spilloverLimitsForContext(opts?.contextWindow);
  const thresholdBytes = opts?.thresholdBytes ?? dynamic.thresholdBytes;
  const maxLines = opts?.maxLines ?? dynamic.maxLines;
  const bytes = utf8Encoder.encode(raw).byteLength;
  const totalLines = countLines(raw);
  if (bytes <= thresholdBytes && totalLines <= maxLines) {
    return Effect.succeed({ spilled: false, text: raw });
  }

  return Effect.gen(function* () {
    const decoded = decodeJson(raw);
    const isJson = Option.isSome(decoded);
    const parsed = Option.getOrUndefined(decoded);

    const now = opts?.now ?? (yield* Clock.currentTimeMillis);
    const id = (yield* (yield* SecureRandom.SecureRandom).uuidV4()).replace(/-/g, "").slice(0, 12);
    const prefix = sanitizePrefix(opts?.prefix);
    const ext = isJson ? "json" : "txt";
    const path = `/workspace/.scratch/${prefix}-${id}.${ext}`;
    const truncated = bytes > MAX_WORKSPACE_FILE_BYTES;
    const storedContent = truncated ? capUtf8Bytes(raw, MAX_WORKSPACE_FILE_BYTES) : raw;
    const storedBytes = truncated ? utf8Encoder.encode(storedContent).byteLength : undefined;

    let shape: string;
    let totalItems: number | undefined;
    let preview: unknown;

    if (isJson) {
      const summary = summarizeJsonPayload(parsed);
      shape = summary.shape;
      totalItems = summary.totalItems;
      preview = summary.preview;
    } else {
      shape = `text (${totalLines} lines, ${bytes} bytes)`;
      preview = clipTextBoundary(raw, SPILLOVER_TEXT_PREVIEW_CHARS);
    }

    const envelope: SpilledToolEnvelope = {
      spilled: true,
      path,
      bytes,
      ...(!isJson ? { totalLines } : {}),
      ...(truncated ? { truncated: true as const, storedBytes } : {}),
      format: isJson ? "json" : "text",
      shape,
      ...(totalItems !== undefined ? { totalItems } : {}),
      preview,
      hint: truncated ? SPILLOVER_TRUNCATED_HINT : SPILLOVER_HINT,
    };

    yield* workspace
      .writeScratch(path, storedContent, {
        now,
        ttlMs: opts?.ttlMs ?? SPILLOVER_SCRATCH_TTL_MS,
        pruneEvery: opts?.pruneEvery ?? SPILLOVER_PRUNE_EVERY,
      })
      .pipe(Effect.catchTag("WorkspaceInvalid", Effect.die));
    return {
      spilled: true,
      envelope,
      text: yield* encodeJson(envelope),
    } satisfies SpilloverOutcome;
  });
}
