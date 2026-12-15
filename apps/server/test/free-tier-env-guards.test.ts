import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
  ALL_WORKFLOW_MODES,
  isFreeTierStrict,
  parseWorkflowModes,
  resolveActorMode,
  type EnvModeBinding,
} from "../src/env.js";
import { Guards, layerWith } from "../src/runtime/Guards.js";

const env = (input: Partial<EnvModeBinding> = {}): EnvModeBinding => input;

const guardsWith = <A>(
  budget: Parameters<typeof layerWith>[0],
  program: Effect.Effect<A, never, Guards>,
) => Effect.runPromise(program.pipe(Effect.provide(layerWith(budget))));

const defaultBudget = { maxConsecutiveIdentical: 2, maxSubrequestsPerSlice: 50 };

describe("resolveActorMode", () => {
  it("defaults to virtual when unset or unrecognized", () => {
    expect(resolveActorMode(env())).toBe("virtual");
    expect(resolveActorMode(env({ ACTOR_MODE: "  " as never }))).toBe("virtual");
    expect(resolveActorMode(env({ ACTOR_MODE: "unknown" as never }))).toBe("virtual");
  });

  it("accepts explicit virtual and dedicated overrides case-insensitively", () => {
    expect(resolveActorMode(env({ ACTOR_MODE: "virtual" }))).toBe("virtual");
    expect(resolveActorMode(env({ ACTOR_MODE: "dedicated" }))).toBe("dedicated");
    expect(resolveActorMode(env({ ACTOR_MODE: " Dedicated " as never }))).toBe("dedicated");
  });
});

describe("parseWorkflowModes", () => {
  it("enables every mode when unset, blank, all, or *", () => {
    expect([...parseWorkflowModes(env())]).toEqual([...ALL_WORKFLOW_MODES]);
    expect(parseWorkflowModes(env({ WORKFLOW_MODES: "   " }))).toEqual(new Set(ALL_WORKFLOW_MODES));
    expect(parseWorkflowModes(env({ WORKFLOW_MODES: "all" }))).toEqual(new Set(ALL_WORKFLOW_MODES));
    expect(parseWorkflowModes(env({ WORKFLOW_MODES: "*" }))).toEqual(new Set(ALL_WORKFLOW_MODES));
  });

  it("parses comma/space-separated modes, dedupes, and drops unknown names", () => {
    const modes = parseWorkflowModes(
      env({ WORKFLOW_MODES: " Chat, routine,package_loop, bogus, ROUTINE, script, telepathy " }),
    );
    expect(modes).toEqual(new Set(["chat", "routine", "package_loop", "script"]));
    expect(modes.has("subagent")).toBe(false);
    expect(parseWorkflowModes(env({ WORKFLOW_MODES: "bogus, nope" })).size).toBe(0);
  });
});

describe("isFreeTierStrict", () => {
  it("defaults to strict when unset or blank", () => {
    expect(isFreeTierStrict(env())).toBe(true);
    expect(isFreeTierStrict(env({ CF_FREE_TIER_MODE: " " }))).toBe(true);
    expect(isFreeTierStrict(env({ CF_FREE_TIER_MODE: "strict" }))).toBe(true);
  });

  it("opts out only for explicit relaxed/off values", () => {
    for (const value of ["off", "false", "0", "disabled", "relaxed", " OFF "]) {
      expect(isFreeTierStrict(env({ CF_FREE_TIER_MODE: value }))).toBe(false);
    }
    expect(isFreeTierStrict(env({ CF_FREE_TIER_MODE: "unexpected" }))).toBe(true);
  });
});

describe("Guards slice telemetry", () => {
  it("tracks subrequests and SQLite row writes independently and resets both on resetSlice", async () => {
    const result = await guardsWith(
      defaultBudget,
      Effect.gen(function* () {
        const g = yield* Guards;
        const sub1 = yield* g.recordSubrequest(4);
        const write1 = yield* g.recordSqlWrites(3);
        const write2 = yield* g.recordSqlWrites(5);
        const beforeReset = yield* g.sliceStats();
        yield* g.resetSlice();
        const afterReset = yield* g.sliceStats();
        const subAfter = yield* g.recordSubrequest();
        return { sub1, write1, write2, beforeReset, afterReset, subAfter };
      }),
    );

    expect(result.sub1).toEqual({ allowed: true, used: 4, limit: 50 });
    expect(result.write1).toEqual({ allowed: true, used: 3, limit: null });
    expect(result.write2).toEqual({ allowed: true, used: 8, limit: null });
    expect(result.beforeReset).toEqual({
      subrequests: 4,
      sqlWrites: 8,
      subrequestLimit: 50,
      sqlWriteLimit: null,
    });
    expect(result.afterReset).toEqual({
      subrequests: 0,
      sqlWrites: 0,
      subrequestLimit: 50,
      sqlWriteLimit: null,
    });
    expect(result.subAfter).toEqual({ allowed: true, used: 1, limit: 50 });
  });

  it("evaluates an explicit SQLite write budget without affecting subrequest accounting", async () => {
    const result = await guardsWith(
      { ...defaultBudget, maxSqlWritesPerSlice: 6 },
      Effect.gen(function* () {
        const g = yield* Guards;
        const exact = yield* g.recordSqlWrites(6);
        const over = yield* g.recordSqlWrites(1);
        const sub = yield* g.recordSubrequest(2);
        const stats = yield* g.sliceStats();
        return { exact, over, sub, stats };
      }),
    );

    expect(result.exact).toEqual({ allowed: true, used: 6, limit: 6 });
    expect(result.over).toEqual({ allowed: false, used: 7, limit: 6 });
    expect(result.sub).toEqual({ allowed: true, used: 2, limit: 50 });
    expect(result.stats).toEqual({
      subrequests: 2,
      sqlWrites: 7,
      subrequestLimit: 50,
      sqlWriteLimit: 6,
    });
  });
});
