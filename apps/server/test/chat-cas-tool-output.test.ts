import type { EntryRecord } from "@kiko/protocol";
import { describe, expect, it } from "vitest";
import { hydrateCasTextValue, hydrateEntryCasOutputs } from "../src/do/handlers/chat.js";
import { createCasR2Store, type CasPointer, type CasR2Bucket } from "../src/storage/CasR2.js";

const encoder = new TextEncoder();

function makeBucket() {
  const objects = new Map<string, Uint8Array>();
  const putKeys: string[] = [];
  const getKeys: string[] = [];
  const headKeys: string[] = [];
  const bucket: CasR2Bucket = {
    async put(key, value) {
      putKeys.push(key);
      const bytes =
        typeof value === "string"
          ? encoder.encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : new Uint8Array(value);
      objects.set(key, bytes);
      return null;
    },
    async get(key) {
      getKeys.push(key);
      const stored = objects.get(key);
      if (!stored) return null;
      return { arrayBuffer: async () => stored.slice().buffer };
    },
    async head(key) {
      headKeys.push(key);
      const stored = objects.get(key);
      return stored ? { size: stored.byteLength } : null;
    },
  };
  return {
    bucket,
    objects,
    putKeys,
    getKeys,
    headKeys,
    resetCounts: () => {
      putKeys.length = 0;
      getKeys.length = 0;
      headKeys.length = 0;
    },
  };
}

const pointerText = (pointer: CasPointer): string => `__cas1__:${JSON.stringify(pointer)}`;

const toolEntry = (content: unknown[], kind = "pi.tool-result"): EntryRecord =>
  ({
    id: "entry-1",
    kind,
    model: [
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "file_read",
        isError: false,
        content,
      },
    ],
  }) as unknown as EntryRecord;

const body = `tool output ${"abcdef".repeat(500)}`;

async function offloadTestBody(previewChars?: number) {
  const fake = makeBucket();
  const writer = createCasR2Store(fake.bucket, { thresholdBytes: 0, compress: false });
  const offloaded = await writer.offloadString(body, previewChars === undefined ? undefined : { previewChars });
  expect(offloaded.offloaded).toBe(true);
  if (!offloaded.offloaded) throw new Error("expected offload");
  fake.resetCounts();
  return { fake, pointer: offloaded.pointer };
}

describe("chat.toolOutput live CasR2 hydration", () => {
  it("hydrates __cas1__ string pointers in tool-result text blocks from R2", async () => {
    const { fake, pointer } = await offloadTestBody(24);
    const entry = toolEntry([{ type: "text", text: pointerText(pointer) }]);
    const reader = createCasR2Store(fake.bucket, { thresholdBytes: 0, compress: false });

    const hydrated = await hydrateEntryCasOutputs(entry, reader);

    expect(hydrated).not.toBe(entry);
    expect(hydrated.model?.[0]).toMatchObject({
      role: "toolResult",
      content: [{ type: "text", text: body }],
    });
    expect(fake.getKeys).toEqual([pointer.key]);
    expect(JSON.stringify(entry)).toContain("__cas1__:");
  });

  it("hydrates structured CasPointer objects in content, text, and result blocks", async () => {
    const { fake, pointer } = await offloadTestBody(24);
    const directReader = createCasR2Store(fake.bucket, { thresholdBytes: 0, compress: false });
    expect(await hydrateCasTextValue(pointer, directReader)).toBe(body);
    expect(fake.getKeys).toEqual([pointer.key]);
    fake.resetCounts();
    const reader = createCasR2Store(fake.bucket, { thresholdBytes: 0, compress: false });

    const entry = {
      id: "entry-2",
      kind: "message",
      model: [
        {
          role: "toolResult",
          toolCallId: "call-2",
          toolName: "mcp_call",
          isError: false,
          content: [
            { type: "text", text: pointer },
            { type: "toolResult", content: [pointer], output: pointerText(pointer) },
            { type: "result", text: pointer, content: pointer },
          ],
        },
      ],
    } as unknown as EntryRecord;

    const hydrated = await hydrateEntryCasOutputs(entry, reader);
    const first = hydrated.model?.[0] as unknown as { content?: Array<Record<string, unknown>> } | undefined;
    const blocks = first?.content ?? [];

    expect(blocks[0]?.text).toBe(body);
    expect(blocks[1]?.content).toEqual([body]);
    expect(blocks[1]?.output).toBe(body);
    expect(blocks[2]?.text).toBe(body);
    expect(blocks[2]?.content).toBe(body);
    expect(new Set(fake.getKeys)).toEqual(new Set([pointer.key]));
  });

  it("falls back to the pointer preview when the R2 object is missing", async () => {
    const { fake, pointer } = await offloadTestBody(24);
    expect(pointer.preview).toBe(body.slice(0, 24));
    fake.objects.delete(pointer.key);
    const reader = createCasR2Store(fake.bucket, { thresholdBytes: 0, compress: false });
    const entry = toolEntry([{ type: "text", text: pointerText(pointer) }]);

    const hydrated = await hydrateEntryCasOutputs(entry, reader);

    expect(hydrated.model?.[0]).toMatchObject({
      role: "toolResult",
      content: [{ type: "text", text: pointer.preview }],
    });
    expect(fake.getKeys).toEqual([pointer.key]);
  });

  it("degrades to preview or the unavailable placeholder when R2 is unbound", async () => {
    const { pointer } = await offloadTestBody(24);
    const entry = toolEntry([{ type: "text", text: pointerText(pointer) }]);

    expect(await hydrateEntryCasOutputs(entry, undefined)).toMatchObject({
      model: [{ content: [{ type: "text", text: pointer.preview }] }],
    });
    expect(
      await hydrateEntryCasOutputs(entry, createCasR2Store(undefined, { thresholdBytes: 0 })),
    ).toMatchObject({
      model: [{ content: [{ type: "text", text: pointer.preview }] }],
    });

    const { preview: _preview, ...withoutPreview } = pointer;
    const noPreview = withoutPreview as CasPointer;
    expect(
      await hydrateEntryCasOutputs(toolEntry([{ type: "text", text: pointerText(noPreview) }]), undefined),
    ).toMatchObject({
      model: [{ content: [{ type: "text", text: "[external blob unavailable]" }] }],
    });
    expect(
      await hydrateEntryCasOutputs(toolEntry([{ type: "text", text: noPreview }]), undefined),
    ).toMatchObject({
      model: [{ content: [{ type: "text", text: "[external blob unavailable]" }] }],
    });
  });

  it("passes non-CAS entries through untouched with zero R2 calls", async () => {
    const fake = makeBucket();
    const reader = createCasR2Store(fake.bucket, { thresholdBytes: 0 });
    const entry = toolEntry([
      { type: "text", text: "plain output" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ]);

    expect(await hydrateEntryCasOutputs(entry, reader)).toBe(entry);
    expect(await hydrateEntryCasOutputs(entry, undefined)).toBe(entry);
    expect(fake.getKeys).toHaveLength(0);
    expect(fake.putKeys).toHaveLength(0);
    expect(fake.headKeys).toHaveLength(0);

    expect(await hydrateCasTextValue("plain text", reader)).toBe("plain text");
    expect(await hydrateCasTextValue("__cas1__:not-json", reader)).toBe("__cas1__:not-json");
    const unchanged = { nested: ["plain", { value: 1 }] };
    expect(await hydrateCasTextValue(unchanged, reader)).toBe(unchanged);
    expect(fake.getKeys).toHaveLength(0);
  });
});
