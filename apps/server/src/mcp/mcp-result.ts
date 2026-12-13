import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import { toStoredFileSummary } from "../files/file-model.js";
import type { Files } from "../files/Files.js";
import type { Workspace, WorkspaceLimit } from "../files/Workspace.js";
import { decodeJsonOr, encodeJson } from "../platform/Json.js";
import { spillToolResult } from "../runtime/spillover.js";
import {
  decodeBinaryPayload,
  decodeVisionImage,
  defaultFileName,
  detectImageMimeFromBytes,
  formatSizeLabel,
  INLINE_IMAGE_MIMES,
  isTextualMime,
  MAX_SINGLE_INLINE_IMAGE_RAW_BYTES,
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOTAL_INLINE_IMAGE_RAW_BYTES,
  normalizeMimeType,
  type BinaryAttachment,
  type NormalizedImage,
  type ToolImagePart,
  type ToolOutputPart,
} from "./mcp-media.js";

export type { BinaryAttachment, NormalizedImage, ToolImagePart, ToolOutputPart };

const decodeUnknownJson = decodeJsonOr(Schema.Unknown, undefined);
const utf8Decoder = new TextDecoder();

const EMBEDDED_IMAGE_KEYS = new Set([
  "data",
  "base64",
  "image",
  "image_base64",
  "imagebase64",
  "screenshot",
  "blob",
  "url",
  "dataurl",
  "datauri",
]);

export interface ExtractedMcpMedia {
  readonly images: NormalizedImage[];
  readonly binaries: BinaryAttachment[];
  readonly value: unknown;
}

interface ExtractCollector {
  readonly images: NormalizedImage[];
  readonly binaries: BinaryAttachment[];
}

function pushImage(collector: ExtractCollector, img: NormalizedImage): string {
  collector.images.push(img);
  const index = collector.images.length;
  return `[image #${index}: ${img.image.mimeType}, ${formatSizeLabel(img.bytes.byteLength)}]`;
}

function tryExtractEmbeddedString(
  raw: string,
  keyHint: string | undefined,
  siblingMime: string | undefined,
  collector: ExtractCollector,
): string | null {
  if (raw.length < 32) return null;
  if (raw.startsWith("data:image/") || raw.startsWith("DATA:IMAGE/")) {
    const decoded = decodeVisionImage(raw);
    return decoded ? pushImage(collector, decoded) : null;
  }
  const normalizedKey = keyHint?.toLowerCase();
  const looksLikeImageField =
    (normalizedKey !== undefined && EMBEDDED_IMAGE_KEYS.has(normalizedKey)) ||
    (siblingMime !== undefined && INLINE_IMAGE_MIMES.has(normalizeMimeType(siblingMime)));
  if (!looksLikeImageField || raw.length < 64) return null;
  const trimmed = raw.trim();
  const hasImageMagicPrefix =
    trimmed.startsWith("/9j/") ||
    trimmed.startsWith("iVBORw0KGgo") ||
    trimmed.startsWith("R0lGOD") ||
    trimmed.startsWith("UklGR") ||
    trimmed.startsWith("Qk");
  if (!hasImageMagicPrefix) return null;
  const decoded = decodeVisionImage(trimmed, siblingMime);
  if (!decoded || !detectImageMimeFromBytes(decoded.bytes)) return null;
  return pushImage(collector, decoded);
}

function readDirectImageBlock(record: Record<string, unknown>): NormalizedImage | null {
  if (record.type !== "image") return null;
  if (typeof record.data === "string") {
    const mime = typeof record.mimeType === "string" ? record.mimeType : undefined;
    return decodeVisionImage(record.data, mime);
  }
  if (Predicate.isObject(record.source)) {
    const source = record.source as Record<string, unknown>;
    if (source.type === "base64" && typeof source.data === "string") {
      const mime = typeof source.media_type === "string" ? source.media_type : undefined;
      return decodeVisionImage(source.data, mime);
    }
  }
  return null;
}

