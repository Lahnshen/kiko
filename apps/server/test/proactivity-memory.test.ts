import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { env, runInDurableObject } from "cloudflare:test";
import { SELF } from "./support/self.js";
import { describe, expect, it } from "vitest";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry } from "@earendil-works/pi-durable";
import { kikoToolsDeps, searchHistory, type KikoContext } from "../src/do/context.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import {
  type Memory,
} from "../src/memory/Memory.js";
import { HEARTBEAT_ROUTINE_ID, HEARTBEAT_TRIAGE_SESSION } from "../src/automation/routine-records.js";
import { nextLocalOccurrence } from "../src/automation/schedule.js";
import { parseMimeEmail, stripHtmlToText } from "../src/channels/email-mime.js";
import { signShareToken, verifyShareToken, type Visuals } from "../src/storage/Visuals.js";
import type { Surfaces } from "../src/storage/Surfaces.js";
import type { Pipelines } from "../src/automation/Pipelines.js";
import type { Routines } from "../src/automation/Routines.js";
import type { Threads } from "../src/channels/Threads.js";
import type { Settings } from "../src/storage/Settings.js";
import { domainOf, filesOf, memoryWith, routinesOf } from "./support/domain.js";
import { cosineSimilarity, reciprocalRankFusion } from "../src/memory/Embeddings.js";
import type { DomainRuntime } from "./support/domain.js";
import type { Files } from "../src/files/Files.js";
import type { Skills } from "../src/memory/Skills.js";
import type { Guards } from "../src/runtime/Guards.js";
import type { Subagents } from "../src/runtime/Subagents.js";
import { createKikoExtension } from "../src/runtime/tools/index.js";
import { DEFAULT_OWNER, type TockDO } from "../src/do/index.js";
import { Djs } from "../src/runtime/Djs.js";
import { connect } from "./support/rpc.js";

const testEnv = env as unknown as Env;

