import { kikoToolsDeps, type KikoContext } from "../src/do/context.js";
import type { Plugins } from "../src/mcp/Plugins.js";
import { env, runInDurableObject } from "cloudflare:test";
import { SELF } from "./support/self.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Extension } from "@earendil-works/pi-durable";
import { compile, type JsonSchema } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import type { Threads } from "../src/channels/Threads.js";
import type { Djs } from "../src/runtime/Djs.js";
import type { Tasks } from "../src/storage/Tasks.js";
import type { TockDO } from "../src/do/index.js";
import type { Mcp } from "../src/mcp/Mcp.js";
import type { Memory } from "../src/memory/Memory.js";
import type { Skills } from "../src/memory/Skills.js";
import { inferMimeFromName } from "../src/files/mime.js";
import { formatFileRef } from "../src/files/file-model.js";
import { Writers } from "../src/files/Writers.js";
import type { Files } from "../src/files/Files.js";
import type { Settings } from "../src/storage/Settings.js";
import type { DomainRuntime } from "./support/domain.js";
import type { Surfaces } from "../src/storage/Surfaces.js";
import type { Visuals } from "../src/storage/Visuals.js";
import type { Workspace } from "../src/files/Workspace.js";
import * as Effect from "effect/Effect";
import { unzipFiltered as unzipFilteredEffect } from "../src/files/zip.js";
import type { Guards } from "../src/runtime/Guards.js";
import type { Subagents } from "../src/runtime/Subagents.js";
import { createKikoExtension, type KikoToolsDeps } from "../src/runtime/tools/index.js";
import type { Pipelines } from "../src/automation/Pipelines.js";
import type { Routines } from "../src/automation/Routines.js";
import type { Vault } from "../src/storage/Vault.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import type { Webhooks } from "../src/automation/Webhooks.js";
import { domainOf, filesOf, workspaceOf } from "./support/domain.js";

/** The ZIP helpers as promises, for test fixtures. */
const unzipFiltered = (...args: Parameters<typeof unzipFilteredEffect>) => Effect.runPromise(unzipFilteredEffect(...args));

const testEnv = env as unknown as Env;

interface DOInternals {
  plugins: Plugins["Service"];
  memory: Memory["Service"];
  vault: Vault["Service"];
  guards: Guards["Service"];
  mcp: Mcp["Service"];
  subagents: Subagents["Service"];
  settingsStore: Settings["Service"];
  domain: DomainRuntime;
  routines: Routines["Service"];
  files: Files["Service"];
  skills: Skills["Service"];
  workspace: Workspace["Service"];
  surfaces: Surfaces["Service"];
  visuals: Visuals["Service"];
  tasks: Tasks["Service"];
  djs: Djs["Service"];
  threads: Threads["Service"];
  pipelines: Pipelines["Service"];
  webhooks: Webhooks["Service"];
}

