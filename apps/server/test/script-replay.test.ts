import { env, runInDurableObject } from "cloudflare:test";
import type { MCPClientManager } from "agents/mcp/client";
import { afterEach, describe, expect, it } from "vitest";
import * as Mcp from "../src/mcp/Mcp.js";
import type { McpClientCapability } from "../src/platform/DoMcpClient.js";
import * as Guards from "../src/runtime/Guards.js";
import { ScriptJournal } from "../src/runtime/script-journal.js";
import * as Scripts from "../src/runtime/Scripts.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { makeDomainRuntime, memoryScheduler, promised, testSeed } from "./support/domain.js";
import { connect } from "./support/rpc.js";

const testEnv = env as unknown as Env;
const originalFetch = globalThis.fetch;

const inDO = (name: string, run: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)), (_instance, state) =>
    run(state),
  );

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as typeof globalThis.fetch;
}

interface FakeMcpToolDef {
  readonly name: string;
  readonly readOnly: boolean;
}

/**
 * Local MCP manager fake with explicit readOnlyHint annotations so replay & approval
 * policies can be tested end-to-end against real SQLite + Djs.
 */
function makeFakeMcpServer(
  state: DurableObjectState,
  tools: readonly FakeMcpToolDef[],
  handler: (name: string, args: Record<string, unknown>) => Promise<unknown>,
) {
  state.storage.sql.exec(`CREATE TABLE IF NOT EXISTS cf_agents_mcp_servers (
    id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, server_url TEXT NOT NULL, callback_url TEXT NOT NULL,
    client_id TEXT, auth_url TEXT, server_options TEXT)`);
  const connections: Record<string, { connectionState: string }> = {};
  const calls: Array<{ readonly name: string; readonly args: Record<string, unknown> }> = [];
  const manager = {
    mcpConnections: connections,
    waitForConnections: async () => {},
    registerServer: async (id: string, options: { url: string; transport: unknown }) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO cf_agents_mcp_servers (id, name, server_url, callback_url, server_options) VALUES (?, ?, ?, '', ?)",
        id,
        id,
        options.url,
        JSON.stringify(options.transport),
      );
    },
    connectToServer: async (id: string) => {
      connections[id] = { connectionState: "ready" };
      return { state: "connected" };
    },
    discoverIfConnected: async () => ({ success: true }),
    listTools: () =>
      Object.keys(connections).flatMap((serverId) =>
        tools.map((t) => ({
          serverId,
          name: t.name,
          description: "",
          annotations: { readOnlyHint: t.readOnly },
        })),
      ),
    callTool: async ({
      name,
      arguments: args,
    }: {
      name: string;
      arguments?: Record<string, unknown>;
    }) => {
      const normalizedArgs = args ?? {};
      calls.push({ name, args: normalizedArgs });
      return handler(name, normalizedArgs);
    },
    removeServer: async (id: string) => void delete connections[id],
    closeConnection: async (id: string) => void delete connections[id],
    listServers: () => [],
  } as unknown as MCPClientManager;

  const mcpClient = {
    load: async () => manager,
    loaded: () => manager,
  } as unknown as McpClientCapability;

  return { manager, mcpClient, calls };
}

