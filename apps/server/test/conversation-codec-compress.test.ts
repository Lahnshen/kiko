import * as Schema from "effect/Schema";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  BLOB_COMPRESSED_MAGIC,
  BLOB_COMPRESS_THRESHOLD_BYTES,
  decodeBlob,
  encodeBlob,
} from "../src/storage/conversation-codec.js";

const encoder = new TextEncoder();

function utf8JsonLength(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

function deterministicRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
}

function buildRealisticAssistantEntry(): Record<string, unknown> {
  const toolCalls = Array.from({ length: 12 }, (_, index) => {
    const isRead = index % 2 === 0;
    return {
      id: `call_${String(index).padStart(2, "0")}`,
      name: isRead ? "read_file" : "run_command",
      arguments: isRead
        ? {
            path: "/workspace/apps/server/src/storage/conversation-codec.ts",
            offset: index * 20,
            limit: 120,
          }
        : {
            command: "bun run --cwd apps/server test test/conversation-storage.test.ts",
            timeout: 30_000,
          },
    };
  });
  const toolResults = Array.from({ length: 8 }, (_, index) => ({
    type: "toolResult",
    toolCallId: `call_${String(index).padStart(2, "0")}`,
    toolName: index % 2 === 0 ? "read_file" : "run_command",
    isError: false,
    content: [
      {
        type: "text",
        text: Array.from(
          { length: 4 },
          (_, line) =>
            `export function decodeBlob_${index}_${line}(blob: ArrayBuffer): T { return decodeStoredJson(decoder.decode(new Uint8Array(blob))) as T; }`,
        ).join("\n"),
      },
    ],
  }));
  return {
    id: 9001,
    conversationId: 42,
    kind: "pi.assistant",
    model: [
      {
        role: "assistant",
        api: "openai-responses",
        provider: "faux",
        model: "faux",
        usage: {
          input: 4096,
          output: 512,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 4608,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: 1_700_000_000_000,
        content: toolCalls.map((call) => ({
          type: "toolCall",
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        })),
      },
    ],
    data: {
      role: "assistant",
      content: toolResults,
    },
  };
}

function buildLargePayload(targetBytes: number): {
  payload: Record<string, unknown>;
  raw: Uint8Array;
} {
  const base = { ...buildRealisticAssistantEntry(), summary: "" };
  const remaining = targetBytes - utf8JsonLength(base);
  if (remaining <= 0) {
    throw new Error("Realistic base payload already exceeds target size");
  }
  const phrase = "Assistant read the codec, ran the storage tests, and summarized the result. ";
  const summary = phrase.repeat(Math.ceil(remaining / phrase.length)).slice(0, remaining);
  const payload = { ...base, summary };
  const raw = encoder.encode(JSON.stringify(payload));
  if (raw.byteLength !== targetBytes) {
    throw new Error(`Expected ${targetBytes} raw bytes, got ${raw.byteLength}`);
  }
  return { payload, raw };
}

function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("Expected function to throw");
}

