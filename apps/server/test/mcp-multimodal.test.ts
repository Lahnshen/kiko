import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { newChatId } from "@kiko/protocol";
import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { kikoToolsDeps, type KikoContext } from "../src/do/context.js";
import type { TockDO } from "../src/do/index.js";
import { omitOversizedLiveToolResults } from "../src/do/stream-diff.js";
import { Workspace } from "../src/files/Workspace.js";
import { extractMcpMedia, redactMcpResult } from "../src/mcp/mcp-result.js";
import type { Mcp } from "../src/mcp/Mcp.js";
import {
  SPILLOVER_MAX_BYTES,
  SPILLOVER_MAX_LINES,
  spilloverLimitsForContext,
  spillToolResult,
} from "../src/runtime/spillover.js";
import { createKikoExtension } from "../src/runtime/tools/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { scriptedAgent } from "./support/agent.js";
import { runtimeFor } from "./support/domain.js";
import { connect } from "./support/rpc.js";

const testEnv = env as unknown as Env;

// Valid 1x1 red PNG (67 bytes raw).
const SAMPLE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// Valid 1x1 JPEG (minimal valid SOI + APP0 + DQT + SOF0 + DHT + SOS + EOI).
const SAMPLE_JPEG_B64 =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

const callExtTool = async (
  instance: TockDO,
  toolName: string,
  args: Record<string, unknown>,
  conversationId = "sess-mcp-mm",
) => {
  const ctx = (instance as unknown as { kikoCtx: KikoContext }).kikoCtx;
  const ext = createKikoExtension(kikoToolsDeps(ctx));
  const tool = ext.tools?.find((t) => t.name === toolName);
  if (!tool) throw new Error(`missing_tool:${toolName}`);
  const api = { conversationId } as unknown as Parameters<typeof tool.execute>[1];
  return tool.execute(args as never, api, BACKGROUND_CONTEXT) as Promise<{
    output?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    isError?: boolean;
  }>;
};