describe("Workstream 5: Memory, Proactivity, MIME Email, Live Surfaces, Pipelines & Guards", () => {
  it("consolidates channel memory with topics, respects memoryPaused, records failures, and resets cleanly", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w5-memory-consolidate@test"));
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as Pick<TockDO, "request"> & {
        memory: Memory["Service"];
        settingsStore: Settings["Service"];
  domain: DomainRuntime;
        threads: Threads["Service"];
      };
      const chId = crypto.randomUUID();
      doInst.domain.runSync(doInst.threads.bind(chId, "sess-alpha"));

      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage(
          JSON.stringify({
            coreContent: "Owner is an engineering lead.",
            channelContent: "Project Alpha ships Friday.",
            addItems: [
              { kind: "fact", topic: "people", content: "Sam leads design review", scope: "global" },
              { kind: "decision", topic: "projects", content: "Freeze Alpha API on Thursday", scope: "channel" },
            ],
          }),
        ),
        fauxAssistantMessage("not valid json at all"),
      ]);
      const model = faux.getModel();

      const res = await doInst.domain.runPromise(doInst.memory.consolidateWithModel(
        models,
        model,
        "sess-alpha",
        "User: Sam leads design review and we freeze Alpha API on Thursday.",
        undefined,
        chId,
      ));
      expect(res.updated).toBe(true);
      expect(res.addedFacts).toBe(2);
      expect(doInst.domain.runSync(doInst.memory.getCore()).content).toBe("Owner is an engineering lead.");
      expect(doInst.domain.runSync(doInst.memory.getChannelMemory(chId)).content).toBe("Project Alpha ships Friday.");
      const topics = doInst.domain.runSync(doInst.memory.listTopics(chId));
      expect(topics.find((t) => t.topic === "people")?.items[0]?.content).toContain("Sam leads design");
      expect(topics.find((t) => t.topic === "projects")?.items[0]?.channelId).toBe(chId);

      await expect(
        doInst.domain.runPromise(doInst.memory.consolidateWithModel(models, model, "sess-alpha", "hi", undefined, chId)),
      ).rejects.toThrow("consolidation_no_json_object");

      doInst.domain.runSync(doInst.memory.recordConsolidationFailure("sess-alpha", "consolidation_no_json_object"));
      const failures = doInst.domain.runSync(doInst.memory.listConsolidationFailures());
      expect(failures[0]?.sessionId).toBe("sess-alpha");
      expect(failures[0]?.error).toBe("consolidation_no_json_object");

      doInst.domain.runSync(doInst.settingsStore.update({ memoryPaused: true }));
      const djsPaused = await doInst.domain.runPromise(Djs.use((djs) => djs.runCode(`return await kiko.memorySave("fact", "should not save");`)));
      expect(djsPaused.ok).toBe(true);
      expect(JSON.parse(djsPaused.valueJson!)).toEqual({ paused: true, addedIds: [] });

      const chReset = doInst.domain.runSync(doInst.memory.reset(chId));
      expect(chReset.clearedCore).toBe(false);
      expect(chReset.clearedChannels).toBe(1);
      expect(chReset.clearedItems).toBe(1);
      expect(doInst.domain.runSync(doInst.memory.getChannelMemory(chId)).content).toBe("");
      expect(doInst.domain.runSync(doInst.memory.getCore()).content).toBe("Owner is an engineering lead.");

      const fullReset = await doInst.request("memory.reset", {});
      expect((fullReset as { clearedCore: boolean }).clearedCore).toBe(true);
      expect(doInst.domain.runSync(doInst.memory.getCore()).content).toBe("");
      expect(doInst.domain.runSync(doInst.memory.recent(10))).toHaveLength(0);
    });
  });

  it("performs hybrid FTS5 + embedding RRF search and falls back cleanly when unconfigured", async () => {
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0]))).toBeCloseTo(1, 5);
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([0, 1]))).toBeCloseTo(0, 5);
    const fused = reciprocalRankFusion([
      [
        { id: "a", item: "A" },
        { id: "b", item: "B" },
      ],
      [
        { id: "b", item: "B" },
        { id: "c", item: "C" },
      ],
    ]);
    expect(fused[0]).toBe("B");

    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w5-hybrid-mem@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      expect(memoryWith(state).hasEmbedder()).toBe(false);

      const mockEmbed = async (texts: readonly string[]) =>
        texts.map((t) => {
          const lower = t.toLowerCase();
          if (lower.includes("usual") || lower.includes("cortado") || lower.includes("oat")) {
            return new Float32Array([1, 0, 0]);
          }
          if (lower.includes("design") || lower.includes("alex")) {
            return new Float32Array([0, 1, 0]);
          }
          return new Float32Array([0, 0, 1]);
        });

      const memory = memoryWith(state, mockEmbed);
      await memory.applyBatchWithEmbeddings({
        addItems: [
          { kind: "preference", topic: "preferences", content: "Orders an oat milk cortado every morning" },
          { kind: "fact", topic: "people", content: "Alex leads product design" },
          { kind: "fact", topic: "projects", content: "Database runs on SQLite" },
        ],
      });

      const semanticHits = await memory.searchHybrid("my usual coffee", 3);
      expect(semanticHits[0]?.content).toContain("oat milk cortado");

      const ftsOnlyHits = await memoryWith(state).searchHybrid("SQLite", 3);
      expect(ftsOnlyHits[0]?.content).toContain("SQLite");

      const failing = memoryWith(state, async () => {
        throw new Error("embedding_api_503");
      });
      await expect(failing.searchHybrid("coffee", 3)).rejects.toThrow("embedding_api_503");
    });
  });

  it("indexes cross-chat transcripts in tock_transcript_fts for searchHistory", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w5-transcript-fts@test"));
    const { engId, engSession, opsId, opsSession } = await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as {
        lifecycle: { start: () => Promise<void> };
        harness: { sessions: { create: () => Promise<{ id: unknown }> } };
        threads: Threads["Service"];
        domain: DomainRuntime;
        models: MutableModels;
        updateSettings: (patch: { model: string }) => Promise<unknown>;
      };
      await doInst.lifecycle.start();
      const faux = fauxProvider();
      doInst.models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("Logged the billing worker migration to durable queues."),
        fauxAssistantMessage("Noted the PagerDuty weekend shift escalation update."),
      ]);
      const model = faux.getModel();
      await doInst.updateSettings({ model: `${model.provider}/${model.id}` });
      const s1 = String((await doInst.harness.sessions.create()).id);
      const s2 = String((await doInst.harness.sessions.create()).id);
      const id1 = crypto.randomUUID();
      const id2 = crypto.randomUUID();
      doInst.domain.runSync(doInst.threads.bind(id1, s1));
      doInst.domain.runSync(doInst.threads.bind(id2, s2));
      return { engId: id1, engSession: s1, opsId: id2, opsSession: s2 };
    });

    await stub.chatPrompt("We decided to migrate the billing worker to durable queues.", engSession);
    await stub.chatPrompt("PagerDuty escalation policy updated for weekend shifts.", opsSession);

    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as { kikoCtx: KikoContext };
      const hits = doInst.kikoCtx.domain.runSync(searchHistory(doInst.kikoCtx, "billing queues"));
      expect(hits.length).toBeGreaterThanOrEqual(1);
      expect(hits[0]?.channelId).toBe(engId);
      expect(hits[0]?.text).toContain("durable queues");

      const scoped = doInst.kikoCtx.domain.runSync(searchHistory(doInst.kikoCtx, "billing", opsId));
      expect(scoped).toHaveLength(0);
    });
  });

  it("computes DST-safe local schedules, skips heartbeat during quiet hours, hides triage session, and settles routine runs", async () => {
    // Spring-forward in America/New_York: 2026-03-08 02:00 EST -> 03:00 EDT (-4h)
    const beforeSpring = new Date("2026-03-08T05:00:00Z");
    expect(nextLocalOccurrence("08:00", "America/New_York", beforeSpring).toISOString()).toBe(
      "2026-03-08T12:00:00.000Z",
    );
    // Fall-back in America/New_York: 2026-11-01 02:00 EDT -> 01:00 EST (-5h)
    const beforeFall = new Date("2026-11-01T05:00:00Z");
    expect(nextLocalOccurrence("08:00", "America/New_York", beforeFall).toISOString()).toBe(
      "2026-11-01T13:00:00.000Z",
    );

    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w5-quiet-proactivity@test"));
    const now = new Date();
    const curMin = now.getUTCHours() * 60 + now.getUTCMinutes();
    const fmt = (m: number) =>
      `${String(Math.floor(((m % 1440) + 1440) % 1440 / 60)).padStart(2, "0")}:${String(((m % 1440) + 1440) % 1440 % 60).padStart(2, "0")}`;

    await stub.updateSettings({
      timezone: "UTC",
      proactiveHeartbeat: true,
      quietHoursStart: fmt(curMin - 15),
      quietHoursEnd: fmt(curMin + 60),
    });

    const quietRes = await stub.triggerRoutineNow(HEARTBEAT_ROUTINE_ID);
    expect(quietRes).toEqual({ ran: true, skippedUnchanged: false, wokeModel: false, runId: expect.any(String) });

    await runInDurableObject(stub, async (instance) => {
      const routines = routinesOf(instance);
      const { threads } = instance as unknown as { threads: Threads["Service"] };
      const domain = domainOf(instance);
      const runs = routines.listRuns(HEARTBEAT_ROUTINE_ID);
      expect(runs[0]?.status).toBe("skipped");
      expect(runs[0]?.summary).toBe("quiet_hours");

      const triageThread = domain.runSync(threads.thread(HEARTBEAT_TRIAGE_SESSION));
      expect(triageThread).toBeTruthy();
      expect(domain.runSync(threads.list()).some((t) => t.session === HEARTBEAT_TRIAGE_SESSION)).toBe(false);

      const custom = await routines.upsert({
        name: "Settlement Test",
        schedule: "0 * * * *",
        scheduleType: "cron",
        prompt: "Check status",
        checkScript: null,
        quietIfUnchanged: false,
        enabled: true,
      });
      const runId = routines.startRun(custom.id);
      routines.attachOperation(runId, "sess-r1", "op-123");
      expect(routines.listRuns(custom.id)[0]?.status).toBe("running");
      expect(routines.listRuns(custom.id)[0]?.operationId).toBe("op-123");

      const settled = routines.settleByOperationOrSession(null, "sess-r1", { status: "failed", error: "provider_500" });
      expect(settled?.status).toBe("failed");
      expect(settled?.error).toBe("provider_500");
    });
  });

  it("parses multipart MIME emails (quoted-printable, base64, HTML fallback) and stores attachments in FileStore", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngB64 = btoa(String.fromCharCode(...pngBytes));
    const rawMultipart = [
      "From: Alice <alice@example.com>",
      "To: finance@kiko.local",
      "Subject: =?UTF-8?B?UTQgUmVwb3J0?=",
      'Content-Type: multipart/mixed; boundary="outer-bound"',
      "",
      "--outer-bound",
      'Content-Type: multipart/alternative; boundary="inner-bound"',
      "",
      "--inner-bound",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "Hello=20team,=0D=0AHere is the Q4 summary=2E",
      "--inner-bound",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<html><body><p>Hello team</p></body></html>",
      "--inner-bound--",
      "--outer-bound",
      'Content-Type: image/png; name="chart.png"',
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="chart.png"',
      "",
      pngB64,
      "--outer-bound--",
    ].join("\r\n");

    const parsed = await parseMimeEmail(rawMultipart);
    expect(parsed.subject).toBe("Q4 Report");
    expect(parsed.text).toContain("Hello team,");
    expect(parsed.text).toContain("Here is the Q4 summary.");
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]?.filename).toBe("chart.png");
    expect(parsed.attachments[0]?.mime).toBe("image/png");
    expect(Array.from(parsed.attachments[0]!.bytes)).toEqual(Array.from(pngBytes));

    const htmlOnlyRaw = [
      "Content-Type: text/html; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      btoa("<html><head><style>p{color:red}</style></head><body><h1>Invoice &amp; Receipt</h1><p>Total: $42</p></body></html>"),
    ].join("\r\n");
    const htmlParsed = await parseMimeEmail(htmlOnlyRaw);
    expect(htmlParsed.text).toContain("Invoice & Receipt");
    expect(htmlParsed.text).toContain("Total: $42");
    expect(stripHtmlToText("<script>alert(1)</script><p>Safe</p>")).toBe("Safe");

    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w5-mime-email@test"));
    const res = await stub.handleEmail(
      "alice@example.com",
      "owner@kiko.local",
      "Fallback Subject",
      rawMultipart,
      "<msg-1@example.com>",
    );
    expect(res.accepted).toBe(true);
    expect(res.attachmentIds).toHaveLength(1);

    await runInDurableObject(stub, async (instance) => {
      const files = filesOf(instance);
      const stored = await files.get(res.attachmentIds![0]!);
      expect(stored?.meta.name).toBe("chart.png");
      expect(stored?.meta.mime).toBe("image/png");
      expect(Array.from(stored!.bytes)).toEqual(Array.from(pngBytes));
    });
  });

  it("patches routine-bound Live Surfaces at 0 LLM tokens and serves signed shareable Pages at /p/:token", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w5-surfaces-pages@test"));
    let routineId = "";
    await runInDurableObject(stub, async (instance) => {
      const routines = routinesOf(instance);
      const { surfaces } = instance as unknown as { surfaces: Surfaces["Service"] };
      const domain = domainOf(instance);
      const created = (await domain.runPromise(surfaces.upsert({
        id: "metrics-panel",
        title: "Live Metrics",
        layout: [{ type: "Stats", items: [{ label: "Active Users", value: { $bind: "/users" } }] }],
        data: { users: 10 },
      })));
      expect(created.ok).toBe(true);

      const r = await routines.upsert({
        name: "Metrics Watcher",
        schedule: "*/5 * * * *",
        scheduleType: "cron",
        prompt: "Unused when patching surface",
        checkScript: `return { patches: [{ path: "/users", value: 42 }] };`,
        quietIfUnchanged: false,
        enabled: true,
        surfaceId: "metrics-panel",
      });
      routineId = r.id;
    });

    const runRes = await stub.triggerRoutineNow(routineId);
    expect(runRes).toEqual({ ran: true, skippedUnchanged: false, wokeModel: false, runId: expect.any(String) });

    await runInDurableObject(stub, async (instance) => {
      const routines = routinesOf(instance);
      const { surfaces, visuals } = instance as unknown as {
        surfaces: Surfaces["Service"];
        visuals: Visuals["Service"];
      };
      const domain = domainOf(instance);
      const updated = (await domain.runPromise(surfaces.get("metrics-panel")));
      expect(updated?.data).toEqual({ users: 42 });
      expect(updated?.version).toBe(2);
      const lastRun = routines.listRuns(routineId)[0];
      expect(lastRun?.status).toBe("done");
      expect(lastRun?.wokeModel).toBe(false);
      expect(lastRun?.summary).toContain("surface_patched:metrics-panel");

      const v = domain.runSync(visuals.upsert({
        id: "q4-chart",
        title: "Q4 Chart",
        html: "<div><h1>Q4 Revenue</h1></div>",
      }));
      expect(v.ok).toBe(true);
    });

    const secret = "test-share-secret-123456";
    const expired = await signShareToken(
      { owner: "w5-surfaces-pages@test", visualId: "q4-chart", nonce: "n1", exp: Date.now() - 1000 },
      secret,
    );
    expect(await verifyShareToken(expired, secret, Date.now())).toBeNull();

    const ownerStub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(DEFAULT_OWNER));
    await runInDurableObject(ownerStub, async (instance) => {
      const { visuals } = instance as unknown as { visuals: Visuals["Service"] };
      const domain = domainOf(instance);
      domain.runSync(visuals.upsert({
        id: "public-report",
        title: "Public Report",
        html: "<div><h2>Public Snapshot</h2></div>",
      }));
    });
    const kiko = await connect(DEFAULT_OWNER);
    const shared = (await kiko.call("visual.share", { visualId: "public-report", ttlSeconds: 3600 })) as { urlPath: string };
    expect(shared.urlPath).toMatch(/^\/p\//);
    const okPage = await SELF.fetch(`https://kiko.local${shared.urlPath}`);
    expect(okPage.status).toBe(200);
    expect(await okPage.text()).toContain("Public Snapshot");

    const tampered = await SELF.fetch(`https://kiko.local${shared.urlPath}x`);
    expect(tampered.status).toBe(404);

    expect(await kiko.call("visual.unshare", { visualId: "public-report" })).toEqual({ revoked: true });
    const revokedPage = await SELF.fetch(`https://kiko.local${shared.urlPath}`);
    expect(revokedPage.status).toBe(404);
    kiko.close();
  });

  it("resumes paused pipelines past waiting_approval, enforces channel config & TurnBudget, and scopes background prompts", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w5-pipelines-config@test"));
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as Pick<TockDO, "request" | "resumePipeline" | "domain"> & {
        pipelines: Pipelines["Service"];
        threads: Threads["Service"];
        skills: Skills["Service"];
        guards: Guards["Service"];
        subagents: Subagents["Service"];
        models: MutableModels;
      };

      const ch1Res = (await doInst.request("session.create", {})) as { id: string };
      const ch2Res = (await doInst.request("session.create", {})) as { id: string };
      const ch1 = ch1Res.id;
      const ch2 = ch2Res.id;
      const ch1Session = doInst.domain.runSync(doInst.threads.session(ch1))!;

      const pipeFaux = fauxProvider();
      doInst.models.setProvider(pipeFaux.provider);
      pipeFaux.setResponses([fauxAssistantMessage("Published final summary.")]);
      const pipeModel = pipeFaux.getModel();
      doInst.domain.runSync(doInst.threads.configureChannel(ch2, { model: `${pipeModel.provider}/${pipeModel.id}` }));

      const pipe = await doInst.domain.runPromise(
        doInst.pipelines.upsert({
          name: "Review & Publish",
          steps: [
            { kind: "channel", channelId: ch1, instructions: "Draft summary" },
            { kind: "approval", note: "Approve before publishing" },
            { kind: "channel", channelId: ch2, instructions: "Publish final" },
          ],
        }),
      );

      const pausedRun = doInst.domain.runSync(doInst.pipelines.createRun(pipe, "raw notes"));
      doInst.domain.runSync(doInst.pipelines.saveRun({
        ...pausedRun,
        status: "waiting_approval",
        currentStep: 1,
        steps: [
          { index: 0, kind: "channel", channelId: ch1, instructions: "Draft summary", status: "done", output: "Drafted summary text" },
          { index: 1, kind: "approval", note: "Approve before publishing", status: "waiting_approval", startedAt: Date.now() },
          { index: 2, kind: "channel", channelId: ch2, instructions: "Publish final", status: "pending" },
        ],
      }));

      const denied = await doInst.resumePipeline(pausedRun.id, false, "Hold off");
      expect(denied.status).toBe("cancelled");
      expect(denied.error).toBe("Hold off");
      expect(denied.steps[1]?.status).toBe("skipped");

      const pausedRun2 = doInst.domain.runSync(doInst.pipelines.createRun(pipe, "raw notes"));
      doInst.domain.runSync(doInst.pipelines.saveRun({
        ...pausedRun2,
        status: "waiting_approval",
        currentStep: 1,
        steps: [
          { index: 0, kind: "channel", channelId: ch1, instructions: "Draft summary", status: "done", output: "Drafted summary text" },
          { index: 1, kind: "approval", note: "Approve before publishing", status: "waiting_approval", startedAt: Date.now() },
          { index: 2, kind: "channel", channelId: ch2, instructions: "Publish final", status: "pending" },
        ],
      }));
      const resumed = await doInst.request("pipeline.resume", {
        runId: pausedRun2.id,
        approved: true,
        note: "Looks good",
      }) as { status: string; steps: Array<{ status: string; output?: string }> };
      expect(resumed.steps[1]?.status).toBe("done");
      expect(resumed.steps[1]?.output).toBe("Looks good");
      expect(resumed.status).toBe("done");
      expect(resumed.steps[2]?.status).toBe("done");

      doInst.domain.runSync(doInst.threads.configureChannel(ch1, {
        allowedMcp: ["github"],
        allowedSkills: ["deploy"],
        thinkingLevel: "high",
      }));
      doInst.domain.runSync(doInst.skills.upsert({ name: "deploy", description: "Deploy app", bodyMd: "# Deploy" }));
      doInst.domain.runSync(doInst.skills.upsert({ name: "billing", description: "Billing ops", bodyMd: "# Billing" }));

      const isBg = new Set<string>(["bg-session"]);

      const ext = createKikoExtension({
        ...kikoToolsDeps((instance as unknown as { kikoCtx: KikoContext }).kikoCtx),
        memory: (instance as unknown as { memory: Memory["Service"] }).memory,
        vault: (instance as unknown as { vault: never }).vault,
        guards: doInst.guards,
        mcp: (instance as unknown as { mcp: never }).mcp,
        plugins: (instance as unknown as { plugins: never }).plugins,
        subagents: doInst.subagents,
        domain: domainOf(instance),
        settings: (instance as unknown as { settingsStore: Settings["Service"] }).settingsStore,
        routines: (instance as unknown as { routines: Routines["Service"] }).routines,
        files: (instance as unknown as { files: Files["Service"] }).files,
        skills: doInst.skills,
        workspace: (instance as unknown as { workspace: never }).workspace,
        surfaces: (instance as unknown as { surfaces: Surfaces["Service"] }).surfaces,
        visuals: (instance as unknown as { visuals: Visuals["Service"] }).visuals,
        tasks: (instance as unknown as { tasks: never }).tasks,
        djs: (instance as unknown as { djs: never }).djs,
        getLastUserQuery: () => Effect.succeed(""),
        isBackgroundSession: (cid) => isBg.has(cid),
        getChannelForSession: (cid) => Effect.sync(() => cid === ch1Session ? { threadId: ch1, config: doInst.domain.runSync(doInst.threads.channelConfig(ch1))! } : undefined),
        listChannels: () => Effect.sync(() => doInst.domain.runSync(doInst.threads.list())),
        createChannel: () => Effect.sync(() => ({ channelId: ch1, title: "t" })),
        postToChannel: () =>
          Effect.sync(() => ({
            ok: true,
            channelId: ch1,
            handoffId: "handoff_stub",
            fromThreadId: "main",
            depth: 1,
            expectReply: false,
          })),
        readChannelHistory: () => Effect.succeed([]),
        searchHistory: () => Effect.succeed([]),
        sendEmail: () => Effect.sync(() => ({ ok: true })),
        replyEmail: () => Effect.sync(() => ({ ok: true })),
        listPipelines: () => Effect.sync(() => doInst.domain.runSync(doInst.pipelines.list())),
        runPipeline: () => Effect.succeed(pausedRun),
        resumePipeline: (id, approved, note) => Effect.promise(() => doInst.resumePipeline(id, approved, note)),
        onSurfaceUpdated: () => Effect.void,
        onTaskUpdated: () => Effect.void,
        notifyOwner: () => Effect.sync(() => ({ delivered: true, queued: false, urgency: "normal" })),
        scheduleFollowup: () => Effect.succeed("sched-1"),
        listFollowups: () => Effect.succeed([]),
        cancelFollowup: () => Effect.succeed(false),
        listWebhooks: () => Effect.succeed([]),
        upsertWebhook: (input) => Effect.map(Clock.currentTimeMillis, (now) => ({
          id: input.id,
          name: input.name ?? input.id,
          secretName: input.secretName ?? `webhook_${input.id}`,
          filterScript: input.filterScript ?? null,
          channelId: input.channelId ?? null,
          enabled: input.enabled ?? true,
          createdAt: now,
          updatedAt: now,
        })),
        deleteWebhook: () => Effect.succeed(false),
        listWebhookErrors: () => Effect.succeed([]),
        onAsk: () => Effect.void,
        describeMention: () => Effect.succeed(null),
      });

      const contextSection = ext.sections?.[0];
      expect(contextSection).toBeDefined();
      const interactivePrompt = String(
        await contextSection!.render({ conversationId: ch1Session } as never, BACKGROUND_CONTEXT),
      );
      expect(interactivePrompt).toContain("show_visual");
      expect(interactivePrompt).toContain("update_visual");
      expect(interactivePrompt).toContain("html_render");

      const bgPrompt = String(
        await contextSection!.render({ conversationId: "bg-session" } as never, BACKGROUND_CONTEXT),
      );
      expect(bgPrompt).not.toContain("show_visual");
      expect(bgPrompt).not.toContain("html_render");

      await doInst.domain.runPromise(doInst.subagents.acquire({ taskId: "sub-task-1", conversationId: "sub-conv-1" }));
      const subagentPrompt = String(
        await contextSection!.render({ conversationId: "sub-conv-1" } as never, BACKGROUND_CONTEXT),
      );
      expect(subagentPrompt).not.toContain("show_visual");
      expect(subagentPrompt).not.toContain("html_render");
      doInst.domain.runSync(doInst.subagents.release("sub-task-1"));

      const toolHook = ext.hooks?.[0] as unknown as {
        handlers: {
          beforeTool: (call: { name: string; arguments: unknown }, api: { conversationId: string }) => Promise<{ block?: string } | undefined>;
          afterTool: (call: { name: string; arguments: unknown }, result: { output: Array<{ type: string; text: string }> }, api: { conversationId: string }) => Promise<{ output: Array<{ type: string; text: string }> } | undefined>;
        };
      };
      const blockedMcp = await toolHook.handlers.beforeTool(
        { name: "mcp_call", arguments: { server: "stripe", tool: "list_charges" } },
        { conversationId: ch1Session },
      );
      expect(blockedMcp?.block).toBe("channel_mcp_not_allowed:stripe");

      const allowedMcp = await toolHook.handlers.beforeTool(
        { name: "mcp_call", arguments: { server: "github", tool: "list_prs" } },
        { conversationId: ch1Session },
      );
      expect(allowedMcp).toBeUndefined();

      const blockedSkill = await toolHook.handlers.beforeTool(
        { name: "skill_read", arguments: { name: "billing" } },
        { conversationId: ch1Session },
      );
      expect(blockedSkill?.block).toBe("channel_skill_not_allowed:billing");

      const allowedSkill = await toolHook.handlers.beforeTool(
        { name: "skill_read", arguments: { name: "deploy" } },
        { conversationId: ch1Session },
      );
      expect(allowedSkill).toBeUndefined();

      const nowMs = Date.now();
      doInst.domain.runSync(doInst.guards.startTurn("budget-sess", nowMs - 65_000));
      const after1m = await toolHook.handlers.afterTool(
        { name: "file_read", arguments: {} },
        { output: [{ type: "text", text: "[]" }] },
        { conversationId: "budget-sess" },
      );
      expect(after1m?.output.map((p) => p.text).join("")).toContain("turn_budget_update");

      doInst.domain.runSync(doInst.guards.startTurn("budget-sess", nowMs - 310_000));
      const allowed5m = await toolHook.handlers.beforeTool(
        { name: "file_read", arguments: {} },
        { conversationId: "budget-sess" },
      );
      expect(allowed5m).toBeUndefined();

      const reg = createRegistry();
      reg.install(ext);
      expect(reg).toBeDefined();
    });
  });
});