function scrubEmbeddedImages(
  value: unknown,
  collector: ExtractCollector,
  depth = 0,
  keyHint?: string,
  siblingMime?: string,
): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    return tryExtractEmbeddedString(value, keyHint, siblingMime, collector) ?? value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = scrubEmbeddedImages(item, collector, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (Predicate.isObject(value)) {
    const record = value as Record<string, unknown>;
    const directImage = readDirectImageBlock(record);
    if (directImage) return pushImage(collector, directImage);
    const objMime =
      typeof record.mimeType === "string"
        ? record.mimeType
        : typeof record.media_type === "string"
          ? record.media_type
          : typeof record.mime === "string"
            ? record.mime
            : undefined;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      const next = scrubEmbeddedImages(v, collector, depth + 1, k, objMime);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : value;
  }
  return value;
}

function scrubTextValue(text: string, collector: ExtractCollector): string {
  const trimmed = text.trim();
  if (!trimmed) return text;
  const direct = tryExtractEmbeddedString(trimmed, undefined, undefined, collector);
  if (direct !== null) return direct;
  if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && trimmed.length >= 64) {
    const parsed = decodeUnknownJson(trimmed);
    if (parsed !== undefined) {
      const before = collector.images.length;
      const scrubbed = scrubEmbeddedImages(parsed, collector, 0);
      if (collector.images.length > before) return JSON.stringify(scrubbed);
    }
  }
  return text;
}

function isMcpCallToolResult(value: unknown): value is {
  readonly content: ReadonlyArray<unknown>;
  readonly structuredContent?: unknown;
  readonly isError?: unknown;
  readonly _meta?: unknown;
} {
  if (!Predicate.isObject(value) || !Array.isArray(value.content)) return false;
  if (value.content.length === 0) return "structuredContent" in value || "isError" in value;
  return value.content.every(
    (item) => Predicate.isObject(item) && typeof (item as { type?: unknown }).type === "string",
  );
}

function processMediaBlock(
  rawData: string,
  declaredMime: string | undefined,
  label: string | undefined,
  collector: ExtractCollector,
  textParts: string[],
): void {
  const mime = normalizeMimeType(declaredMime);
  const vision = decodeVisionImage(rawData, mime);
  if (vision) {
    pushImage(collector, vision);
    return;
  }
  const binary = decodeBinaryPayload(rawData, mime || "application/octet-stream");
  if (!binary) {
    textParts.push(`[Unreadable media content${label ? ` (${label})` : ""}${mime ? ` (${mime})` : ""}]`);
    return;
  }
  if (isTextualMime(binary.mimeType)) {
    textParts.push(`[Resource ${label ?? "content"} (${binary.mimeType})]\n${utf8Decoder.decode(binary.bytes)}`);
    return;
  }
  collector.binaries.push({
    bytes: binary.bytes,
    mimeType: binary.mimeType,
    ...(label ? { label } : {}),
  });
}

/**
 * Extracts images and binary attachments from an MCP CallToolResult (or arbitrary value returned from
 * `kiko.callMcp` / `codemode`), returning a clean lightweight value without giant raw base64 strings.
 */
