import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CredentialError,
  activeTimeMicrosecondsToGbSeconds,
  classifyR2Action,
  collectLiveSnapshot,
  computeFreeTierReport,
  diffSnapshots,
  extractSnapshot,
  formatDiffTable,
  formatReportTable,
  microsecondsToMilliseconds,
  parseCliArgs,
  resolveCredentials,
  type FreeTierSnapshot,
} from "./cf-free-verify";

const NOW = "2026-12-15T00:00:00.000Z";

describe("unit conversions and action classification", () => {
  it("converts Worker CPU microseconds to milliseconds", () => {
    expect(microsecondsToMilliseconds(2_500)).toBe(2.5);
    expect(microsecondsToMilliseconds(10_000)).toBe(10);
    expect(microsecondsToMilliseconds(0)).toBe(0);
  });

  it("converts DO activeTime microseconds to GB-s at 128 MB (0.125 GB)", () => {
    expect(activeTimeMicrosecondsToGbSeconds(1_000_000)).toBe(0.125);
    expect(activeTimeMicrosecondsToGbSeconds(52_000_000_000)).toBe(6_500);
    expect(activeTimeMicrosecondsToGbSeconds(104_000_000_000)).toBe(13_000);
  });

  it("classifies R2 actions using Cloudflare's Class A/B/free lists", () => {
    expect(classifyR2Action("PutObject")).toBe("classA");
    expect(classifyR2Action("ListObjects")).toBe("classA");
    expect(classifyR2Action("CreateMultipartUpload")).toBe("classA");
    expect(classifyR2Action("GetObject")).toBe("classB");
    expect(classifyR2Action("HeadBucket")).toBe("classB");
    expect(classifyR2Action("DeleteObject")).toBe("free");
    expect(classifyR2Action("AbortMultipartUpload")).toBe("free");
    expect(classifyR2Action("SomethingNew")).toBe("other");
  });
});