describe("conversation codec blob compression", () => {
  it("exports the compression frame constants", () => {
    expect(BLOB_COMPRESS_THRESHOLD_BYTES).toBe(512);
    expect(BLOB_COMPRESSED_MAGIC).toBe(0x01);
  });

  it("stores small payloads as raw UTF-8 JSON", () => {
    const payload = { id: 1, role: "user", text: "hello compression" };
    const encoded = encodeBlob(payload);
    const bytes = new Uint8Array(encoded);

    expect(encoded).toBeInstanceOf(ArrayBuffer);
    expect(bytes.byteLength).toBeLessThan(BLOB_COMPRESS_THRESHOLD_BYTES);
    expect(bytes[0]).toBe(0x7b);
    expect(bytes[0]).not.toBe(BLOB_COMPRESSED_MAGIC);
    expect(decodeBlob(encoded)).toEqual(payload);
  });

  it("compresses exactly at the threshold and leaves one byte below it raw", () => {
    const below = "a".repeat(BLOB_COMPRESS_THRESHOLD_BYTES - 3);
    const atThreshold = "a".repeat(BLOB_COMPRESS_THRESHOLD_BYTES - 2);

    const belowBytes = new Uint8Array(encodeBlob(below));
    expect(belowBytes.byteLength).toBe(BLOB_COMPRESS_THRESHOLD_BYTES - 1);
    expect(belowBytes[0]).toBe(0x22);
    expect(decodeBlob(belowBytes.buffer)).toBe(below);

    const atBytes = new Uint8Array(encodeBlob(atThreshold));
    expect(atBytes.byteLength).toBeLessThan(BLOB_COMPRESS_THRESHOLD_BYTES);
    expect(atBytes[0]).toBe(BLOB_COMPRESSED_MAGIC);
    expect(decodeBlob(atBytes.buffer)).toBe(atThreshold);
  });

  it("compresses a realistic 12 KiB assistant entry to one billed 4 KiB row and round-trips it", () => {
    const { payload, raw } = buildLargePayload(12 * 1024);
    const encoded = new Uint8Array(encodeBlob(payload));

    const rawRows = Math.ceil(raw.byteLength / 4096);
    const encodedRows = Math.ceil(encoded.byteLength / 4096);
    const ratio = raw.byteLength / encoded.byteLength;

    expect(raw.byteLength).toBe(12 * 1024);
    expect(rawRows).toBe(3);
    expect(encoded[0]).toBe(BLOB_COMPRESSED_MAGIC);
    expect(ratio).toBeGreaterThanOrEqual(3);
    expect(encodedRows).toBe(1);
    expect(decodeBlob(encoded.buffer)).toEqual(payload);
  });

  it("keeps large incompressible payloads as raw UTF-8 JSON", () => {
    const random = deterministicRandom(42);
    let text = "";
    for (let index = 0; index < 220; index++) {
      const kind = random() % 4;
      let codePoint: number;
      if (kind === 0) {
        codePoint = 0x20 + (random() % 95);
      } else if (kind === 1) {
        codePoint = 0xa0 + (random() % (0x800 - 0xa0));
      } else if (kind === 2) {
        do {
          codePoint = 0x800 + (random() % (0x10000 - 0x800));
        } while (codePoint >= 0xd800 && codePoint <= 0xdfff);
      } else {
        codePoint = 0x10000 + (random() % (0x110000 - 0x10000));
      }
      text += String.fromCodePoint(codePoint);
    }
    const payload = { id: 7, text };
    const raw = encoder.encode(JSON.stringify(payload));
    const encoded = new Uint8Array(encodeBlob(payload));

    expect(raw.byteLength).toBeGreaterThanOrEqual(BLOB_COMPRESS_THRESHOLD_BYTES);
    expect(deflateRawSync(raw, { level: 6 }).byteLength + 1).toBeGreaterThanOrEqual(raw.byteLength);
    expect(encoded.byteLength).toBe(raw.byteLength);
    expect(encoded[0]).toBe(0x7b);
    expect(encoded[0]).not.toBe(BLOB_COMPRESSED_MAGIC);
    expect(decodeBlob(encoded)).toEqual(payload);
  });

  it("decodes legacy raw uncompressed JSON from ArrayBuffer, Uint8Array, and views", () => {
    const small = { id: 11, kind: "user", text: "legacy small row" };
    const smallRaw = encoder.encode(JSON.stringify(small));

    expect(smallRaw.byteLength).toBeLessThan(BLOB_COMPRESS_THRESHOLD_BYTES);
    expect(decodeBlob(smallRaw.slice().buffer)).toEqual(small);
    expect(decodeBlob(smallRaw)).toEqual(small);
    expect(
      decodeBlob(new DataView(smallRaw.buffer, smallRaw.byteOffset, smallRaw.byteLength)),
    ).toEqual(small);
    expect(decodeBlob(JSON.stringify(small))).toEqual(small);

    const large = { id: 12, kind: "assistant", text: "repeated ".repeat(500) };
    const largeRaw = encoder.encode(JSON.stringify(large));
    expect(largeRaw.byteLength).toBeGreaterThan(BLOB_COMPRESS_THRESHOLD_BYTES);
    expect(largeRaw[0]).toBe(0x7b);

    expect(decodeBlob(largeRaw.slice().buffer)).toEqual(large);
    expect(decodeBlob(largeRaw)).toEqual(large);

    const padded = new Uint8Array(largeRaw.byteLength + 7);
    padded.set(largeRaw, 4);
    const offsetView = padded.subarray(4, 4 + largeRaw.byteLength);
    expect(decodeBlob(offsetView)).toEqual(large);
    expect(decodeBlob(new DataView(padded.buffer, 4, largeRaw.byteLength))).toEqual(large);
  });

  it("accepts compressed frames through every binary input form", () => {
    const { payload } = buildLargePayload(12 * 1024);
    const encoded = new Uint8Array(encodeBlob(payload));
    expect(encoded[0]).toBe(BLOB_COMPRESSED_MAGIC);

    expect(decodeBlob(encoded.buffer)).toEqual(payload);
    expect(decodeBlob(encoded)).toEqual(payload);
    expect(decodeBlob(new DataView(encoded.buffer))).toEqual(payload);

    const padded = new Uint8Array(encoded.byteLength + 5);
    padded.set(encoded, 2);
    expect(decodeBlob(padded.subarray(2, 2 + encoded.byteLength))).toEqual(payload);
  });

  it("throws the corrupt-JSON error type for malformed compressed frames", () => {
    const corruptJsonError = catchError(() => decodeBlob("{not valid json"));
    expect(Schema.isSchemaError(corruptJsonError)).toBe(true);

    const invalidJson = encoder.encode("not json");
    const invalidJsonDeflated = deflateRawSync(invalidJson, { level: 6 });
    const invalidJsonFrame = new Uint8Array(invalidJsonDeflated.byteLength + 1);
    invalidJsonFrame[0] = BLOB_COMPRESSED_MAGIC;
    invalidJsonFrame.set(invalidJsonDeflated, 1);

    const valid = new Uint8Array(encodeBlob({ text: "repeat ".repeat(500) }));
    expect(valid[0]).toBe(BLOB_COMPRESSED_MAGIC);
    const truncated = valid.slice(0, valid.byteLength - 4);

    const corruptFrames: Uint8Array[] = [
      new Uint8Array([BLOB_COMPRESSED_MAGIC]),
      new Uint8Array([BLOB_COMPRESSED_MAGIC, 0xff, 0xff, 0xff]),
      truncated,
      invalidJsonFrame,
    ];
    for (const frame of corruptFrames) {
      const error = catchError(() => decodeBlob(frame));
      expect(Schema.isSchemaError(error)).toBe(true);
    }
  });
});