export function extractMcpMedia(result: unknown): ExtractedMcpMedia {
  const collector: ExtractCollector = { images: [], binaries: [] };

  if (isMcpCallToolResult(result)) {
    const textParts: string[] = [];
    for (const block of result.content) {
      if (!Predicate.isObject(block)) continue;
      const item = block as Record<string, unknown>;
      const type = item.type;
      if (type === "text" && typeof item.text === "string") {
        textParts.push(scrubTextValue(item.text, collector));
        continue;
      }
      if (type === "image") {
        const direct = readDirectImageBlock(item);
        if (direct) {
          pushImage(collector, direct);
        } else if (typeof item.data === "string") {
          processMediaBlock(
            item.data,
            typeof item.mimeType === "string" ? item.mimeType : undefined,
            undefined,
            collector,
            textParts,
          );
        }
        continue;
      }
      if (type === "audio" && typeof item.data === "string") {
        processMediaBlock(
          item.data,
          typeof item.mimeType === "string" ? item.mimeType : "audio/mpeg",
          undefined,
          collector,
          textParts,
        );
        continue;
      }
      if (type === "resource_link" && typeof item.uri === "string") {
        const meta = [
          typeof item.name === "string" && item.name ? item.name : undefined,
          typeof item.description === "string" && item.description ? item.description : undefined,
        ]
          .filter(Boolean)
          .join(" — ");
        textParts.push(meta ? `${item.uri} (${meta})` : item.uri);
        continue;
      }
      if (type === "resource" && Predicate.isObject(item.resource)) {
        const resource = item.resource as Record<string, unknown>;
        const uri = typeof resource.uri === "string" ? resource.uri : undefined;
        if (typeof resource.text === "string") {
          textParts.push(scrubTextValue(resource.text, collector));
        } else if (typeof resource.blob === "string") {
          processMediaBlock(
            resource.blob,
            typeof resource.mimeType === "string" ? resource.mimeType : undefined,
            uri,
            collector,
            textParts,
          );
        } else if (uri) {
          textParts.push(uri);
        }
        continue;
      }
      textParts.push(JSON.stringify(scrubEmbeddedImages(item, collector)));
    }

    const structured =
      result.structuredContent !== undefined
        ? scrubEmbeddedImages(result.structuredContent, collector)
        : undefined;
    const nonEmptyStructured =
      structured !== undefined &&
      !(Predicate.isObject(structured) && !Array.isArray(structured) && Object.keys(structured).length === 0);
    const joinedText = textParts.filter((part) => part.length > 0).join("\n");

    let value: unknown;
    if (nonEmptyStructured) {
      const structuredJson = JSON.stringify(structured);
      value = !joinedText || joinedText.trim() === structuredJson
        ? structured
        : { text: joinedText, structuredContent: structured };
    } else if (joinedText) {
      const trimmed = joinedText.trim();
      const parsed = trimmed.startsWith("{") || trimmed.startsWith("[") ? decodeUnknownJson(trimmed) : undefined;
      value = parsed !== undefined ? parsed : joinedText;
    } else if (collector.images.length > 0) {
      value = {
        images: collector.images.map((img, i) => ({
          index: i + 1,
          mimeType: img.image.mimeType,
          bytes: img.bytes.byteLength,
        })),
      };
    } else {
      value = null;
    }

    return { images: collector.images, binaries: collector.binaries, value };
  }

  if (Predicate.isObject(result)) {
    const direct = readDirectImageBlock(result as Record<string, unknown>);
    if (direct) {
      return {
        images: [direct],
        binaries: [],
        value: `[image #1: ${direct.image.mimeType}, ${formatSizeLabel(direct.bytes.byteLength)}]`,
      };
    }
  }

  const scrubbed = scrubEmbeddedImages(result, collector);
  return { images: collector.images, binaries: collector.binaries, value: scrubbed };
}

/**
 * Redacts all text/metadata inside an MCP result via `vault.redact` while protecting verified
 * base64 binary blobs from accidental secret-substring corruption or wasted CPU scans.
 */