describe("computeFreeTierReport", () => {
  it("computes exact utilizations, unit conversions, per-request SQLite ratios, and flags >80%", () => {
    const snapshot = computeFreeTierReport({
      window: "24h",
      now: NOW,
      workers: [
        {
          scriptName: "tock",
          requests: 80_001,
          errors: 0,
          subrequests: 42,
          cpuP50Us: 2_500,
          cpuP99Us: 9_000,
        },
      ],
      durableObjectInvocations: [{ namespaceId: "ns-1", requests: 500, errors: 0 }],
      durableObjectPeriodic: [
        {
          namespaceId: "ns-1",
          activeTimeUs: 52_000_000_000,
          rowsRead: 1_000_000,
          rowsWritten: 90_000,
        },
      ],
      r2Operations: [{ actionType: "PutObject", requests: 1_000 }],
      inventory: {
        workers: [{ name: "tock" }, { name: "quiet-worker" }],
        doNamespaces: [{ id: "ns-1", name: "TockDO", className: "TockDO" }],
      },
    });

    expect(snapshot.range).toEqual({
      start: "2026-12-14T00:00:00.000Z",
      end: NOW,
    });
    expect(snapshot.windowDays).toBe(1);

    const worker = snapshot.workers.find((item) => item.scriptName === "tock");
    expect(worker).toBeDefined();
    expect(worker?.requests).toBe(80_001);
    expect(worker?.requestsPerDay).toBe(80_001);
    expect(worker?.requestsUtilizationPct).toBeCloseTo(80.001, 6);
    expect(worker?.cpuP50Ms).toBe(2.5);
    expect(worker?.cpuP99Ms).toBe(9);
    expect(worker?.cpuP50UtilizationPct).toBe(25);
    expect(worker?.cpuP99UtilizationPct).toBe(90);
    expect(worker?.subrequests).toBe(42);
    expect(snapshot.workers.map((item) => item.scriptName)).toEqual(["quiet-worker", "tock"]);

    const quiet = snapshot.workers.find((item) => item.scriptName === "quiet-worker");
    expect(quiet?.requests).toBe(0);

    const ns = snapshot.durableObjects[0];
    expect(ns?.namespaceId).toBe("ns-1");
    expect(ns?.namespaceName).toBe("TockDO");
    expect(ns?.className).toBe("TockDO");
    expect(ns?.activeGbSeconds).toBe(6_500);
    expect(ns?.activeGbSecondsPerDay).toBe(6_500);
    expect(ns?.durationUtilizationPct).toBe(50);
    expect(ns?.sqliteRowsRead).toBe(1_000_000);
    expect(ns?.sqliteRowsReadUtilizationPct).toBe(20);
    expect(ns?.sqliteRowsWritten).toBe(90_000);
    expect(ns?.sqliteRowsWrittenUtilizationPct).toBe(90);
    expect(ns?.rowsReadPerRequest).toBe(2_000);
    expect(ns?.rowsWrittenPerRequest).toBe(180);

    expect(snapshot.totals.workersRequestsPerDay).toBe(80_001);
    expect(snapshot.totals.doActiveGbSecondsPerDay).toBe(6_500);
    expect(snapshot.totals.doSqliteRowsReadPerRequest).toBe(2_000);
    expect(snapshot.totals.doSqliteRowsWrittenPerRequest).toBe(180);
    expect(snapshot.r2.classAOps).toBe(1_000);
    expect(snapshot.r2.classAEstimatedMonthlyOps).toBe(30_000);
    expect(snapshot.r2.classAUtilizationPct).toBe(3);

    expect(snapshot.issues.map((issue) => `${issue.resource}:${issue.metric}`)).toEqual([
      "workers:requests_per_day",
      "worker:tock:cpu_p99_ms",
      "durable_objects:sqlite_rows_written_per_day",
    ]);
    expect(snapshot.issues.every((issue) => issue.severity === "warning")).toBe(true);
    expect(snapshot.strictPass).toBe(false);
  });

  it("normalizes 7d totals to per-day averages and uses a strict >80% threshold", () => {
    const atThreshold = computeFreeTierReport({
      window: "7d",
      now: NOW,
      workers: [
        { scriptName: "tock", requests: 560_000, errors: 0, cpuP50Us: 1_000, cpuP99Us: 4_000 },
      ],
      durableObjectInvocations: [{ namespaceId: "ns", requests: 70_000, errors: 0 }],
      durableObjectPeriodic: [
        {
          namespaceId: "ns",
          // 7 days * 13,000 GB-s = 91,000 GB-s total = 80% of 13,000/day after averaging.
          activeTimeUs: 7 * 104_000 * 1_000_000 * 0.8,
          rowsRead: 7 * 4_000_000,
          rowsWritten: 7 * 80_000,
        },
      ],
    });

    expect(atThreshold.windowDays).toBe(7);
    expect(atThreshold.totals.workersRequestsPerDay).toBe(80_000);
    expect(atThreshold.totals.workersRequestsUtilizationPct).toBe(80);
    expect(atThreshold.totals.doRequestsPerDay).toBe(10_000);
    expect(atThreshold.totals.doRequestsUtilizationPct).toBe(10);
    expect(atThreshold.totals.doDurationUtilizationPct).toBeCloseTo(80, 6);
    expect(atThreshold.totals.doSqliteRowsReadPerDay).toBe(4_000_000);
    expect(atThreshold.totals.doSqliteRowsReadUtilizationPct).toBe(80);
    expect(atThreshold.totals.doSqliteRowsWrittenPerDay).toBe(80_000);
    expect(atThreshold.totals.doSqliteRowsWrittenUtilizationPct).toBe(80);
    // Exactly 80% is not ">80%", and there are no errors or CPU cap violations.
    expect(atThreshold.issues).toEqual([]);
    expect(atThreshold.strictPass).toBe(true);

    const overThreshold = computeFreeTierReport({
      window: "7d",
      now: NOW,
      workers: [
        { scriptName: "tock", requests: 560_007, errors: 0, cpuP50Us: 1_000, cpuP99Us: 4_000 },
      ],
    });
    expect(overThreshold.totals.workersRequestsPerDay).toBe(80_001);
    expect(overThreshold.issues.some((issue) => issue.metric === "requests_per_day")).toBe(true);
    expect(overThreshold.strictPass).toBe(false);
  });

  it("flags Worker CPU p99 above 10 ms even when request counts are tiny", () => {
    const snapshot = computeFreeTierReport({
      window: "24h",
      now: NOW,
      workers: [
        { scriptName: "cpu-heavy", requests: 1, errors: 0, cpuP50Us: 9_000, cpuP99Us: 10_500 },
      ],
    });
    const cpuIssue = snapshot.issues.find((issue) => issue.metric === "cpu_p99_ms");
    expect(cpuIssue).toBeDefined();
    expect(cpuIssue?.value).toBe(10.5);
    expect(cpuIssue?.limit).toBe(10);
    expect(cpuIssue?.severity).toBe("critical");
    expect(snapshot.totals.workerMaxCpuP99Ms).toBe(10.5);
    expect(snapshot.strictPass).toBe(false);
  });

  it("flags any Worker or Durable Object errors", () => {
    const snapshot = computeFreeTierReport({
      window: "24h",
      now: NOW,
      workers: [{ scriptName: "tock", requests: 10, errors: 2 }],
      durableObjectInvocations: [{ namespaceId: "ns", requests: 5, errors: 1 }],
    });
    expect(snapshot.totals.workerErrors).toBe(2);
    expect(snapshot.totals.doErrors).toBe(1);
    expect(snapshot.totals.totalErrors).toBe(3);
    expect(snapshot.issues.filter((issue) => issue.metric === "errors")).toHaveLength(2);
    expect(snapshot.strictPass).toBe(false);
  });

  it("computes R2 monthly run-rate utilization and flags >80% of monthly caps", () => {
    const snapshot = computeFreeTierReport({
      window: "24h",
      now: NOW,
      r2Operations: [
        { actionType: "PutObject", requests: 27_001 },
        { actionType: "GetObject", requests: 300_000 },
        { actionType: "DeleteObject", requests: 5_000 },
      ],
    });
    expect(snapshot.r2.classAOps).toBe(27_001);
    expect(snapshot.r2.classBOps).toBe(300_000);
    expect(snapshot.r2.freeOps).toBe(5_000);
    expect(snapshot.r2.classAEstimatedMonthlyOps).toBe(810_030);
    expect(snapshot.r2.classAUtilizationPct).toBeCloseTo(81.003, 4);
    expect(snapshot.r2.classBEstimatedMonthlyOps).toBe(9_000_000);
    expect(snapshot.r2.classBUtilizationPct).toBe(90);
    expect(snapshot.issues.map((issue) => issue.metric)).toEqual([
      "class_a_operations_per_month",
      "class_b_operations_per_month",
    ]);
    expect(snapshot.strictPass).toBe(false);
  });
});