describe("MCP multimodal results and OpenCode-style dynamic spillover", () => {
  it("scales spillover limits dynamically with model context window and enforces 50 KiB / 2,000-line ceiling", async () => {
    expect(spilloverLimitsForContext(undefined)).toEqual({
      thresholdBytes: SPILLOVER_MAX_BYTES,
      maxLines: SPILLOVER_MAX_LINES,
    });
    expect(spilloverLimitsForContext(1_000_000)).toEqual({
      thresholdBytes: 50 * 1024,
      maxLines: 2_000,
    });
    expect(spilloverLimitsForContext(200_000)).toEqual({
      thresholdBytes: 50 * 1024,
      maxLines: 2_000,
    });
    expect(spilloverLimitsForContext(32_000)).toEqual({
      thresholdBytes: 16_000,
      maxLines: 625,
    });
    expect(spilloverLimitsForContext(8_192)).toEqual({
      thresholdBytes: 8 * 1024,
      maxLines: 400,
    });

    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("mcp-dynamic-spill@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (_instance, state) => {
      const domain = runtimeFor(state);
      const workspace = domain.runSync(Workspace);

      // 25 KB payload stays inline on a 200K+ model (was spilled under old 8 KB limit),
      // but spills on a 32K small-context model.
      const mediumJson = JSON.stringify({ note: "m".repeat(25_000) });
      const bigModel = await domain.runPromise(
        spillToolResult(workspace, mediumJson, { prefix: "mcp", contextWindow: 200_000 }),
      );
      expect(bigModel.spilled).toBe(false);

      const smallModel = await domain.runPromise(
        spillToolResult(workspace, mediumJson, { prefix: "mcp", contextWindow: 32_000 }),
      );
      expect(smallModel.spilled).toBe(true);

      // >2,000 short lines spills even when under 50 KiB (OpenCode MAX_LINES rule).
      const manyLines = Array.from({ length: 2_050 }, (_, i) => `l${i}`).join("\n");
      const linesOutcome = await domain.runPromise(spillToolResult(workspace, manyLines, { prefix: "lines" }));
      expect(linesOutcome.spilled).toBe(true);
      if (linesOutcome.spilled) {
        expect(linesOutcome.envelope.totalLines).toBe(2_050);
      }
    });
  });

  it("returns native image blocks and clean metadata from mcp_call across standard, data-URI, resource, and JSON-embedded payloads", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("mcp-call-images@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const mcp = (instance as unknown as { mcp: { callTool: Mcp["Service"]["callTool"] } }).mcp;
      const origCallTool = mcp.callTool;

      let nextPayload: unknown = null;
      mcp.callTool = () => Effect.succeed(nextPayload);

      try {
        // 1. Standard MCP CallToolResult with image + metadata text
        nextPayload = {
          content: [
            { type: "text", text: JSON.stringify({ frameId: "0Ikko5H9to", width: 390, height: 262 }) },
            { type: "image", data: SAMPLE_JPEG_B64, mimeType: "image/jpeg" },
          ],
        };
        const standard = await callExtTool(instance, "mcp_call", {
          server: "canvas",
          tool: "get_screenshot",
          args: { nodeId: "0Ikko5H9to" },
        });
        expect(standard.output).toEqual([
          { type: "text", text: '{"frameId":"0Ikko5H9to","width":390,"height":262}' },
          { type: "image", data: SAMPLE_JPEG_B64, mimeType: "image/jpeg" },
        ]);

        // 2. Non-standard data: URI prefix + whitespace + image/jpg alias
        nextPayload = {
          content: [
            {
              type: "image",
              data: `data:image/jpg;base64,${SAMPLE_JPEG_B64.slice(0, 24)}\n${SAMPLE_JPEG_B64.slice(24)}`,
              mimeType: "image/jpg; charset=binary",
            },
          ],
        };
        const normalized = await callExtTool(instance, "mcp_call", {
          server: "canvas",
          tool: "get_screenshot",
        });
        expect(normalized.output?.find((p) => p.type === "image")).toEqual({
          type: "image",
          data: SAMPLE_JPEG_B64,
          mimeType: "image/jpeg",
        });

        // 3. Embedded MCP image resource + non-vision PDF resource saved to Files
        const pdfBase64 = btoa("%PDF-1.4\nhello");
        nextPayload = {
          content: [
            {
              type: "resource",
              resource: { uri: "file:///shot.png", mimeType: "image/png", blob: SAMPLE_PNG_B64 },
            },
            {
              type: "resource",
              resource: { uri: "file:///spec.pdf", mimeType: "application/pdf", blob: pdfBase64 },
            },
          ],
        };
        const resources = await callExtTool(instance, "mcp_call", {
          server: "canvas",
          tool: "export",
        });
        expect(resources.output?.find((p) => p.type === "image")).toEqual({
          type: "image",
          data: SAMPLE_PNG_B64,
          mimeType: "image/png",
        });
        const resourceText = resources.output?.find((p) => p.type === "text")?.text ?? "";
        expect(resourceText).toContain("@file:");
        expect(resourceText).toContain("spec.pdf");

        // 4. Non-spec MCP tool embedding base64 JPEG inside JSON text
        nextPayload = {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                width: 390,
                height: 262,
                mimeType: "image/jpeg",
                screenshot: SAMPLE_JPEG_B64,
              }),
            },
          ],
        };
        const embedded = await callExtTool(instance, "mcp_call", {
          server: "canvas",
          tool: "legacy_shot",
        });
        expect(embedded.output?.find((p) => p.type === "image")).toEqual({
          type: "image",
          data: SAMPLE_JPEG_B64,
          mimeType: "image/jpeg",
        });
        const embeddedText = embedded.output?.find((p) => p.type === "text")?.text ?? "";
        expect(embeddedText).toContain('"width":390');
        expect(embeddedText).toContain("[image #1: image/jpeg");
        expect(embeddedText).not.toContain(SAMPLE_JPEG_B64);
      } finally {
        mcp.callTool = origCallTool;
      }
    });
  });

  it("collects MCP images automatically during codemode (kiko.callMcp) and keeps script values base64-free", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("mcp-codemode-images@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const mcp = (instance as unknown as { mcp: { callTool: Mcp["Service"]["callTool"] } }).mcp;
      const origCallTool = mcp.callTool;
      mcp.callTool = () =>
        Effect.succeed({
          content: [
            { type: "text", text: JSON.stringify({ frame: "Home screen", width: 390, height: 262 }) },
            { type: "image", data: SAMPLE_PNG_B64, mimeType: "image/png" },
          ],
        });

      try {
        const res = await callExtTool(instance, "codemode", {
          code: `
            const shot = await kiko.callMcp("canvas", "screenshot", { id: "0Ikko5H9to" });
            return { seenFrame: shot.frame, size: shot.width + "x" + shot.height };
          `,
        });
        expect(res.isError).toBe(false);
        expect(res.output?.find((p) => p.type === "image")).toEqual({
          type: "image",
          data: SAMPLE_PNG_B64,
          mimeType: "image/png",
        });
        const text = res.output?.find((p) => p.type === "text")?.text ?? "";
        expect(JSON.parse(text)).toEqual({ seenFrame: "Home screen", size: "390x262" });
        expect(text).not.toContain(SAMPLE_PNG_B64);
      } finally {
        mcp.callTool = origCallTool;
      }
    });
  });

  it("redacts secrets in MCP text/metadata without corrupting binary image base64", async () => {
    const fakeSecret = SAMPLE_PNG_B64.slice(10, 20);
    const result = {
      content: [
        { type: "text", text: `token=${fakeSecret}` },
        { type: "image", data: SAMPLE_PNG_B64, mimeType: "image/png" },
      ],
    };
    const redacted = (await Effect.runPromise(
      redactMcpResult(result, (text) => Effect.succeed(text.split(fakeSecret).join("[REDACTED:KEY]"))),
    )) as { content: Array<{ type: string; text?: string; data?: string }> };
    expect(redacted.content[0]?.text).toBe("token=[REDACTED:KEY]");
    expect(redacted.content[1]?.data).toBe(SAMPLE_PNG_B64);
  });

  it("omits oversized live toolResult payloads (>256 KiB) from live StreamHub entries while keeping normal screenshots inline", () => {
    const smallEntry = {
      id: "e1",
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult" as const,
          toolCallId: "c1",
          toolName: "mcp_call",
          isError: false,
          content: [
            { type: "text" as const, text: '{"width":390,"height":262}' },
            { type: "image" as const, data: SAMPLE_PNG_B64, mimeType: "image/png" },
          ],
        },
      ],
    };
    expect(omitOversizedLiveToolResults(smallEntry)).toBe(smallEntry);

    const hugeEntry = {
      id: "e2",
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult" as const,
          toolCallId: "c2",
          toolName: "mcp_call",
          isError: false,
          content: [
            { type: "image" as const, data: "A".repeat(300 * 1024), mimeType: "image/png" },
          ],
        },
      ],
    };
    const guarded = omitOversizedLiveToolResults(hugeEntry);
    expect(guarded.model?.[0]).toMatchObject({
      role: "toolResult",
      content: [],
      body: { omitted: true, bytes: expect.any(Number) },
    });
  });

  it("delivers an MCP screenshot end-to-end through Harness + createFitImagesExtension into the model's toolResult", async () => {
    const kiko = await connect(
      "mcp-e2e-image@test",
      scriptedAgent({
        "check the home screen": [
          () => ({ name: "mcp_call", args: { server: "canvas", tool: "screenshot", args: { frame: "Home" } } }),
        ],
      }),
    );

    await runInDurableObject(kiko.stub, (instance: TockDO) => {
      const mcp = (instance as unknown as { mcp: { callTool: Mcp["Service"]["callTool"] } }).mcp;
      mcp.callTool = () =>
        Effect.succeed({
          content: [
            { type: "text", text: JSON.stringify({ frame: "Home screen", width: 390, height: 262 }) },
            { type: "image", data: SAMPLE_PNG_B64, mimeType: "image/png" },
          ],
        });
    });

    const threadId = newChatId();
    await kiko.call("chat.send", { sessionId: threadId, text: "check the home screen" });
    const messages = await kiko.reply(threadId, "done: check the home screen");
    const toolResult = messages.find((m) => m.role === "toolResult");
    expect(toolResult).toBeDefined();
    expect(toolResult?.role).toBe("toolResult");
    if (toolResult?.role === "toolResult") {
      expect(toolResult.content).toEqual([
        { type: "text", text: '{"frame":"Home screen","width":390,"height":262}' },
        { type: "image", mimeType: "image/png", data: expect.any(String) },
      ]);
    }
    kiko.close();
  });

  it("preserves non-image structured results unchanged in extractMcpMedia", () => {
    const plain = { ok: true, count: 3, items: [{ id: 1, title: "Hello" }] };
    const extracted = extractMcpMedia(plain);
    expect(extracted.images).toEqual([]);
    expect(extracted.binaries).toEqual([]);
    expect(extracted.value).toEqual(plain);
  });
});