function makeDeps(instance: TockDO, overrides: Partial<KikoToolsDeps> = {}): KikoToolsDeps {
  const doInst = instance as unknown as DOInternals;
  return {
    ...kikoToolsDeps((doInst as unknown as { kikoCtx: KikoContext }).kikoCtx),
    memory: doInst.memory,
    vault: doInst.vault,
    guards: doInst.guards,
    mcp: doInst.mcp,
    subagents: doInst.subagents,
    plugins: doInst.plugins,
    domain: doInst.domain,
    settings: doInst.settingsStore,
    routines: doInst.routines,
    files: doInst.files,
    skills: doInst.skills,
    workspace: doInst.workspace,
    surfaces: doInst.surfaces,
    visuals: doInst.visuals,
    tasks: doInst.tasks,
    djs: doInst.djs,
    getLastUserQuery: () => Effect.succeed(""),
    isBackgroundSession: () => false,
    getChannelForSession: () => Effect.undefined,
    listChannels: () => Effect.sync(() => doInst.domain.runSync(doInst.threads.list())),
    createChannel: (input) => Effect.sync(() => ({ channelId: "ch-new", title: input.title })),
    postToChannel: ({ channelId }) =>
      Effect.sync(() => ({
        ok: true,
        channelId,
        handoffId: "handoff_stub",
        fromThreadId: "main",
        depth: 1,
        expectReply: false,
      })),
    readChannelHistory: () => Effect.succeed([]),
    searchHistory: () => Effect.succeed([]),
    sendEmail: () => Effect.sync(() => ({ ok: true, messageId: "<sent@kiko.test>" })),
    replyEmail: () => Effect.sync(() => ({ ok: true, messageId: "<reply@kiko.test>" })),
    listPipelines: () => Effect.sync(() => doInst.domain.runSync(doInst.pipelines.list())),
    runPipeline: () => Effect.sync(() => {
      throw new Error("unused");
    }),
    onSurfaceUpdated: () => Effect.void,
    onTaskUpdated: () => Effect.void,
    notifyOwner: () => Effect.sync(() => ({ delivered: true, queued: false, urgency: "normal" })),
    scheduleFollowup: (when, note, sid) => Effect.promise(() => instance.scheduleFollowup(when, note, sid)),
    listFollowups: (sid) => Effect.promise(() => instance.listFollowups(sid)),
    cancelFollowup: (scheduleId) => Effect.promise(() => instance.cancelFollowup(scheduleId)),
    listWebhooks: () => Effect.promise(() => instance.listWebhooks()),
    upsertWebhook: (input) => Effect.promise(() => instance.upsertWebhook(input)),
    deleteWebhook: (id) => Effect.promise(() => instance.deleteWebhook(id)),
    listWebhookErrors: (hookId, limit) => Effect.promise(() => instance.listWebhookErrors(hookId, limit)),
    onAsk: () => Effect.void,
    describeMention: () => Effect.succeed(null),
    ...overrides,
  };
}

function firstText(res: unknown): string {
  const output = (res as { output?: Array<{ type: string; text?: string }> }).output;
  return output?.[0]?.text ?? "";
}

async function callTool(
  ext: Extension,
  name: string,
  args: Record<string, unknown>,
  conversationId: string,
) {
  const tool = ext.tools?.find((t) => t.name === name);
  if (!tool) throw new Error(`missing_tool:${name}`);
  const validator = compile(tool.parameters as JsonSchema);
  const parsed = validator.validate(args);
  if (!parsed.ok) {
    throw new Error(`schema_rejected:${name}:${JSON.stringify(parsed.errors)}`);
  }
  const api = { conversationId } as unknown as Parameters<typeof tool.execute>[1];
  return tool.execute(parsed.value, api, BACKGROUND_CONTEXT);
}