describe("diffSnapshots", () => {
  const baseline = computeFreeTierReport({
    window: "24h",
    now: "2026-12-14T00:00:00.000Z",
    workers: [
      { scriptName: "alpha", requests: 100, errors: 1, cpuP50Us: 1_000, cpuP99Us: 2_000 },
      { scriptName: "beta", requests: 50, errors: 0, cpuP50Us: 1_000, cpuP99Us: 2_000 },
    ],
    durableObjectInvocations: [
      { namespaceId: "ns-1", requests: 100, errors: 0 },
      { namespaceId: "ns-2", requests: 10, errors: 0 },
    ],
    durableObjectPeriodic: [
      { namespaceId: "ns-1", activeTimeUs: 1_000_000, rowsRead: 1_000, rowsWritten: 100 },
      { namespaceId: "ns-2", activeTimeUs: 1_000_000, rowsRead: 10, rowsWritten: 10 },
    ],
    r2Operations: [{ actionType: "PutObject", requests: 100 }],
    inventory: {
      doNamespaces: [
        { id: "ns-1", name: "TockDO" },
        { id: "ns-2", name: "QuietDO" },
      ],
    },
  });

  const current = computeFreeTierReport({
    window: "24h",
    now: "2026-12-15T00:00:00.000Z",
    workers: [
      { scriptName: "alpha", requests: 250, errors: 0, cpuP50Us: 2_000, cpuP99Us: 3_000 },
      { scriptName: "gamma", requests: 10, errors: 0, cpuP50Us: 500, cpuP99Us: 1_000 },
    ],
    durableObjectInvocations: [
      { namespaceId: "ns-1", requests: 100, errors: 0 },
      { namespaceId: "ns-2", requests: 10, errors: 0 },
      { namespaceId: "ns-3", requests: 7, errors: 0 },
    ],
    durableObjectPeriodic: [
      { namespaceId: "ns-1", activeTimeUs: 2_000_000, rowsRead: 2_000, rowsWritten: 400 },
      { namespaceId: "ns-2", activeTimeUs: 1_000_000, rowsRead: 10, rowsWritten: 10 },
      { namespaceId: "ns-3", activeTimeUs: 500_000, rowsRead: 70, rowsWritten: 35 },
    ],
    r2Operations: [
      { actionType: "PutObject", requests: 150 },
      { actionType: "GetObject", requests: 20 },
    ],
    inventory: {
      doNamespaces: [
        { id: "ns-1", name: "TockDO" },
        { id: "ns-2", name: "QuietDO" },
        { id: "ns-3", name: "ActorDO" },
      ],
    },
  });

  it("includes exact before/after deltas for every script and DO namespace", () => {
    const diff = diffSnapshots(baseline, current);
    expect(diff.windowsMatch).toBe(true);
    expect(diff.workers.map((worker) => [worker.name, worker.status])).toEqual([
      ["alpha", "changed"],
      ["beta", "removed"],
      ["gamma", "added"],
    ]);

    const alpha = diff.workers.find((worker) => worker.name === "alpha");
    expect(alpha?.metrics.requests).toEqual({
      before: 100,
      after: 250,
      delta: 150,
      deltaPct: 150,
    });
    expect(alpha?.metrics.errors).toEqual({
      before: 1,
      after: 0,
      delta: -1,
      deltaPct: -100,
    });
    expect(alpha?.metrics.cpuP50Ms).toEqual({
      before: 1,
      after: 2,
      delta: 1,
      deltaPct: 100,
    });

    const beta = diff.workers.find((worker) => worker.name === "beta");
    expect(beta?.metrics.requests?.before).toBe(50);
    expect(beta?.metrics.requests?.after).toBe(0);
    expect(beta?.metrics.requests?.delta).toBe(-50);
    expect(beta?.metrics.requests?.deltaPct).toBe(-100);

    const gamma = diff.workers.find((worker) => worker.name === "gamma");
    expect(gamma?.metrics.requests).toEqual({
      before: 0,
      after: 10,
      delta: 10,
      deltaPct: null,
    });

    expect(diff.durableObjects.map((namespace) => [namespace.name, namespace.status])).toEqual([
      ["ActorDO", "added"],
      ["QuietDO", "unchanged"],
      ["TockDO", "changed"],
    ]);

    const tock = diff.durableObjects.find((namespace) => namespace.name === "TockDO");
    expect(tock?.key).toBe("ns-1");
    expect(tock?.metrics.rowsWrittenPerRequest).toEqual({
      before: 1,
      after: 4,
      delta: 3,
      deltaPct: 300,
    });
    expect(tock?.metrics.activeGbSeconds).toEqual({
      before: 0.125,
      after: 0.25,
      delta: 0.125,
      deltaPct: 100,
    });
    expect(tock?.metrics.rowsReadPerRequest?.delta).toBe(10);

    const quiet = diff.durableObjects.find((namespace) => namespace.name === "QuietDO");
    expect(quiet?.metrics.sqliteRowsWritten?.delta).toBe(0);

    const actor = diff.durableObjects.find((namespace) => namespace.name === "ActorDO");
    expect(actor?.metrics.requests?.before).toBe(0);
    expect(actor?.metrics.requests?.after).toBe(7);
    expect(actor?.metrics.rowsWrittenPerRequest?.after).toBe(5);

    expect(diff.r2.classAOps).toEqual({
      before: 100,
      after: 150,
      delta: 50,
      deltaPct: 50,
    });
    expect(diff.totals.workerErrors?.delta).toBe(-1);
  });

  it("flags mismatched windows in the diff and renders every entity in the diff table", () => {
    const week = computeFreeTierReport({
      window: "7d",
      now: NOW,
      workers: [{ scriptName: "alpha", requests: 700, errors: 0 }],
      durableObjectInvocations: [{ namespaceId: "ns-1", requests: 70, errors: 0 }],
      inventory: {
        doNamespaces: [
          { id: "ns-1", name: "TockDO" },
          { id: "ns-2", name: "QuietDO" },
        ],
      },
    });
    const diff = diffSnapshots(baseline, week);
    expect(diff.windowsMatch).toBe(false);
    const table = formatDiffTable(diff);
    expect(table).toContain("WARNING: windows differ");
    expect(table).toContain("alpha [changed]");
    expect(table).toContain("beta [removed]");
    expect(table).toContain("TockDO (ns-1) [changed]");
    expect(table).toContain("QuietDO (ns-2) [changed]");
    expect(table).toContain("+600.0000");
  });
});

