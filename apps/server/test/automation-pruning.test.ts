import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Followups } from "../src/automation/Followups.js";
import { Pipelines, type PipelineDraft, type PipelineRunRecord } from "../src/automation/Pipelines.js";
import { Webhooks } from "../src/automation/Webhooks.js";
import { Threads } from "../src/channels/Threads.js";
import type { PromptResult } from "../src/platform/DoSessions.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { makeDomainRuntime, memoryScheduler, promised, testSeed } from "./support/domain.js";

const testEnv = env as unknown as Env;
const inDO = (name: string, run: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)), (_instance, state) => run(state));

const webhooksIn = (state: DurableObjectState, scheduler = memoryScheduler()) => {
  const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv, scheduler }));
  return promised(domain, domain.runSync(Webhooks));
};

const pipelinesIn = async (
  state: DurableObjectState,
  scheduler = memoryScheduler(),
  reply: (prompt: string, session: string) => PromptResult = () => ({ status: "done", text: "ok" }),
) => {
  const domain = makeDomainRuntime(
    testSeed({
      ctx: state,
      env: testEnv,
      scheduler,
      sessions: { prompt: async (text, session) => reply(text, session) },
    }),
  );
  const threads = promised(domain, domain.runSync(Threads));
  await threads.bind("ch-research", "s-research");
  const pipelines = promised(domain, domain.runSync(Pipelines));
  return { pipelines, domain };
};

const followupsIn = (state: DurableObjectState, scheduler: ReturnType<typeof memoryScheduler>) => {
  const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv, scheduler }));
  return promised(domain, domain.runSync(Followups));
};

const research = { kind: "channel", channelId: "ch-research", instructions: "Find three sources" } as const;
const brief: PipelineDraft = { name: "Brief", steps: [research] };

const countOf = (sql: SqlStorage, table: string): number =>
  Number(sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n);