function makeTestPng(width: number, height: number): Uint8Array {
  const png = new Uint8Array(33);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(png.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return png;
}

function makeTestMp4(byteLength: number): Uint8Array {
  const bytes = new Uint8Array(byteLength);
  bytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  for (let i = 12; i < byteLength; i++) {
    bytes[i] = i & 0xff;
  }
  return bytes;
}

describe("Wave 3 W12: fast multi-format file generation, parallel batching & media sharing", () => {
  it("formats @file refs and infers MIME types across media and document extensions", () => {
    expect(formatFileRef("f1", "report.pdf")).toBe("@file:f1/report.pdf");
    expect(formatFileRef("f2", "Q4 Budget Summary.xlsx")).toBe('@file:"f2/Q4 Budget Summary.xlsx"');
    expect(inferMimeFromName("hero.png")).toBe("image/png");
    expect(inferMimeFromName("demo.mp4")).toBe("video/mp4");
    expect(inferMimeFromName("clip.webm")).toBe("video/webm");
    expect(inferMimeFromName("clip.mov")).toBe("video/quicktime");
    expect(inferMimeFromName("sheet.xlsx")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(inferMimeFromName("brief.docx")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(inferMimeFromName("invite.ics")).toBe("text/calendar");
  });

  it("creates JSON, Markdown, and CSV fast with exact bytes and @file refs well under 500ms", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w12-fast-text@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const ext = createKikoExtension(makeDeps(instance));

      const t0 = Date.now();
      const jsonRes = await callTool(
        ext,
        "file_write",
        { name: "metrics.json", format: "json", data: { latencyMs: 12, ok: true } },
        "sess-fast",
      );
      const mdRes = await callTool(
        ext,
        "file_write",
        { name: "Q4 Notes.md", format: "md", content: "# Q4 Summary\n- Fast path confirmed." },
        "sess-fast",
      );
      const csvRes = await callTool(
        ext,
        "file_write",
        {
          name: "sales.csv",
          format: "csv",
          rows: [
            ["Region", "Revenue"],
            ["North America", 125000],
            ["Europe, West", 98000],
          ],
        },
        "sess-fast",
      );
      const elapsedMs = Date.now() - t0;

      const jsonFile = JSON.parse(firstText(jsonRes)) as { id: string; name: string; mime: string; ref: string; url: string };
      const mdFile = JSON.parse(firstText(mdRes)) as { id: string; name: string; mime: string; ref: string; url: string };
      const csvFile = JSON.parse(firstText(csvRes)) as { id: string; name: string; mime: string; ref: string; url: string };

      expect(elapsedMs).toBeLessThan(500);
      expect(jsonFile.mime).toBe("application/json");
      expect(jsonFile.ref).toBe(`@file:${jsonFile.id}/metrics.json`);
      expect(mdFile.mime).toBe("text/markdown");
      expect(mdFile.ref).toBe(`@file:"${mdFile.id}/Q4 Notes.md"`);
      expect(csvFile.mime).toBe("text/csv");
      expect(csvFile.ref).toBe(`@file:${csvFile.id}/sales.csv`);

      const storedJson = await filesOf(doInst).readText(jsonFile.id);
      const storedMd = await filesOf(doInst).readText(mdFile.id);
      const storedCsv = await filesOf(doInst).readText(csvFile.id);

      expect(storedJson?.text).toBe(JSON.stringify({ latencyMs: 12, ok: true }, null, 2));
      expect(storedMd?.text).toBe("# Q4 Summary\n- Fast path confirmed.");
      expect(storedCsv?.text).toContain("Region,Revenue");
      expect(storedCsv?.text).toContain('"Europe, West",98000');
    });
  });

  it("generates real PDF via lazy pdf-lib with Unicode sanitization and round-trips through unpdf readExtracted", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w12-pdf@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const ext = createKikoExtension(makeDeps(instance));

      const longParagraphs = Array.from(
        { length: 28 },
        (_, i) =>
          `Section item ${i + 1}: Quarterly update — “smart quotes” & zero crashes 🚀 with enough copy to trigger clean pagination across pages.`,
      ).join("\n\n");

      const writeRes = await callTool(
        ext,
        "file_write",
        {
          name: "launch-brief.pdf",
          format: "pdf",
          title: "Launch Readiness — Q4 “Alpha” 🚀",
          markdown: `# Executive Overview\n\nPrimary target — sub-second PDF generation.\n\n## Highlights\n- Pure JS on workerd\n- Sanitized “curly quotes” & em-dashes\n\n${longParagraphs}`,
          tables: [
            {
              headers: ["Milestone", "Owner", "Status"],
              rows: [
                ["PDF Writer", "Edge Team", "Complete"],
                ["Range Streaming", "Platform", "Verified"],
              ],
            },
          ],
        },
        "sess-pdf",
      );

      const created = JSON.parse(firstText(writeRes)) as { id: string; mime: string; ref: string };
      expect(created.mime).toBe("application/pdf");
      expect(created.ref).toBe(`@file:${created.id}/launch-brief.pdf`);

      const raw = await filesOf(doInst).get(created.id);
      expect(raw).not.toBeNull();
      expect(new TextDecoder().decode(raw!.bytes.subarray(0, 5))).toBe("%PDF-");

      const extracted = await filesOf(doInst).readExtracted(created.id);
      expect(extracted?.kind).toBe("pdf");
      expect(extracted?.text).toContain("Launch Readiness -- Q4");
      expect(extracted?.text).toContain("Executive Overview");
      expect(extracted?.text).toContain("PDF Writer");
      expect(Number(extracted?.metadata?.pages)).toBeGreaterThanOrEqual(2);

      const readRes = await callTool(ext, "file_read", { id: created.id }, "sess-pdf");
      const readPayload = JSON.parse(firstText(readRes)) as {
        id: string;
        kind: string;
        text: string;
        ref: string;
        url: string;
        metadata?: { pages?: number };
      };
      expect(readPayload.kind).toBe("pdf");
      expect(readPayload.text).toContain("Range Streaming");
      expect(readPayload.ref).toBe(created.ref);
      expect(readPayload.url).toBe(`/api/files/${created.id}`);
      expect(Number(readPayload.metadata?.pages)).toBeGreaterThanOrEqual(2);
    });
  });

  it("generates real DOCX via lazy docx and round-trips through W10 fflate extractor", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w12-docx@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const ext = createKikoExtension(makeDeps(instance));

      const writeRes = await callTool(
        ext,
        "file_write",
        {
          name: "architecture-memo.docx",
          format: "docx",
          title: "Cloudflare Edge Memo",
          markdown:
            "# Goals\n\nKeep cold starts lean with lazy imports.\n\n## Action Items\n- Ship DOCX writer\n- Verify round-trip extraction",
          tables: [
            {
              headers: ["Format", "Engine"],
              rows: [
                ["DOCX", "docx"],
                ["XLSX", "fflate"],
              ],
            },
          ],
        },
        "sess-docx",
      );

      const created = JSON.parse(firstText(writeRes)) as { id: string; mime: string; ref: string };
      expect(created.mime).toBe(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      );
      expect(created.ref).toBe(`@file:${created.id}/architecture-memo.docx`);

      const raw = await filesOf(doInst).get(created.id);
      expect(raw!.bytes[0]).toBe(0x50);
      expect(raw!.bytes[1]).toBe(0x4b);

      const extracted = await filesOf(doInst).readExtracted(created.id);
      expect(extracted?.kind).toBe("docx");
      expect(extracted?.text).toContain("Cloudflare Edge Memo");
      expect(extracted?.text).toContain("Keep cold starts lean with lazy imports.");
      expect(extracted?.text).toContain("Ship DOCX writer");
      expect(extracted?.text).toContain("| Format | Engine |");
      expect(extracted?.text).toContain("| DOCX | docx |");

      const readRes = await callTool(ext, "file_read", { id: created.id }, "sess-docx");
      const readPayload = JSON.parse(firstText(readRes)) as { kind: string; text: string; ref: string };
      expect(readPayload.kind).toBe("docx");
      expect(readPayload.text).toContain("| XLSX | fflate |");
      expect(readPayload.ref).toBe(created.ref);
    });
  });

  it("generates real multi-sheet XLSX via fflate and round-trips through W10 extractor", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w12-xlsx@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const ext = createKikoExtension(makeDeps(instance));

      const writeRes = await callTool(
        ext,
        "file_write",
        {
          name: "financials.xlsx",
          format: "xlsx",
          sheets: [
            {
              name: "Revenue & ARR",
              headers: ["Quarter", "ARR", "Profitable"],
              rows: [
                ["Q1", 410000, true],
                ["Q2", 525000, false],
              ],
            },
            {
              name: "Notes",
              headers: ["Key", "Value"],
              rows: [["Formula <check>", "100% pure JS"]],
            },
          ],
        },
        "sess-xlsx",
      );

      const created = JSON.parse(firstText(writeRes)) as { id: string; mime: string; ref: string };
      expect(created.mime).toBe(
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );

      const raw = await filesOf(doInst).get(created.id);
      expect(raw!.bytes[0]).toBe(0x50);
      expect(raw!.bytes[1]).toBe(0x4b);

      const extracted = await filesOf(doInst).readExtracted(created.id);
      expect(extracted?.kind).toBe("xlsx");
      expect(extracted?.text).toContain("## Revenue & ARR");
      expect(extracted?.text).toContain("| Quarter | ARR | Profitable |");
      expect(extracted?.text).toContain("| Q1 | 410000 | TRUE |");
      expect(extracted?.text).toContain("| Q2 | 525000 | FALSE |");
      expect(extracted?.text).toContain("## Notes");
      expect(extracted?.text).toContain("| Formula <check> | 100% pure JS |");
      expect(extracted?.metadata?.sheets).toEqual(["Revenue & ARR", "Notes"]);
    });
  });

  it("bundles stored PNG, /workspace/notes.md, and inline data.json into a ZIP with exact bytes", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w12-zip@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const ext = createKikoExtension(makeDeps(instance));

      const pngBytes = makeTestPng(800, 600);
      const pngMeta = await filesOf(doInst).put("diagram.png", "image/png", pngBytes, "sess-zip");
      workspaceOf(doInst).write("/workspace/notes.md", "# Bundle Notes\nIncluded from workspace.");
      const inlineJson = JSON.stringify({ bundled: true, count: 3 }, null, 2);

      const zipRes = await callTool(
        ext,
        "file_write",
        {
          name: "deliverable.zip",
          format: "zip",
          entries: [
            { name: "assets/diagram.png", fileId: pngMeta.id },
            { workspacePath: "/workspace/notes.md" },
            { name: "data.json", content: inlineJson },
          ],
        },
        "sess-zip",
      );

      const created = JSON.parse(firstText(zipRes)) as { id: string; mime: string; ref: string };
      expect(created.mime).toBe("application/zip");
      expect(created.ref).toBe(`@file:${created.id}/deliverable.zip`);

      const storedZip = await filesOf(doInst).get(created.id);
      const unzipped = await unzipFiltered(storedZip!.bytes, { maxTotalBytes: 20 * 1024 * 1024 });
      const utf8 = new TextDecoder();
      expect(Object.keys(unzipped).sort()).toEqual(["assets/diagram.png", "data.json", "notes.md"]);
      expect(Array.from(unzipped["assets/diagram.png"]!)).toEqual(Array.from(pngBytes));
      expect(utf8.decode(unzipped["notes.md"]!)).toBe("# Bundle Notes\nIncluded from workspace.");
      expect(utf8.decode(unzipped["data.json"]!)).toBe(inlineJson);
    });
  });

  it("creates 6 mixed files concurrently via parallel batching in <2s and rolls back on partial failure", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w12-batch@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const ext = createKikoExtension(makeDeps(instance));

      const t0 = Date.now();
      const batchRes = await callTool(
        ext,
        "file_write",
        {
          files: [
            { name: "summary.json", format: "json", data: { batch: 6, ok: true } },
            { name: "metrics.csv", format: "csv", rows: [["k", "v"], ["p95", "14ms"]] },
            { name: "readme.md", format: "md", content: "# Parallel Batch\nSix files at once." },
            { name: "report.pdf", format: "pdf", title: "Batch PDF", markdown: "Parallel generated PDF." },
            {
              name: "numbers.xlsx",
              format: "xlsx",
              sheets: [{ name: "Data", headers: ["Item", "Count"], rows: [["Widgets", 42]] }],
            },
            { name: "pack.zip", format: "zip", entries: [{ name: "hello.txt", content: "inside zip" }] },
          ],
        },
        "sess-batch",
      );
      const elapsedMs = Date.now() - t0;

      expect(batchRes.isError).toBeFalsy();
      expect(elapsedMs).toBeLessThan(2000);
      const payload = JSON.parse(firstText(batchRes)) as {
        files: Array<{ id: string; name: string; mime: string; size: number; url: string; ref: string }>;
      };
      expect(payload.files).toHaveLength(6);
      expect(payload.files.map((f) => f.name)).toEqual([
        "summary.json",
        "metrics.csv",
        "readme.md",
        "report.pdf",
        "numbers.xlsx",
        "pack.zip",
      ]);
      for (const f of payload.files) {
        expect(f.size).toBeGreaterThan(0);
        expect(f.url).toBe(`/api/files/${f.id}`);
        expect(f.ref).toBe(formatFileRef(f.id, f.name));
      }

      const countBeforeFail = filesOf(doInst).list().length;
      const failedBatch = await callTool(
        ext,
        "file_write",
        {
          files: [
            { name: "ok-one.txt", format: "text", content: "should never commit" },
            { name: "broken.json", format: "json", content: "{not-valid-json" },
          ],
        },
        "sess-batch",
      );
      expect(failedBatch.isError).toBe(true);
      expect(filesOf(doInst).list().length).toBe(countBeforeFail);
    });
  });

  it("finds and shares PNG/MP4/workspace files and serves MP4 with HTTP 206 Range + 416 handling", async () => {
    const owner = "w12-media-range@test";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

    const pngBytes = makeTestPng(1280, 720);
    const mp4Bytes = makeTestMp4(256);

    const { pngId, mp4Id } = await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const ext = createKikoExtension(makeDeps(instance));

      const pngMeta = await filesOf(doInst).put("hero screenshot.png", "image/png", pngBytes, "sess-media");
      const mp4Meta = await filesOf(doInst).put("product-demo.mp4", "video/mp4", mp4Bytes, "sess-media");
      workspaceOf(doInst).write("/workspace/release-notes.md", "# Release 2.0\nRange streaming ready.");

      const pngSearch = JSON.parse(
        firstText(await callTool(ext, "file_read", { query: "png" }, "sess-media")),
      ) as { files: Array<{ id: string; ref: string; url: string }> };
      expect(pngSearch.files.some((f) => f.id === pngMeta.id && f.ref === `@file:"${pngMeta.id}/hero screenshot.png"`)).toBe(true);

      const mp4Search = JSON.parse(
        firstText(await callTool(ext, "file_read", { query: "mp4" }, "sess-media")),
      ) as { files: Array<{ id: string; ref: string; url: string }> };
      expect(mp4Search.files.some((f) => f.id === mp4Meta.id && f.url === `/api/files/${mp4Meta.id}`)).toBe(true);

      const pngRead = JSON.parse(
        firstText(await callTool(ext, "file_read", { id: pngMeta.id }, "sess-media")),
      ) as { id: string; binary: boolean; dimensions?: { width: number; height: number }; ref: string; url: string };
      expect(pngRead.binary).toBe(true);
      expect(pngRead.dimensions).toEqual({ width: 1280, height: 720 });
      expect(pngRead.ref).toBe(`@file:"${pngMeta.id}/hero screenshot.png"`);

      const mp4Read = JSON.parse(
        firstText(await callTool(ext, "file_read", { id: mp4Meta.id }, "sess-media")),
      ) as { id: string; binary: boolean; mime: string; ref: string; url: string };
      expect(mp4Read.binary).toBe(true);
      expect(mp4Read.mime).toBe("video/mp4");
      expect(mp4Read.ref).toBe(`@file:${mp4Meta.id}/product-demo.mp4`);

      const countBeforeShare = filesOf(doInst).list().length;
      const sharedMp4 = JSON.parse(
        firstText(await callTool(ext, "file_write", { shareFileId: mp4Meta.id }, "sess-media")),
      ) as { id: string; name: string; mime: string; size: number; url: string; ref: string };
      expect(sharedMp4).toEqual({
        id: mp4Meta.id,
        name: "product-demo.mp4",
        mime: "video/mp4",
        size: 256,
        url: `/api/files/${mp4Meta.id}`,
        ref: `@file:${mp4Meta.id}/product-demo.mp4`,
      });
      expect(filesOf(doInst).list().length).toBe(countBeforeShare);

      const sharedWs = JSON.parse(
        firstText(
          await callTool(ext, "file_write", { shareWorkspacePath: "/workspace/release-notes.md" }, "sess-media"),
        ),
      ) as { id: string; name: string; mime: string; ref: string; url: string };
      expect(sharedWs.name).toBe("release-notes.md");
      expect(sharedWs.mime).toBe("text/markdown");
      expect(sharedWs.ref).toBe(`@file:${sharedWs.id}/release-notes.md`);
      const sharedWsText = await filesOf(doInst).readText(sharedWs.id);
      expect(sharedWsText?.text).toContain("Range streaming ready.");

      const listing = JSON.parse(
        firstText(await callTool(ext, "file_read", {}, "sess-media")),
      ) as { files: Array<{ id: string; ref: string; url: string }> };
      expect(listing.files.every((f) => f.ref.startsWith("@file:") && f.url === `/api/files/${f.id}`)).toBe(true);

      return { pngId: pngMeta.id, mp4Id: mp4Meta.id };
    });

    const headRes = await SELF.fetch(`https://kiko.local/api/files/${mp4Id}`, {
      method: "HEAD",
      headers: { "x-kiko-owner": owner },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("accept-ranges")).toBe("bytes");
    expect(headRes.headers.get("content-length")).toBe("256");
    expect(headRes.headers.get("content-disposition")).toContain('inline; filename="product-demo.mp4"');

    const rangeRes = await SELF.fetch(`https://kiko.local/api/files/${mp4Id}`, {
      method: "GET",
      headers: { "x-kiko-owner": owner, range: "bytes=0-15" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("accept-ranges")).toBe("bytes");
    expect(rangeRes.headers.get("content-range")).toBe("bytes 0-15/256");
    expect(rangeRes.headers.get("content-length")).toBe("16");
    expect(Array.from(new Uint8Array(await rangeRes.arrayBuffer()))).toEqual(Array.from(mp4Bytes.subarray(0, 16)));

    const suffixRes = await SELF.fetch(`https://kiko.local/api/files/${mp4Id}`, {
      method: "GET",
      headers: { "x-kiko-owner": owner, range: "bytes=-16" },
    });
    expect(suffixRes.status).toBe(206);
    expect(suffixRes.headers.get("content-range")).toBe("bytes 240-255/256");
    expect(Array.from(new Uint8Array(await suffixRes.arrayBuffer()))).toEqual(Array.from(mp4Bytes.subarray(240, 256)));

    const oobRes = await SELF.fetch(`https://kiko.local/api/files/${mp4Id}`, {
      method: "GET",
      headers: { "x-kiko-owner": owner, range: "bytes=300-400" },
    });
    expect(oobRes.status).toBe(416);
    expect(oobRes.headers.get("accept-ranges")).toBe("bytes");
    expect(oobRes.headers.get("content-range")).toBe("bytes */256");

    const fullPngRes = await SELF.fetch(`https://kiko.local/api/files/${pngId}`, {
      method: "GET",
      headers: { "x-kiko-owner": owner },
    });
    expect(fullPngRes.status).toBe(200);
    expect(fullPngRes.headers.get("accept-ranges")).toBe("bytes");
    expect(Array.from(new Uint8Array(await fullPngRes.arrayBuffer()))).toEqual(Array.from(pngBytes));
  });

  it("exposes createFile, createFiles, shareFile, and searchFiles in djs and enforces readOnly", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w12-djs@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      workspaceOf(doInst).write("/workspace/draft.md", "# Codemode Draft\nShared via djs.");

      const run = await doInst.domain.runPromise(doInst.djs.runCode(`
        const single = await kiko.createFile({
          name: "single.json",
          format: "json",
          data: { source: "djs", items: [1, 2, 3] },
        });
        const batch = await kiko.createFiles([
          { name: "b1.md", format: "md", content: "# Batch One" },
          { name: "b2.csv", format: "csv", rows: [["a", "b"], [1, 2]] },
        ]);
        const sharedExisting = await kiko.shareFile(single.id);
        const sharedWs = await kiko.shareFile("/workspace/draft.md");
        const hits = await kiko.searchFiles("Codemode");
        return { single, batch, sharedExisting, sharedWs, hits };
      `));
      expect(run.ok, run.error).toBe(true);
      const val = JSON.parse(run.valueJson!) as {
        single: { id: string; ref: string };
        batch: Array<{ id: string; name: string; ref: string }>;
        sharedExisting: { id: string; ref: string };
        sharedWs: { id: string; name: string; mime: string; ref: string };
        hits: Array<{ id: string; ref: string }>;
      };
      expect(val.single.ref).toBe(`@file:${val.single.id}/single.json`);
      expect(val.batch).toHaveLength(2);
      expect(val.sharedExisting.id).toBe(val.single.id);
      expect(val.sharedWs.name).toBe("draft.md");
      expect(val.sharedWs.mime).toBe("text/markdown");
      expect(val.hits.some((h) => h.id === val.sharedWs.id)).toBe(true);

      const blockedCreate = await doInst.domain.runPromise(doInst.djs.runCode(
        `return await kiko.createFile({ name: "nope.txt", content: "blocked" });`,
        {},
        { readOnly: true },
      ));
      expect(blockedCreate.ok).toBe(false);
      expect(blockedCreate.error).toContain("background_read_only");

      const blockedBatch = await doInst.domain.runPromise(doInst.djs.runCode(
        `return await kiko.createFiles([{ name: "nope.txt", content: "blocked" }]);`,
        {},
        { readOnly: true },
      ));
      expect(blockedBatch.ok).toBe(false);
      expect(blockedBatch.error).toContain("background_read_only");

      const blockedShareWs = await doInst.domain.runPromise(doInst.djs.runCode(
        `return await kiko.shareFile("/workspace/draft.md");`,
        {},
        { readOnly: true },
      ));
      expect(blockedShareWs.ok).toBe(false);
      expect(blockedShareWs.error).toContain("background_read_only");
    });
  });

  it("supports base64 binary artifacts and keeps tool count <= 32 with @file guidance in kiko_static", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w12-budget@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const bin = await domainOf(instance).runPromise(
        Writers.use((writers) => writers.generate({ name: "pixel.png", format: "binary", base64: "iVBORw0KGgo=" })),
      );
      expect(bin.mime).toBe("image/png");
      expect(Array.from(bin.bytes)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      const ext = createKikoExtension(makeDeps(instance));
      expect((ext.tools ?? []).length).toBeLessThanOrEqual(32);

      const staticSection = ext.sections?.find((s) => s.key === "kiko_static");
      if (!staticSection) throw new Error("missing_kiko_static");
      const rendered = await staticSection.render(
        { conversationId: "sess-static" } as unknown as Parameters<typeof staticSection.render>[0],
        BACKGROUND_CONTEXT,
      );
      expect(rendered).toContain("@file:<id>/<name>");
      expect(rendered).toContain("createFiles");
      expect(rendered).toContain("shareFile");
      expect(rendered).toContain("searchFiles");

      const doInst = instance as unknown as DOInternals;
      // Workspace edit preserves literal "$" patterns ($&, $$, $1).
      workspaceOf(doInst).write("/workspace/price.txt", "price: PLACEHOLDER");
      workspaceOf(doInst).edit("/workspace/price.txt", "PLACEHOLDER", "$& $$ $1 $99");
      expect(workspaceOf(doInst).read("/workspace/price.txt")).toBe("price: $& $$ $1 $99");

      // Visuals["Service"].renderDocument checks expectedNonce when supplied.
      const vis = doInst.domain.runSync(doInst.visuals.upsert({
        id: "vis-render-helper",
        title: "Helper <Test>",
        html: "<div>ok</div>",
      }));
      expect(vis.ok).toBe(true);
      doInst.domain.runSync(doInst.visuals.setShareToken("vis-render-helper", "nonce-abc"));
      expect(doInst.domain.runSync(doInst.visuals.renderDocument("vis-render-helper", "https://kiko.local", "wrong"))).toBeNull();
      const renderedDoc = doInst.domain.runSync(doInst.visuals.renderDocument("vis-render-helper", "https://kiko.local", "nonce-abc"));
      expect(renderedDoc?.document).toContain("<title>Helper &lt;Test&gt;</title>");
    });
  });
});