describe("formatReportTable", () => {
  it("renders a readable table with scripts, DO namespaces, R2, issues, and verdict", () => {
    const snapshot = computeFreeTierReport({
      window: "24h",
      now: NOW,
      workers: [{ scriptName: "tock", requests: 50_000, errors: 0, cpuP99Us: 3_000 }],
      durableObjectInvocations: [{ namespaceId: "ns-1", requests: 1_000, errors: 0 }],
      durableObjectPeriodic: [
        { namespaceId: "ns-1", activeTimeUs: 1_000_000, rowsRead: 5_000, rowsWritten: 500 },
      ],
      r2Operations: [{ actionType: "PutObject", requests: 10 }],
      inventory: {
        workers: [{ name: "tock" }],
        doNamespaces: [{ id: "ns-1", name: "TockDO" }],
        r2Buckets: [{ name: "tock-artifacts" }],
        d1Databases: [{ name: "kiko-auth" }],
        kvNamespaces: [{ id: "kv-1", name: "publications" }],
        workflows: [{ id: "wf-1", name: "agent-turns" }],
      },
    });
    const table = formatReportTable(snapshot);
    expect(table).toContain("Cloudflare Free-tier telemetry (24h = 1 day");
    expect(table).toContain("tock");
    expect(table).toContain("TockDO");
    expect(table).toContain("R2 buckets: tock-artifacts");
    expect(table).toContain("D1 databases: kiko-auth");
    expect(table).toContain("KV namespaces: publications");
    expect(table).toContain("Workflows: agent-turns");
    expect(table).toContain("Issues: none");
    expect(table).toContain("Verdict: PASS (strict)");

    const failing = computeFreeTierReport({
      window: "24h",
      now: NOW,
      workers: [{ scriptName: "tock", requests: 1, errors: 1 }],
    });
    expect(formatReportTable(failing)).toContain("Verdict: FAIL (strict)");
  });
});