function makeScriptHarness(
  state: DurableObjectState,
  opts?: { readonly mcpClient?: McpClientCapability },
) {
  const scheduler = memoryScheduler();
  const events: Array<[string, unknown]> = [];
  const wakes: Array<{
    readonly sessionId: string;
    readonly threadId?: string | null;
    readonly text: string;
  }> = [];

  const domain = makeDomainRuntime(
    testSeed({
      ctx: state,
      env: testEnv,
      scheduler,
      events,
      ...(opts?.mcpClient ? { mcpClient: opts.mcpClient } : {}),
      sessions: {
        wake: async (wakeOpts) => {
          wakes.push({
            sessionId: wakeOpts.sessionId,
            threadId: wakeOpts.threadId,
            text: wakeOpts.text,
          });
          return {
            session: wakeOpts.sessionId,
            accepted: true,
            operationId: `op-${wakes.length}`,
          };
        },
      },
    }),
  );

  const scripts = promised(domain, domain.runSync(Scripts.Scripts));
  const journal = promised(domain, domain.runSync(ScriptJournal));
  const mcp = promised(domain, domain.runSync(Mcp.Mcp));
  const resetSlice = () => domain.runSync(Guards.Guards.use((g) => g.resetSlice()));

  return { domain, scripts, journal, mcp, scheduler, events, wakes, resetSlice };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("durable replayable djs script engine", () => {
  it("1. deterministic replay skips already-completed external calls (call counts = 1)", () =>
    inDO("script-replay-deterministic@test", async (state) => {
      let fetchCount = 0;
      stubFetch((url) => {
        if (url === "https://api.example.test/items") {
          fetchCount += 1;
          return new Response(JSON.stringify({ items: ["alpha", "beta"], call: fetchCount }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      });

      const fakeMcp = makeFakeMcpServer(
        state,
        [{ name: "lookup_user", readOnly: true }],
        async (_name, args) => ({
          content: [{ type: "text", text: JSON.stringify({ user: args.id, ok: true }) }],
        }),
      );

      const h = makeScriptHarness(state, { mcpClient: fakeMcp.mcpClient });
      await h.mcp.upsertServer("crm", "https://crm.example/mcp", {}, "headers");

      const code = `
        const fetched = await kiko.fetch("https://api.example.test/items");
        const user = await kiko.callMcp("crm", "lookup_user", { id: "u-42" });
        const approved = await kiko.askApproval("Proceed with report?", { count: 2 });
        return {
          status: fetched.status,
          body: JSON.parse(fetched.body),
          user,
          approved,
        };
      `;

      // Slice 1: executes fetch (seq 0) + callMcp (seq 1), then pauses at askApproval (seq 2).
      const slice1 = await h.scripts.startRun({
        channelId: "main",
        purpose: "Deterministic replay verification",
        code,
      });

      expect(slice1.run.status).toBe("waiting_approval");
      expect(slice1.run.pendingInterrupt).toMatchObject({
        kind: "approval",
        seq: 2,
        title: "Proceed with report?",
      });
      expect(fetchCount).toBe(1);
      expect(fakeMcp.calls).toHaveLength(1);

      // Owner approves -> resolves interrupt & schedules immediate DO resume alarm.
      const resolved = await h.scripts.resolveInterrupt({
        runId: slice1.run.id,
        decision: "approve",
      });
      expect(resolved.status).toBe("running");
      expect([...h.scheduler.jobs.values()].some((j) => j.callback === "resumeScript")).toBe(true);

      // Slice 2 (fresh slice): replays seq 0, seq 1, and seq 2 from SQLite without re-calling external APIs.
      h.resetSlice();
      const slice2 = await h.scripts.resumeRun(slice1.run.id);
      expect(slice2).not.toBeNull();
      expect(slice2!.run.status).toBe("completed");

      const result = JSON.parse(slice2!.run.resultJson!);
      expect(result).toMatchObject({
        status: 200,
        body: { items: ["alpha", "beta"], call: 1 },
        approved: true,
      });

      // Crucial invariant: neither external fetch nor MCP call was repeated on replay!
      expect(fetchCount).toBe(1);
      expect(fakeMcp.calls).toHaveLength(1);

      const entries = await h.journal.listEntries(slice1.run.id);
      expect(entries.map((e) => [e.seq, e.opKind, e.status])).toEqual([
        [0, "fetch", "ok"],
        [1, "callMcp", "ok"],
        [2, "askApproval", "ok"],
      ]);

      // Asynchronous completion wakes Yuki on the originating channel.
      expect(h.wakes).toHaveLength(1);
      expect(h.wakes[0]!.text).toContain("Deterministic replay verification");
      expect(h.wakes[0]!.text).toContain("completed");
    }));

  it("2. unsafeToRepeat fails safely (interrupted_in_flight) if a mutation was in_flight during a crash", () =>
    inDO("script-replay-inflight-crash@test", async (state) => {
      let postCalls = 0;
      stubFetch((url) => {
        if (url === "https://payments.example.test/charge") {
          postCalls += 1;
          return new Response(JSON.stringify({ charged: true, attempt: postCalls }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      });

      const h = makeScriptHarness(state);

      // Simulate a DO crash that happened right after the journal persisted status = 'in_flight'
      // for a non-idempotent POST before the response came back.
      const run = await h.journal.createRun({
        id: "run-crash-post",
        channelId: "main",
        purpose: "Charge customer invoice",
        code: `
          const res = await kiko.fetch("https://payments.example.test/charge", {
            method: "POST",
            body: JSON.stringify({ amount: 4200 }),
          });
          return res.status;
        `,
      });
      await h.journal.recordEntry({
        runId: run.id,
        seq: 0,
        opKind: "fetch",
        opKey: "POST https://payments.example.test/charge",
        safeToRepeat: false,
        status: "in_flight",
      });

      // Resuming after the crash MUST fail safely instead of sending a duplicate POST!
      const outcome = await h.scripts.resumeRun(run.id);
      expect(outcome).not.toBeNull();
      expect(outcome!.run.status).toBe("failed");
      expect(outcome!.run.error).toContain("interrupted_in_flight");
      expect(postCalls).toBe(0);

      // Also verify the same double-send protection for a mutating MCP tool that was in_flight.
      const fakeMcp = makeFakeMcpServer(
        state,
        [{ name: "send_email", readOnly: false }],
        async () => ({ content: [{ type: "text", text: "sent" }] }),
      );
      const h2 = makeScriptHarness(state, { mcpClient: fakeMcp.mcpClient });
      await h2.mcp.upsertServer("mail", "https://mail.example/mcp", {}, "headers");

      const mcpRun = await h2.journal.createRun({
        id: "run-crash-mcp",
        channelId: "main",
        purpose: "Send announcement email",
        code: `
          return await kiko.callMcp("mail", "send_email", { to: "alice@example.com" });
        `,
      });
      await h2.journal.recordEntry({
        runId: mcpRun.id,
        seq: 0,
        opKind: "callMcp",
        opKey: "mail.send_email",
        safeToRepeat: false,
        status: "in_flight",
      });

      const mcpOutcome = await h2.scripts.resumeRun(mcpRun.id);
      expect(mcpOutcome!.run.status).toBe("failed");
      expect(mcpOutcome!.run.error).toContain("interrupted_in_flight");
      expect(fakeMcp.calls).toHaveLength(0);
    }));

  it("3. mid-script approval pause: Approve once vs Approve all vs Deny + structured elicitation", () =>
    inDO("script-replay-approvals@test", async (state) => {
      const fakeMcp = makeFakeMcpServer(
        state,
        [{ name: "send_message", readOnly: false }],
        async (_name, args) => ({
          content: [{ type: "text", text: `sent:${String(args.to)}` }],
        }),
      );

      const h = makeScriptHarness(state, { mcpClient: fakeMcp.mcpClient });
      await h.mcp.upsertServer("slack", "https://slack.example/mcp", {}, "headers");

      const loopCode = `
        const results = [];
        for (const recipient of recipients) {
          const r = await kiko.callMcp("slack", "send_message", { to: recipient });
          results.push(r.content[0].text);
        }
        return results;
      `;

      // --- Part A: "Approve once" only authorizes the single paused call, NOT subsequent calls ---
      const onceStart = await h.scripts.startRun({
        channelId: "main",
        purpose: "Send 2 Slack updates (approve once)",
        code: loopCode,
        input: { recipients: ["alice", "bob"] },
      });
      expect(onceStart.run.status).toBe("waiting_approval");
      expect(onceStart.run.pendingInterrupt).toMatchObject({
        kind: "approval",
        seq: 0,
        toolKey: "mcp:slack/send_message",
      });
      expect(fakeMcp.calls).toHaveLength(0);

      // Broadcasts domain.changed ("scripts") and script.updated for live UI updates.
      expect(
        h.events.some(
          ([ev, payload]) =>
            ev === "domain.changed" &&
            (payload as { domain?: string }).domain === "scripts",
        ),
      ).toBe(true);

      await h.scripts.resolveInterrupt({ runId: onceStart.run.id, decision: "approve" });
      h.resetSlice();
      const onceMid = await h.scripts.resumeRun(onceStart.run.id);

      // Call #0 ran once ("alice"), and call #1 ("bob") paused AGAIN for approval!
      expect(onceMid!.run.status).toBe("waiting_approval");
      expect(onceMid!.run.pendingInterrupt).toMatchObject({
        kind: "approval",
        seq: 1,
        toolKey: "mcp:slack/send_message",
      });
      expect(fakeMcp.calls).toEqual([{ name: "send_message", args: { to: "alice" } }]);

      await h.scripts.resolveInterrupt({ runId: onceStart.run.id, decision: "approve" });
      h.resetSlice();
      const onceDone = await h.scripts.resumeRun(onceStart.run.id);
      expect(onceDone!.run.status).toBe("completed");
      expect(JSON.parse(onceDone!.run.resultJson!)).toEqual(["sent:alice", "sent:bob"]);
      expect(fakeMcp.calls).toHaveLength(2);

      // --- Part B: "Approve all" trusts that tool for the rest of THIS run, without leaking ---
      fakeMcp.calls.length = 0;
      const allStart = await h.scripts.startRun({
        channelId: "main",
        purpose: "Send 3 Slack updates (approve all)",
        code: loopCode,
        input: { recipients: ["c1", "c2", "c3"] },
      });
      expect(allStart.run.status).toBe("waiting_approval");
      expect(allStart.run.pendingInterrupt).toMatchObject({
        kind: "approval",
        seq: 0,
        toolKey: "mcp:slack/send_message",
      });

      const resolvedAll = await h.scripts.resolveInterrupt({
        runId: allStart.run.id,
        decision: "approve_all",
      });
      expect(resolvedAll.trustedTools).toContain("mcp:slack/send_message");

      h.resetSlice();
      const allDone = await h.scripts.resumeRun(allStart.run.id);
      expect(allDone!.run.status).toBe("completed");
      expect(JSON.parse(allDone!.run.resultJson!)).toEqual(["sent:c1", "sent:c2", "sent:c3"]);
      expect(fakeMcp.calls).toHaveLength(3);

      // Verify "Approve all" does NOT leak to a brand-new script run!
      const freshRun = await h.scripts.startRun({
        channelId: "main",
        purpose: "Fresh run must ask again",
        code: loopCode,
        input: { recipients: ["d1"] },
      });
      expect(freshRun.run.status).toBe("waiting_approval");

      // --- Part C: Deny cleanly surfaces owner_denied to the script ---
      await h.scripts.resolveInterrupt({ runId: freshRun.run.id, decision: "deny" });
      h.resetSlice();
      const deniedOutcome = await h.scripts.resumeRun(freshRun.run.id);
      expect(deniedOutcome!.run.status).toBe("failed");
      expect(deniedOutcome!.run.error).toContain("owner_denied");

      // --- Part D: Structured elicitation via kiko.askInput ---
      const inputStart = await h.scripts.startRun({
        channelId: "main",
        purpose: "Deploy configuration prompt",
        code: `
          const cfg = await kiko.askInput("Choose deploy target", {
            type: "object",
            required: ["env"],
            properties: {
              env: { type: "string", enum: ["staging", "prod"] },
              retries: { type: "integer" },
            },
          });
          return { target: cfg.env, retries: cfg.retries };
        `,
      });
      expect(inputStart.run.status).toBe("waiting_input");
      expect(inputStart.run.pendingInterrupt).toMatchObject({
        kind: "input",
        seq: 0,
        prompt: "Choose deploy target",
      });

      await h.scripts.resolveInterrupt({
        runId: inputStart.run.id,
        decision: "submit",
        values: { env: "staging", retries: 3 },
      });
      h.resetSlice();
      const inputDone = await h.scripts.resumeRun(inputStart.run.id);
      expect(inputDone!.run.status).toBe("completed");
      expect(JSON.parse(inputDone!.run.resultJson!)).toEqual({ target: "staging", retries: 3 });
    }));

  it("4. auto-yield chunking resumes across DO slices and completes a multi-slice loop without duplicate calls", () =>
    inDO("script-replay-auto-yield@test", async (state) => {
      const fetchCounts = new Map<number, number>();
      stubFetch((url) => {
        const match = /https:\/\/batch\.example\.test\/item\/(\d+)$/.exec(url);
        if (match) {
          const id = Number(match[1]);
          fetchCounts.set(id, (fetchCounts.get(id) ?? 0) + 1);
          return new Response(JSON.stringify({ id, value: id * 10 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      });

      const h = makeScriptHarness(state);

      // 10 items with yieldSubrequestThreshold = 3 => requires 4 slices (3 + 3 + 3 + 1).
      const loopCode = `
        const total = count;
        const out = [];
        for (let i = 0; i < total; i++) {
          const res = await kiko.fetch("https://batch.example.test/item/" + i);
          out.push(JSON.parse(res.body).value);
        }
        return { count: out.length, sum: out.reduce((a, b) => a + b, 0), values: out };
      `;

      const sliceOpts = { yieldSubrequestThreshold: 3 };
      let current = await h.scripts.startRun({
        channelId: "main",
        purpose: "Multi-slice batch fetch",
        code: loopCode,
        input: { count: 10 },
        opts: sliceOpts,
      });

      expect(current.run.status).toBe("yielded");
      let slices = 1;

      while (current.run.status === "yielded") {
        // Verify an immediate resumeScript alarm was scheduled for this run.
        const scheduled = [...h.scheduler.jobs.values()].filter(
          (job) =>
            job.callback === "resumeScript" &&
            (job.payload as { runId?: string })?.runId === current.run.id,
        );
        expect(scheduled.length).toBeGreaterThanOrEqual(1);
        h.scheduler.jobs.clear();

        // Simulate a fresh Durable Object alarm slice: reset per-slice subrequest guard.
        h.resetSlice();
        const next = await h.scripts.resumeRun(current.run.id, sliceOpts);
        expect(next).not.toBeNull();
        current = next!;
        slices += 1;
        if (slices > 10) throw new Error("too many slices");
      }

      expect(current.run.status).toBe("completed");
      expect(slices).toBe(4);
      expect(JSON.parse(current.run.resultJson!)).toEqual({
        count: 10,
        sum: 450,
        values: [0, 10, 20, 30, 40, 50, 60, 70, 80, 90],
      });

      // Every single item was fetched EXACTLY ONCE across all 4 slices!
      expect(fetchCounts.size).toBe(10);
      for (let i = 0; i < 10; i++) {
        expect(fetchCounts.get(i)).toBe(1);
      }

      // Async completion wakes Yuki once after the final slice finishes.
      expect(h.wakes).toHaveLength(1);
      expect(h.wakes[0]!.text).toContain("Multi-slice batch fetch");
    }));

  it("5. RPC handlers (script.list, script.get, script.resolve, script.cancel) and cancellation prevent further replay", async () => {
    const kiko = await connect("script-rpc-e2e@test");
    const runId = await runInDurableObject(kiko.stub, async (instance) => {
      await instance.lifecycle.start();
      const outcome = await instance.domain.runPromise(
        Scripts.Scripts.use((scripts) =>
          scripts.startRun({
            channelId: "main",
            purpose: "Cancellable workflow",
            code: `
              const ok = await kiko.askApproval("Approve step?", { step: 1 });
              return { ok };
            `,
          }),
        ),
      );
      return outcome.run.id;
    });

    const list = await kiko.call("script.list", { channelId: "main" });
    expect(list.some((r) => r.id === runId && r.status === "waiting_approval")).toBe(true);

    const fetched = await kiko.call("script.get", { runId });
    expect(fetched?.id).toBe(runId);
    expect(fetched?.pendingInterrupt).toMatchObject({ kind: "approval", title: "Approve step?" });

    const cancelled = await kiko.call("script.cancel", {
      runId,
      reason: "no longer needed",
    });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.pendingInterrupt).toBeNull();
    expect(cancelled.error).toBe("no longer needed");

    // Subsequent resumeRun on a cancelled run must be a no-op.
    const resumed = await runInDurableObject(kiko.stub, (instance) =>
      instance.domain.runPromise(Scripts.Scripts.use((scripts) => scripts.resumeRun(runId))),
    );
    expect(resumed?.run.status).toBe("cancelled");

    kiko.close();
  });
});