describe("automation ledger pruning", () => {
  it("caps webhook errors and delivery dedupe rows on every insert across fresh instances", () =>
    inDO("automation-pruning-webhooks@test", async (state) => {
      const scheduler = memoryScheduler();
      for (let instance = 0; instance < 4; instance++) {
        const webhooks = webhooksIn(state, scheduler);
        for (let i = 0; i < 75; i++) {
          const index = instance * 75 + i;
          const hookId = `hook-${index % 5}`;
          expect(
            await webhooks.recordDelivery(hookId, `delivery-${index}`, 1_000 + index, 60_000),
          ).toBe(true);
          await webhooks.recordError({
            hookId,
            deliveryId: `d-${index}`,
            error: `failure-${index}`,
            now: 1_000 + index,
          });
        }
      }

      const sql = state.storage.sql;
      const errors = sql
        .exec<{ delivery_id: string }>(
          `SELECT delivery_id FROM tock_webhook_errors ORDER BY created_at DESC, rowid DESC`,
        )
        .toArray();
      expect(errors).toHaveLength(200);
      expect(errors[0]?.delivery_id).toBe("d-299");
      expect(errors[199]?.delivery_id).toBe("d-100");

      const deliveries = sql
        .exec<{ delivery_id: string }>(
          `SELECT delivery_id FROM tock_webhook_deliveries ORDER BY received_at DESC, hook_id DESC, delivery_id DESC`,
        )
        .toArray();
      expect(deliveries).toHaveLength(200);
      expect(deliveries[0]?.delivery_id).toBe("delivery-299");
      expect(deliveries[199]?.delivery_id).toBe("delivery-100");

      const fresh = webhooksIn(state, scheduler);
      expect(await fresh.recordDelivery("hook-4", "delivery-299", 1_300, 60_000)).toBe(false);
      await fresh.recordError({
        hookId: "hook-fresh",
        deliveryId: "fresh-error",
        error: "fresh",
        now: 5_000,
      });
      expect(await fresh.recordDelivery("hook-fresh", "fresh-delivery", 5_000, 60_000)).toBe(true);
      expect(countOf(sql, "tock_webhook_errors")).toBe(200);
      expect(countOf(sql, "tock_webhook_deliveries")).toBe(200);
      expect(
        sql
          .exec<{ delivery_id: string }>(
            `SELECT delivery_id FROM tock_webhook_errors ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .one().delivery_id,
      ).toBe("fresh-error");
    }));

  it("caps pipeline runs to the newest 100 per pipeline across fresh instances", () =>
    inDO("automation-pruning-pipelines-per@test", async (state) => {
      const scheduler = memoryScheduler();
      const first = await pipelinesIn(state, scheduler);
      const pipeline = await first.pipelines.upsert(brief);
      for (let instance = 0; instance < 4; instance++) {
        const { pipelines } = await pipelinesIn(state, scheduler);
        for (let i = 0; i < 35; i++) {
          await pipelines.createRun(pipeline, `input-${instance * 35 + i}`);
        }
      }

      const sql = state.storage.sql;
      expect(
        Number(
          sql
            .exec<{ n: number }>(
              `SELECT COUNT(*) AS n FROM tock_pipeline_runs WHERE pipeline_id = ?`,
              pipeline.id,
            )
            .one().n,
        ),
      ).toBe(100);
      expect(countOf(sql, "tock_pipeline_runs")).toBe(100);
      const newest = sql
        .exec<{ input_text: string }>(
          `SELECT input_text FROM tock_pipeline_runs WHERE pipeline_id = ?
           ORDER BY started_at DESC, rowid DESC LIMIT 1`,
          pipeline.id,
        )
        .one();
      expect(newest.input_text).toBe("input-139");
      const oldest = sql
        .exec<{ input_text: string }>(
          `SELECT input_text FROM tock_pipeline_runs WHERE pipeline_id = ?
           ORDER BY started_at ASC, rowid ASC LIMIT 1`,
          pipeline.id,
        )
        .one();
      expect(oldest.input_text).toBe("input-40");
    }));

  it("caps pipeline runs to 300 total across fresh instances and bounds listRuns", () =>
    inDO("automation-pruning-pipelines-total@test", async (state) => {
      const scheduler = memoryScheduler();
      const first = await pipelinesIn(state, scheduler);
      const drafts: PipelineDraft[] = [0, 1, 2, 3].map((i) => ({ ...brief, name: `Pipeline ${i}` }));
      const defined = [];
      for (const draft of drafts) defined.push(await first.pipelines.upsert(draft));

      for (let instance = 0; instance < 2; instance++) {
        const { pipelines } = await pipelinesIn(state, scheduler);
        for (const pipeline of defined) {
          for (let i = 0; i < 40; i++) {
            await pipelines.createRun(pipeline, `p${pipeline.id}-i${instance * 40 + i}`);
          }
        }
      }

      const sql = state.storage.sql;
      expect(countOf(sql, "tock_pipeline_runs")).toBe(300);
      for (const pipeline of defined) {
        const count = Number(
          sql
            .exec<{ n: number }>(
              `SELECT COUNT(*) AS n FROM tock_pipeline_runs WHERE pipeline_id = ?`,
              pipeline.id,
            )
            .one().n,
        );
        expect(count).toBeLessThanOrEqual(100);
      }
      const fresh = await pipelinesIn(state, scheduler);
      expect(await fresh.pipelines.listRuns(undefined, 10_000)).toHaveLength(300);
      expect((await fresh.pipelines.listRuns(defined[0]!.id, 10_000)).length).toBeLessThanOrEqual(100);
    }));

  it("prunes on terminal saveRun and bounds listPipelines", () =>
    inDO("automation-pruning-pipelines-completion@test", async (state) => {
      const scheduler = memoryScheduler();
      const { pipelines } = await pipelinesIn(state, scheduler);
      const pipeline = await pipelines.upsert(brief);
      const run = await pipelines.createRun(pipeline, "latest");
      const sql = state.storage.sql;
      sql.exec(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 120)
         INSERT INTO tock_pipeline_runs
           (id, pipeline_id, status, current_step, steps_json, input_text, started_at, ended_at, error)
         SELECT 'seeded-run-' || i, ?, 'done', 0, '[]', 'old', i, i, NULL FROM n`,
        pipeline.id,
      );
      expect(countOf(sql, "tock_pipeline_runs")).toBe(121);

      const fresh = await pipelinesIn(state, scheduler);
      const completed: PipelineRunRecord = {
        ...run,
        status: "done",
        currentStep: 1,
        endedAt: run.startedAt + 1,
      };
      await fresh.pipelines.saveRun(completed);
      expect(countOf(sql, "tock_pipeline_runs")).toBe(100);
      expect(await fresh.pipelines.listRuns(pipeline.id, 10_000)).toHaveLength(100);

      sql.exec(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 520)
         INSERT INTO tock_pipelines (id, name, steps_json, cron, scheduler_job_id, enabled, updated_at)
         SELECT 'seeded-pipeline-' || i, 'Seeded ' || i, '[]', NULL, NULL, 1, i FROM n`,
      );
      const bounded = await (await pipelinesIn(state, scheduler)).pipelines.list();
      expect(bounded).toHaveLength(500);
    }));

  it("prunes cancelled followups to the newest 100 across fresh instances", () =>
    inDO("automation-pruning-followups-cancelled@test", async (state) => {
      const scheduler = memoryScheduler();
      const cancelledIds: string[] = [];
      for (let instance = 0; instance < 4; instance++) {
        const followups = followupsIn(state, scheduler);
        const ids: string[] = [];
        for (let i = 0; i < 35; i++) {
          ids.push(await followups.schedule({ delaySeconds: 600 }, `note-${instance}-${i}`));
        }
        for (const id of ids.slice(0, 30)) {
          expect(await followups.cancel(id)).toBe(true);
          cancelledIds.push(id);
        }
      }

      const sql = state.storage.sql;
      const counts = sql
        .exec<{ scheduled: number; cancelled: number; completed: number }>(
          `SELECT
             SUM(CASE WHEN status = 'scheduled' THEN 1 ELSE 0 END) AS scheduled,
             SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
             SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
           FROM tock_followups`,
        )
        .one();
      expect(Number(counts.scheduled)).toBe(20);
      expect(Number(counts.cancelled)).toBe(100);
      expect(Number(counts.completed)).toBe(0);
      expect(countOf(sql, "tock_followups")).toBe(120);

      const present = (id: string) =>
        Number(
          sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tock_followups WHERE id = ?`, id).one().n,
        ) > 0;
      expect(present(cancelledIds[0]!)).toBe(false);
      expect(present(cancelledIds[cancelledIds.length - 1]!)).toBe(true);

      const fresh = followupsIn(state, scheduler);
      expect(await fresh.list()).toHaveLength(20);
    }));

  it("reconciles completed followups and caps terminal history at 100", () =>
    inDO("automation-pruning-followups-completed@test", async (state) => {
      const scheduler = memoryScheduler();
      for (let i = 0; i < 125; i++) {
        await followupsIn(state, scheduler).schedule({ delaySeconds: 600 }, `completed-${i}`);
      }
      // Simulate the scheduler firing and deleting every one-shot followup job.
      scheduler.jobs.clear();

      const fresh = followupsIn(state, scheduler);
      expect(await fresh.list()).toEqual([]);
      const sql = state.storage.sql;
      const counts = sql
        .exec<{ scheduled: number; completed: number }>(
          `SELECT
             SUM(CASE WHEN status = 'scheduled' THEN 1 ELSE 0 END) AS scheduled,
             SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
           FROM tock_followups`,
        )
        .one();
      expect(Number(counts.scheduled)).toBe(0);
      expect(Number(counts.completed)).toBe(100);
      expect(countOf(sql, "tock_followups")).toBe(100);

      await fresh.schedule({ delaySeconds: 600 }, "active-after-prune");
      expect(countOf(sql, "tock_followups")).toBe(101);
      expect(await fresh.list()).toHaveLength(1);
    }));

  it("bounds followup list results cleanly", () =>
    inDO("automation-pruning-followups-list@test", async (state) => {
      const scheduler = memoryScheduler();
      const followups = followupsIn(state, scheduler);
      for (let i = 0; i < 130; i++) {
        await followups.schedule({ delaySeconds: 600 }, `listed-${i}`);
      }
      const all = await followups.list();
      expect(all).toHaveLength(100);
      expect(await followups.list(undefined, 1_000)).toHaveLength(100);
      expect(await followups.list(undefined, 5)).toHaveLength(5);
      for (let i = 1; i < all.length; i++) {
        expect(all[i]!.runAt).toBeGreaterThanOrEqual(all[i - 1]!.runAt);
      }
    }));
});