export const redactMcpResult = Effect.fnUntraced(function* <E>(
  result: unknown,
  redact: (text: string) => Effect.Effect<string, E>,
) {
  if (typeof result === "string") return yield* redact(result);

  const placeholders = new Map<string, string>();
  let nextIdx = 0;
  const stashBinary = (raw: string): string => {
    const token = `__KIKO_MCP_BIN_${nextIdx++}__`;
    placeholders.set(token, raw);
    return token;
  };

  const mapBinaryBlobs = (
    blocks: ReadonlyArray<unknown>,
    transform: (raw: string) => string,
  ): { readonly changed: boolean; readonly blocks: unknown[] } => {
    let changed = false;
    const mapped = blocks.map((block) => {
      if (!Predicate.isObject(block)) return block;
      const item = block as Record<string, unknown>;
      if ((item.type === "image" || item.type === "audio") && typeof item.data === "string" && item.data.length > 0) {
        const next = transform(item.data);
        if (next !== item.data) changed = true;
        return { ...item, data: next };
      }
      if (item.type === "image" && Predicate.isObject(item.source)) {
        const src = item.source as Record<string, unknown>;
        if (src.type === "base64" && typeof src.data === "string" && src.data.length > 0) {
          const next = transform(src.data);
          if (next !== src.data) changed = true;
          return { ...item, source: { ...src, data: next } };
        }
      }
      if (item.type === "resource" && Predicate.isObject(item.resource)) {
        const resource = item.resource as Record<string, unknown>;
        const mime = typeof resource.mimeType === "string" ? resource.mimeType : "";
        if (typeof resource.blob === "string" && resource.blob.length > 0 && !isTextualMime(mime)) {
          const next = transform(resource.blob);
          if (next !== resource.blob) changed = true;
          return { ...item, resource: { ...resource, blob: next } };
        }
      }
      return block;
    });
    return { changed, blocks: mapped };
  };

  let prepared = result;
  if (isMcpCallToolResult(result)) {
    const stashed = mapBinaryBlobs(result.content, stashBinary);
    if (stashed.changed) prepared = { ...result, content: stashed.blocks };
  }

  const serialized = yield* encodeJson(prepared);
  const safe = yield* redact(serialized);
  const parsed = decodeUnknownJson(safe);
  if (parsed === undefined) return safe;
  if (placeholders.size === 0 || !isMcpCallToolResult(parsed)) return parsed;
  const restored = mapBinaryBlobs(parsed.content, (val) => placeholders.get(val) ?? val);
  return { ...parsed, content: restored.blocks };
});

type PhotonProcessor = Awaited<
  ReturnType<typeof import("@earendil-works/pi-durable/images/cloudflare")["createCloudflarePhotonImages"]>
>;
let cachedPhoton: PhotonProcessor | undefined;

async function fitImageForCloudflareLimits(
  bytes: Uint8Array<ArrayBuffer>,
  mimeType: string,
  maxBytes: number,
): Promise<
  | { readonly kind: "fitted"; readonly image: ToolImagePart; readonly notes: readonly string[] }
  | { readonly kind: "omitted"; readonly note: string }
> {
  const [{ fitImage }, { createCloudflarePhotonImages }] = await Promise.all([
    import("@earendil-works/pi-durable/images/fit"),
    import("@earendil-works/pi-durable/images/cloudflare"),
  ]);
  cachedPhoton ??= createCloudflarePhotonImages();
  return fitImage(bytes, mimeType, { maxWidth: 2000, maxHeight: 2000, maxBytes }, cachedPhoton);
}

export interface PrepareMcpToolOutputOptions {
  readonly workspace: Workspace["Service"];
  readonly files?: Files["Service"];
  readonly prefix: string;
  readonly sourceSessionId?: string;
  readonly contextWindow?: number;
  readonly extraImages?: readonly NormalizedImage[];
  readonly extraBinaries?: readonly BinaryAttachment[];
  readonly textOverride?: string;
}

/**
 * Turns any MCP tool result (or codemode run + collected MCP images) into multimodal `ToolOutputPart[]`:
 * - Vision images are returned inline as `{ type: "image", data, mimeType }` (fitted if oversized for DO SQLite / WS).
 * - Non-vision binaries and overflow images (>8) are saved to Files with `@file:<id>/<name>` refs.
 * - Text/metadata is checked against dynamic OpenCode-style spillover (50 KiB / 2,000 lines), never counting image bytes.
 */