describe("credentials and CLI parsing", () => {
  it("refuses missing token or account ID and never leaks a token in the error", () => {
    expect(() => resolveCredentials({ env: {} })).toThrow(CredentialError);
    expect(() => resolveCredentials({ env: {} })).toThrow(/Missing Cloudflare API token/);

    expect(() =>
      resolveCredentials({ env: { CLOUDFLARE_API_TOKEN: "super-secret-token" } }),
    ).toThrow(/Missing Cloudflare account ID/);
    try {
      resolveCredentials({ env: { CLOUDFLARE_API_TOKEN: "super-secret-token" } });
    } catch (error) {
      expect(error instanceof Error ? error.message : String(error)).not.toContain(
        "super-secret-token",
      );
    }

    expect(() => resolveCredentials({ env: { CLOUDFLARE_ACCOUNT_ID: "acct" } })).toThrow(
      /Missing Cloudflare API token/,
    );
    expect(() =>
      resolveCredentials({
        env: {
          CLOUDFLARE_ACCOUNT_ID: "acct",
          CLOUDFLARE_API_TOKEN_FILE: "/definitely/missing/token-file",
        },
      }),
    ).toThrow(/Cannot read Cloudflare API token file/);
  });

  it("reads token from CLOUDFLARE_API_TOKEN_FILE and honors CLI overrides", () => {
    const dir = mkdtempSync(join(tmpdir(), "cf-free-verify-"));
    const tokenFile = join(dir, "token.txt");
    try {
      writeFileSync(tokenFile, "  file-secret-token\n", "utf8");
      const fromFile = resolveCredentials({
        env: {
          CLOUDFLARE_API_TOKEN_FILE: tokenFile,
          CLOUDFLARE_ACCOUNT_ID: "env-account",
        },
      });
      expect(fromFile).toEqual({ token: "file-secret-token", accountId: "env-account" });

      writeFileSync(tokenFile, " \n", "utf8");
      expect(() =>
        resolveCredentials({
          env: { CLOUDFLARE_API_TOKEN_FILE: tokenFile, CLOUDFLARE_ACCOUNT_ID: "acct" },
        }),
      ).toThrow(/token file is empty/);

      const direct = resolveCredentials({
        env: {
          CLOUDFLARE_API_TOKEN: "  direct-token  ",
          CLOUDFLARE_ACCOUNT_ID: "env-account",
        },
        tokenFile: "/ignored-because-env-token-wins",
        accountId: "cli-account",
      });
      expect(direct).toEqual({ token: "direct-token", accountId: "cli-account" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses CLI flags, defaults, and rejects invalid windows or unknown flags", () => {
    expect(parseCliArgs([])).toEqual({
      window: "24h",
      json: false,
      strict: false,
      help: false,
    });
    expect(
      parseCliArgs([
        "--window",
        "7d",
        "--json",
        "--strict",
        "--save",
        "/tmp/snapshot.json",
        "--compare=/tmp/base.json",
        "--account-id",
        "acct",
        "--token-file",
        "/tmp/token",
      ]),
    ).toEqual({
      window: "7d",
      json: true,
      strict: true,
      savePath: "/tmp/snapshot.json",
      comparePath: "/tmp/base.json",
      accountId: "acct",
      tokenFile: "/tmp/token",
      help: false,
    });
    expect(parseCliArgs(["--window=24h", "--help"]).window).toBe("24h");
    expect(() => parseCliArgs(["--window", "30d"])).toThrow(/Invalid --window/);
    expect(() => parseCliArgs(["--window"])).toThrow(/Missing value/);
    expect(() => parseCliArgs(["--token", "secret"])).toThrow(/Unknown argument/);
  });

  it("CLI exits non-zero and never reports PASS when credentials are missing", () => {
    const scriptPath = join(import.meta.dir, "cf-free-verify.ts");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (
        value !== undefined &&
        key !== "CLOUDFLARE_API_TOKEN" &&
        key !== "CLOUDFLARE_API_TOKEN_FILE" &&
        key !== "CLOUDFLARE_ACCOUNT_ID"
      ) {
        env[key] = value;
      }
    }
    const proc = Bun.spawnSync([process.execPath, scriptPath], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = `${proc.stdout.toString("utf8")}\n${proc.stderr.toString("utf8")}`;
    expect(proc.exitCode).not.toBe(0);
    expect(output).toContain("Missing Cloudflare API token");
    expect(output).not.toContain("PASS");
  });

  it("extracts direct or wrapped snapshots and rejects malformed baseline JSON", () => {
    const snapshot = computeFreeTierReport({ window: "24h", now: NOW, workers: [] });
    expect(extractSnapshot(snapshot)).toBe(snapshot);
    expect(extractSnapshot({ snapshot }).schemaVersion).toBe(1);
    expect(() => extractSnapshot({ schemaVersion: 1 })).toThrow(/Invalid snapshot JSON/);
    expect(() => extractSnapshot(null)).toThrow(/Invalid snapshot JSON/);
  });
});

describe("collectLiveSnapshot", () => {
  it("queries the REST inventory and GraphQL datasets, maps rows, and omits secrets from the snapshot", async () => {
    const calls: Array<{ url: string; body: string; authorization: string | null }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === "string" ? init.body : "";
      const headers = new Headers(init?.headers);
      calls.push({ url, body, authorization: headers.get("authorization") });
      if (url.endsWith("/graphql")) {
        const parsedBody = JSON.parse(body) as { query: string };
        if (parsedBody.query.includes("workersInvocationsAdaptive")) {
          return Response.json({
            data: {
              viewer: {
                accounts: [
                  {
                    workersInvocationsAdaptive: [
                      {
                        sum: { requests: 1200, errors: 0, subrequests: 3 },
                        quantiles: { cpuTimeP50: 1500, cpuTimeP99: 4500 },
                        dimensions: { scriptName: "tock", status: "success" },
                      },
                    ],
                  },
                ],
              },
            },
          });
        }
        if (parsedBody.query.includes("durableObjectsInvocationsAdaptiveGroups")) {
          return Response.json({
            data: {
              viewer: {
                accounts: [
                  {
                    durableObjectsInvocationsAdaptiveGroups: [
                      {
                        sum: { requests: 300, errors: 0 },
                        dimensions: { namespaceId: "ns-1" },
                      },
                    ],
                  },
                ],
              },
            },
          });
        }
        if (parsedBody.query.includes("durableObjectsPeriodicGroups")) {
          return Response.json({
            data: {
              viewer: {
                accounts: [
                  {
                    durableObjectsPeriodicGroups: [
                      {
                        sum: { activeTime: 8_000_000, rowsRead: 6000, rowsWritten: 300 },
                        dimensions: { namespaceId: "ns-1" },
                      },
                    ],
                  },
                ],
              },
            },
          });
        }
        if (parsedBody.query.includes("r2OperationsAdaptiveGroups")) {
          return Response.json({
            data: {
              viewer: {
                accounts: [
                  {
                    r2OperationsAdaptiveGroups: [
                      { sum: { requests: 4 }, dimensions: { actionType: "PutObject" } },
                      { sum: { requests: 10 }, dimensions: { actionType: "GetObject" } },
                    ],
                  },
                ],
              },
            },
          });
        }
        throw new Error(`Unexpected GraphQL query: ${parsedBody.query}`);
      }
      if (url.includes("/workers/scripts")) {
        return Response.json({ success: true, result: [{ id: "tock" }], errors: [] });
      }
      if (url.includes("/workers/durable_objects/namespaces")) {
        return Response.json({
          success: true,
          result: [{ id: "ns-1", name: "TockDO", class_name: "TockDO" }],
          errors: [],
        });
      }
      if (url.includes("/r2/buckets")) {
        return Response.json({
          success: true,
          result: { buckets: [{ name: "tock-artifacts" }] },
          errors: [],
        });
      }
      if (url.includes("/d1/database")) {
        return Response.json({
          success: true,
          result: [{ uuid: "db-1", name: "kiko-auth" }],
          errors: [],
        });
      }
      if (url.includes("/storage/kv/namespaces")) {
        return Response.json({
          success: true,
          result: [{ id: "kv-1", title: "publications" }],
          errors: [],
        });
      }
      if (url.includes("/workflows")) {
        return Response.json({
          success: true,
          result: [{ id: "wf-1", name: "agent-turns" }],
          errors: [],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const snapshot = await collectLiveSnapshot({
      credentials: { token: "secret-token-value", accountId: "account-secret-value" },
      window: "24h",
      now: new Date(NOW),
      fetchImpl,
    });

    expect(calls).toHaveLength(10);
    expect(calls.every((call) => call.authorization === "Bearer secret-token-value")).toBe(true);

    const restUrls = calls.filter((call) => !call.url.endsWith("/graphql")).map((call) => call.url);
    expect(restUrls.some((url) => url.endsWith("/workers/scripts"))).toBe(true);
    expect(restUrls.some((url) => url.endsWith("/workers/durable_objects/namespaces"))).toBe(true);
    expect(restUrls.some((url) => url.endsWith("/r2/buckets"))).toBe(true);
    expect(restUrls.some((url) => url.endsWith("/d1/database"))).toBe(true);
    expect(restUrls.some((url) => url.endsWith("/storage/kv/namespaces"))).toBe(true);
    expect(restUrls.some((url) => url.endsWith("/workflows"))).toBe(true);

    const graphqlBodies = calls
      .filter((call) => call.url.endsWith("/graphql"))
      .map((call) => call.body);
    for (const dataset of [
      "workersInvocationsAdaptive",
      "durableObjectsInvocationsAdaptiveGroups",
      "durableObjectsPeriodicGroups",
      "r2OperationsAdaptiveGroups",
    ]) {
      expect(graphqlBodies.some((body) => body.includes(dataset))).toBe(true);
    }

    expect(snapshot.workers[0]?.scriptName).toBe("tock");
    expect(snapshot.workers[0]?.requests).toBe(1200);
    expect(snapshot.workers[0]?.cpuP50Ms).toBe(1.5);
    expect(snapshot.workers[0]?.cpuP99Ms).toBe(4.5);

    const ns = snapshot.durableObjects[0];
    expect(ns?.namespaceName).toBe("TockDO");
    expect(ns?.requests).toBe(300);
    expect(ns?.activeGbSeconds).toBe(1);
    expect(ns?.activeGbSecondsPerDay).toBe(1);
    expect(ns?.rowsReadPerRequest).toBe(20);
    expect(ns?.rowsWrittenPerRequest).toBe(1);

    expect(snapshot.r2.classAOps).toBe(4);
    expect(snapshot.r2.classBOps).toBe(10);
    expect(snapshot.r2.classAEstimatedMonthlyOps).toBe(120);
    expect(snapshot.r2.classBEstimatedMonthlyOps).toBe(300);

    expect(snapshot.inventory.r2Buckets.map((bucket) => bucket.name)).toEqual(["tock-artifacts"]);
    expect(snapshot.inventory.d1Databases.map((db) => db.name)).toEqual(["kiko-auth"]);
    expect(snapshot.inventory.kvNamespaces.map((kv) => kv.name)).toEqual(["publications"]);
    expect(snapshot.inventory.workflows.map((workflow) => workflow.name)).toEqual(["agent-turns"]);

    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("secret-token-value");
    expect(serialized).not.toContain("account-secret-value");
  });

  it("rejects API errors and GraphQL errors instead of silently reporting zero usage", async () => {
    const failingFetch = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/graphql")) {
        return Response.json({ errors: [{ message: "schema failure" }] });
      }
      return Response.json({ success: true, result: [], errors: [] });
    }) as typeof fetch;

    await expect(
      collectLiveSnapshot({
        credentials: { token: "token", accountId: "acct" },
        window: "24h",
        now: new Date(NOW),
        fetchImpl: failingFetch,
      }),
    ).rejects.toThrow(/GraphQL error: schema failure/);

    const restFailureFetch = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/graphql")) {
        return Response.json({ data: { viewer: { accounts: [{}] } } });
      }
      return Response.json(
        {
          success: false,
          result: null,
          errors: [{ code: 10000, message: "Authentication error" }],
        },
        { status: 403 },
      );
    }) as typeof fetch;

    await expect(
      collectLiveSnapshot({
        credentials: { token: "token", accountId: "acct" },
        window: "24h",
        now: new Date(NOW),
        fetchImpl: restFailureFetch,
      }),
    ).rejects.toThrow(/Cloudflare API HTTP 403: \[10000\] Authentication error/);
  });
});

describe("snapshot type compatibility", () => {
  it("keeps snapshots JSON-round-trippable", () => {
    const snapshot: FreeTierSnapshot = computeFreeTierReport({
      window: "24h",
      now: NOW,
      workers: [{ scriptName: "tock", requests: 1, errors: 0 }],
    });
    const roundTripped = extractSnapshot(JSON.parse(JSON.stringify(snapshot)) as unknown);
    expect(roundTripped).toEqual(snapshot);
    expect(formatReportTable(roundTripped)).toEqual(formatReportTable(snapshot));
  });
});