export const prepareMultimodalToolOutput = Effect.fnUntraced(function* (
  rawResult: unknown,
  opts: PrepareMcpToolOutputOptions,
): Effect.fn.Return<ToolOutputPart[], WorkspaceLimit, SecureRandom.SecureRandom> {
  const extracted = opts.textOverride !== undefined ? null : extractMcpMedia(rawResult);
  const allImages: NormalizedImage[] = [...(opts.extraImages ?? []), ...(extracted?.images ?? [])];
  const binaries: BinaryAttachment[] = [...(opts.extraBinaries ?? []), ...(extracted?.binaries ?? [])];

  const inlineCandidates = allImages.slice(0, MAX_TOOL_OUTPUT_IMAGES);
  const overflowImages = allImages.slice(MAX_TOOL_OUTPUT_IMAGES);
  for (let i = 0; i < overflowImages.length; i += 1) {
    const extra = overflowImages[i]!;
    binaries.push({
      bytes: extra.bytes,
      mimeType: extra.image.mimeType,
      label: defaultFileName(opts.prefix, MAX_TOOL_OUTPUT_IMAGES + i + 1, extra.image.mimeType),
    });
  }

  const notes: string[] = [];
  const totalRawBytes = inlineCandidates.reduce((sum, item) => sum + item.bytes.byteLength, 0);
  const perImageBudget =
    inlineCandidates.length > 0
      ? Math.min(
          MAX_SINGLE_INLINE_IMAGE_RAW_BYTES,
          Math.floor(MAX_TOTAL_INLINE_IMAGE_RAW_BYTES / inlineCandidates.length),
        )
      : MAX_SINGLE_INLINE_IMAGE_RAW_BYTES;
  const needsFitting =
    totalRawBytes > MAX_TOTAL_INLINE_IMAGE_RAW_BYTES ||
    inlineCandidates.some(
      (item) => item.bytes.byteLength > perImageBudget || item.image.mimeType === "image/bmp",
    );

  const inlineImages: ToolImagePart[] = [];
  for (const item of inlineCandidates) {
    if (!needsFitting || (item.bytes.byteLength <= perImageBudget && item.image.mimeType !== "image/bmp")) {
      inlineImages.push(item.image);
      continue;
    }
    const fitted = yield* Effect.promise(() =>
      fitImageForCloudflareLimits(item.bytes, item.image.mimeType, perImageBudget),
    );
    if (fitted.kind === "fitted") {
      inlineImages.push(fitted.image);
      notes.push(...fitted.notes);
    } else {
      notes.push(fitted.note);
    }
  }

  const savedNotes: string[] = [];
  for (let i = 0; i < binaries.length; i += 1) {
    const bin = binaries[i]!;
    const name = defaultFileName(opts.prefix, i + 1, bin.mimeType, bin.label);
    if (opts.files) {
      const stored = yield* opts.files
        .put(name, bin.mimeType, bin.bytes, opts.sourceSessionId)
        .pipe(Effect.catchCause(() => Effect.succeed(null)));
      if (stored) {
        const summary = toStoredFileSummary(stored);
        savedNotes.push(
          `[Binary content ${summary.name} (${bin.mimeType}, ${formatSizeLabel(bin.bytes.byteLength)}) saved as ${summary.ref}]`,
        );
        continue;
      }
    }
    savedNotes.push(
      `[Binary content ${name} (${bin.mimeType}, ${formatSizeLabel(bin.bytes.byteLength)}) omitted]`,
    );
  }

  let rawText: string;
  if (opts.textOverride !== undefined) {
    rawText = opts.textOverride;
  } else {
    const val = extracted?.value;
    rawText = val === undefined || val === null ? "" : typeof val === "string" ? val : yield* encodeJson(val);
  }

  const combinedSuffix = [...savedNotes, ...notes].join("\n");
  const fullText = rawText && combinedSuffix ? `${rawText}\n${combinedSuffix}` : rawText || combinedSuffix;

  const output: ToolOutputPart[] = [];
  if (fullText) {
    const spilled = yield* spillToolResult(opts.workspace, fullText, {
      prefix: opts.prefix,
      contextWindow: opts.contextWindow,
    });
    output.push({ type: "text", text: spilled.text });
  } else if (inlineImages.length === 0) {
    output.push({ type: "text", text: opts.textOverride !== undefined ? "" : "null" });
  }

  output.push(...inlineImages);
  return output;
});
