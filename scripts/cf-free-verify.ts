#!/usr/bin/env bun
/**
 * Production telemetry and budget verifier for Cloudflare Free-tier usage.
 *
 * Queries Cloudflare's REST inventory endpoints and GraphQL Analytics datasets, computes
 * exact utilization against Free-tier caps, and can save/compare before-vs-after snapshots.
 *
 * Zero secrets are stored or printed: credentials come only from CLOUDFLARE_API_TOKEN
 * (or CLOUDFLARE_API_TOKEN_FILE) and CLOUDFLARE_ACCOUNT_ID, or the matching CLI flags
 * (--token-file and --account-id). The token is never included in output or snapshots.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... bun scripts/cf-free-verify.ts \
 *     [--window 24h|7d] [--json] [--save snapshot.json] \
 *     [--compare baseline.json] [--strict]
 *
 * Token permissions: Account Analytics Read, Workers Scripts Read, Durable Objects Read,
 * R2 Read, D1 Read, Workers KV Storage Read, and Workflows Read.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type VerifyWindow = "24h" | "7d";
export type R2OperationClass = "classA" | "classB" | "free" | "other";

export const FREE_TIER_LIMITS = {
  workersRequestsPerDay: 100_000,
  workersCpuMsPerInvocation: 10,
  doRequestsPerDay: 100_000,
  doDurationGbSecondsPerDay: 13_000,
  doSqliteRowsReadPerDay: 5_000_000,
  doSqliteRowsWrittenPerDay: 100_000,
  r2ClassAOpsPerMonth: 1_000_000,
  r2ClassBOpsPerMonth: 10_000_000,
  r2DaysPerMonth: 30,
  doMemoryGb: 0.125,
  strictThresholdPct: 80,
} as const;

export interface RawWorkerInvocation {
  scriptName: string;
  requests: number;
  errors?: number;
  subrequests?: number;
  /** Worker CPU p50 in microseconds (Cloudflare GraphQL workersInvocationsAdaptive). */
  cpuP50Us?: number;
  /** Worker CPU p99 in microseconds (Cloudflare GraphQL workersInvocationsAdaptive). */
  cpuP99Us?: number;
}

export interface RawDoInvocation {
  namespaceId: string;
  requests: number;
  errors?: number;
}

export interface RawDoPeriodic {
  namespaceId: string;
  /** Active Durable Object time in microseconds. */
  activeTimeUs?: number;
  rowsRead?: number;
  rowsWritten?: number;
}

export interface RawR2Operation {
  actionType: string;
  requests: number;
}

export type WorkerInventoryInput = string | { name?: string; id?: string };
export type DoNamespaceInventoryInput =
  | string
  | { id?: string; name?: string; className?: string; class_name?: string };
export type NamedInventoryInput =
  | string
  | { name?: string; id?: string; uuid?: string; title?: string };

export interface ResourceInventoryInput {
  workers?: WorkerInventoryInput[];
  doNamespaces?: DoNamespaceInventoryInput[];
  r2Buckets?: NamedInventoryInput[];
  d1Databases?: NamedInventoryInput[];
  kvNamespaces?: NamedInventoryInput[];
  workflows?: NamedInventoryInput[];
}

export interface ResourceInventory {
  workers: Array<{ name: string }>;
  doNamespaces: Array<{ id: string; name: string; className?: string }>;
  r2Buckets: Array<{ name: string }>;
  d1Databases: Array<{ name: string; id?: string }>;
  kvNamespaces: Array<{ name: string; id?: string }>;
  workflows: Array<{ name: string; id?: string }>;
}

export interface ComputeReportInput {
  window: VerifyWindow;
  /** Fixed timestamp for deterministic tests; defaults to now. */
  now?: string | Date;
  workers?: RawWorkerInvocation[];
  durableObjectInvocations?: RawDoInvocation[];
  durableObjectPeriodic?: RawDoPeriodic[];
  r2Operations?: RawR2Operation[];
  inventory?: ResourceInventoryInput;
}

export interface WorkerScriptReport {
  scriptName: string;
  requests: number;
  errors: number;
  subrequests: number;
  cpuP50Ms: number;
  cpuP99Ms: number;
  requestsPerDay: number;
  requestsUtilizationPct: number;
  cpuP50UtilizationPct: number;
  cpuP99UtilizationPct: number;
  errorRatePct: number;
}

export interface DoNamespaceReport {
  namespaceId: string;
  namespaceName: string;
  className?: string;
  requests: number;
  errors: number;
  activeTimeUs: number;
  activeGbSeconds: number;
  sqliteRowsRead: number;
  sqliteRowsWritten: number;
  requestsPerDay: number;
  activeGbSecondsPerDay: number;
  sqliteRowsReadPerDay: number;
  sqliteRowsWrittenPerDay: number;
  rowsReadPerRequest: number;
  rowsWrittenPerRequest: number;
  requestsUtilizationPct: number;
  durationUtilizationPct: number;
  sqliteRowsReadUtilizationPct: number;
  sqliteRowsWrittenUtilizationPct: number;
  errorRatePct: number;
}

export interface R2ActionReport {
  actionType: string;
  requests: number;
  operationClass: R2OperationClass;
}

export interface R2Report {
  classAOps: number;
  classBOps: number;
  freeOps: number;
  otherOps: number;
  classAPerDay: number;
  classBPerDay: number;
  classAEstimatedMonthlyOps: number;
  classBEstimatedMonthlyOps: number;
  classAUtilizationPct: number;
  classBUtilizationPct: number;
  byAction: R2ActionReport[];
}

export interface FreeTierTotals {
  workersRequests: number;
  workersRequestsPerDay: number;
  workersRequestsUtilizationPct: number;
  workerErrors: number;
  workerSubrequests: number;
  workerMaxCpuP50Ms: number;
  workerMaxCpuP99Ms: number;
  workerMaxCpuP99UtilizationPct: number;
  doRequests: number;
  doRequestsPerDay: number;
  doRequestsUtilizationPct: number;
  doErrors: number;
  doActiveGbSeconds: number;
  doActiveGbSecondsPerDay: number;
  doDurationUtilizationPct: number;
  doSqliteRowsRead: number;
  doSqliteRowsReadPerDay: number;
  doSqliteRowsReadUtilizationPct: number;
  doSqliteRowsWritten: number;
  doSqliteRowsWrittenPerDay: number;
  doSqliteRowsWrittenUtilizationPct: number;
  doSqliteRowsReadPerRequest: number;
  doSqliteRowsWrittenPerRequest: number;
  r2ClassAMonthlyOps: number;
  r2ClassAUtilizationPct: number;
  r2ClassBMonthlyOps: number;
  r2ClassBUtilizationPct: number;
  totalErrors: number;
}

export interface FreeTierIssue {
  resource: string;
  metric: string;
  value: number;
  limit: number | null;
  utilizationPct: number | null;
  severity: "warning" | "critical";
  message: string;
}

export interface FreeTierSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  window: VerifyWindow;
  windowDays: number;
  range: { start: string; end: string };
  limits: typeof FREE_TIER_LIMITS;
  inventory: ResourceInventory;
  workers: WorkerScriptReport[];
  durableObjects: DoNamespaceReport[];
  r2: R2Report;
  totals: FreeTierTotals;
  issues: FreeTierIssue[];
  strictPass: boolean;
}

export interface MetricDelta {
  before: number;
  after: number;
  delta: number;
  deltaPct: number | null;
}

export interface EntityDelta {
  key: string;
  name: string;
  status: "added" | "removed" | "changed" | "unchanged";
  metrics: Record<string, MetricDelta>;
}

export interface SnapshotDiff {
  baseline: {
    generatedAt: string;
    window: VerifyWindow;
    windowDays: number;
    range: { start: string; end: string };
  };
  current: {
    generatedAt: string;
    window: VerifyWindow;
    windowDays: number;
    range: { start: string; end: string };
  };
  windowsMatch: boolean;
  workers: EntityDelta[];
  durableObjects: EntityDelta[];
  r2: Record<string, MetricDelta>;
  totals: Record<string, MetricDelta>;
}

export class CredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialError";
  }
}

export interface CredentialOptions {
  env?: Record<string, string | undefined>;
  accountId?: string;
  tokenFile?: string;
}

export interface Credentials {
  token: string;
  accountId: string;
}

export interface CliOptions {
  window: VerifyWindow;
  json: boolean;
  savePath?: string;
  comparePath?: string;
  strict: boolean;
  accountId?: string;
  tokenFile?: string;
  help: boolean;
}

export function isVerifyWindow(value: string): value is VerifyWindow {
  return value === "24h" || value === "7d";
}

export function windowDays(window: VerifyWindow): number {
  return window === "24h" ? 1 : 7;
}

export function microsecondsToMilliseconds(us: number): number {
  return us / 1000;
}

/**
 * Cloudflare bills Durable Object duration as `activeTime * memory`, with 128 MB = 0.125 GB.
 * `activeTimeUs` is microseconds, so divide by 1e6 to get seconds, then multiply by 0.125 GB.
 */
export function activeTimeMicrosecondsToGbSeconds(activeTimeUs: number): number {
  return (activeTimeUs / 1_000_000) * FREE_TIER_LIMITS.doMemoryGb;
}

export function utilizationPct(value: number, limit: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(limit) || limit <= 0) return 0;
  return (value / limit) * 100;
}

const R2_CLASS_A_ACTIONS = new Set([
  "listbuckets",
  "putbucket",
  "listobjects",
  "putobject",
  "copyobject",
  "completemultipartupload",
  "createmultipartupload",
  "lifecyclestoragetiertransition",
  "listmultipartuploads",
  "uploadpart",
  "uploadpartcopy",
  "listparts",
  "putbucketencryption",
  "putbucketcors",
  "putbucketlifecycleconfiguration",
]);

const R2_CLASS_B_ACTIONS = new Set([
  "headbucket",
  "headobject",
  "getobject",
  "usagesummary",
  "getbucketencryption",
  "getbucketlocation",
  "getbucketcors",
  "getbucketlifecycleconfiguration",
]);

const R2_FREE_ACTIONS = new Set(["deleteobject", "deletebucket", "abortmultipartupload"]);

export function classifyR2Action(actionType: string): R2OperationClass {
  const normalized = actionType
    .trim()
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase();
  if (R2_CLASS_A_ACTIONS.has(normalized)) return "classA";
  if (R2_CLASS_B_ACTIONS.has(normalized)) return "classB";
  if (R2_FREE_ACTIONS.has(normalized)) return "free";
  return "other";
}

function finiteNumber(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeInventory(input: ResourceInventoryInput | undefined): ResourceInventory {
  const inv = input ?? {};

  const workers = (inv.workers ?? []).map((item) => {
    if (typeof item === "string") return { name: item };
    const name = item.name ?? item.id ?? "(unnamed)";
    return { name };
  });

  const doMap = new Map<string, { id: string; name: string; className?: string }>();
  for (const item of inv.doNamespaces ?? []) {
    if (typeof item === "string") {
      doMap.set(item, { id: item, name: item });
      continue;
    }
    const id = item.id ?? item.name ?? "(unknown)";
    const name = item.name ?? item.className ?? item.class_name ?? id;
    const className = item.className ?? item.class_name;
    doMap.set(id, className ? { id, name, className } : { id, name });
  }

  const mapNamed = (items: NamedInventoryInput[] | undefined, preferId: boolean) => {
    const seen = new Map<string, { name: string; id?: string }>();
    for (const item of items ?? []) {
      if (typeof item === "string") {
        if (!seen.has(item)) seen.set(item, { name: item });
        continue;
      }
      const id = item.id ?? item.uuid;
      const name = item.name ?? item.title ?? id ?? "(unnamed)";
      const key = preferId && id ? id : name;
      if (!seen.has(key)) seen.set(key, id ? { name, id } : { name });
    }
    return Array.from(seen.values()).sort((a, b) => compareStrings(a.name, b.name));
  };

  return {
    workers: workers.sort((a, b) => compareStrings(a.name, b.name)),
    doNamespaces: Array.from(doMap.values()).sort(
      (a, b) => compareStrings(a.name, b.name) || compareStrings(a.id, b.id),
    ),
    r2Buckets: mapNamed(inv.r2Buckets, false).map(({ name }) => ({ name })),
    d1Databases: mapNamed(inv.d1Databases, false),
    kvNamespaces: mapNamed(inv.kvNamespaces, true),
    workflows: mapNamed(inv.workflows, true),
  };
}

interface WorkerAccumulator {
  requests: number;
  errors: number;
  subrequests: number;
  cpuP50UsWeighted: number;
  cpuP99UsWeighted: number;
  cpuWeight: number;
}

interface DoAccumulator {
  requests: number;
  errors: number;
  activeTimeUs: number;
  rowsRead: number;
  rowsWritten: number;
}

interface ReportAccumulator {
  startMs: number;
  endMs: number;
  workers: Map<string, WorkerAccumulator>;
  doObjects: Map<string, DoAccumulator>;
  r2ByAction: Map<string, number>;
}

function ratio(numerator: number, denominator: number): number {
  return denominator > 0 ? numerator / denominator : 0;
}

function addIssueIfOverThreshold(
  issues: FreeTierIssue[],
  resource: string,
  metric: string,
  value: number,
  limit: number,
  pct: number,
  unit: string,
): void {
  if (pct <= FREE_TIER_LIMITS.strictThresholdPct) return;
  const severity: FreeTierIssue["severity"] = pct > 100 ? "critical" : "warning";
  issues.push({
    resource,
    metric,
    value,
    limit,
    utilizationPct: pct,
    severity,
    message: `${resource} ${metric} is ${formatDecimal(value)} ${unit} (${formatDecimal(pct)}% of ${formatDecimal(limit)} ${unit} Free cap)`,
  });
}

/**
 * Pure report builder. All unit conversions happen here:
 * - Worker CPU microseconds -> milliseconds
 * - DO activeTime microseconds -> GB-seconds using 0.125 GB (128 MB)
 * - Window totals -> per-day averages (divide by 1 for 24h, 7 for 7d)
 * - R2 window operations -> per-day and 30-day monthly run-rate
 */
export function computeFreeTierReport(input: ComputeReportInput): FreeTierSnapshot {
  const days = windowDays(input.window);
  const endDate =
    input.now instanceof Date ? input.now : input.now ? new Date(input.now) : new Date();
  if (Number.isNaN(endDate.getTime()))
    throw new Error(`Invalid snapshot timestamp: ${String(input.now)}`);
  const startDate = new Date(endDate.getTime() - days * 24 * 60 * 60 * 1000);
  const inventory = normalizeInventory(input.inventory);

  const acc: ReportAccumulator = {
    startMs: startDate.getTime(),
    endMs: endDate.getTime(),
    workers: new Map(),
    doObjects: new Map(),
    r2ByAction: new Map(),
  };

  const ensureWorker = (name: string): WorkerAccumulator => {
    let entry = acc.workers.get(name);
    if (!entry) {
      entry = {
        requests: 0,
        errors: 0,
        subrequests: 0,
        cpuP50UsWeighted: 0,
        cpuP99UsWeighted: 0,
        cpuWeight: 0,
      };
      acc.workers.set(name, entry);
    }
    return entry;
  };

  for (const script of inventory.workers) ensureWorker(script.name);

  for (const row of input.workers ?? []) {
    const name = row.scriptName || "(unknown)";
    const entry = ensureWorker(name);
    const requests = finiteNumber(row.requests);
    const weight = requests > 0 ? requests : 1;
    entry.requests += requests;
    entry.errors += finiteNumber(row.errors);
    entry.subrequests += finiteNumber(row.subrequests);
    entry.cpuP50UsWeighted += finiteNumber(row.cpuP50Us) * weight;
    entry.cpuP99UsWeighted += finiteNumber(row.cpuP99Us) * weight;
    entry.cpuWeight += weight;
  }

  const ensureDo = (namespaceId: string): DoAccumulator => {
    let entry = acc.doObjects.get(namespaceId);
    if (!entry) {
      entry = { requests: 0, errors: 0, activeTimeUs: 0, rowsRead: 0, rowsWritten: 0 };
      acc.doObjects.set(namespaceId, entry);
    }
    return entry;
  };

  for (const namespace of inventory.doNamespaces) ensureDo(namespace.id);

  for (const row of input.durableObjectInvocations ?? []) {
    const namespaceId = row.namespaceId || "(unknown)";
    const entry = ensureDo(namespaceId);
    entry.requests += finiteNumber(row.requests);
    entry.errors += finiteNumber(row.errors);
  }

  for (const row of input.durableObjectPeriodic ?? []) {
    const namespaceId = row.namespaceId || "(unknown)";
    const entry = ensureDo(namespaceId);
    entry.activeTimeUs += finiteNumber(row.activeTimeUs);
    entry.rowsRead += finiteNumber(row.rowsRead);
    entry.rowsWritten += finiteNumber(row.rowsWritten);
  }

  for (const row of input.r2Operations ?? []) {
    const actionType = row.actionType || "(unknown)";
    acc.r2ByAction.set(
      actionType,
      (acc.r2ByAction.get(actionType) ?? 0) + finiteNumber(row.requests),
    );
  }

  const workers: WorkerScriptReport[] = Array.from(acc.workers.entries())
    .map(([scriptName, entry]) => {
      const requestsPerDay = entry.requests / days;
      const cpuP50Ms = microsecondsToMilliseconds(
        entry.cpuWeight > 0 ? entry.cpuP50UsWeighted / entry.cpuWeight : 0,
      );
      const cpuP99Ms = microsecondsToMilliseconds(
        entry.cpuWeight > 0 ? entry.cpuP99UsWeighted / entry.cpuWeight : 0,
      );
      return {
        scriptName,
        requests: entry.requests,
        errors: entry.errors,
        subrequests: entry.subrequests,
        cpuP50Ms,
        cpuP99Ms,
        requestsPerDay,
        requestsUtilizationPct: utilizationPct(
          requestsPerDay,
          FREE_TIER_LIMITS.workersRequestsPerDay,
        ),
        cpuP50UtilizationPct: utilizationPct(cpuP50Ms, FREE_TIER_LIMITS.workersCpuMsPerInvocation),
        cpuP99UtilizationPct: utilizationPct(cpuP99Ms, FREE_TIER_LIMITS.workersCpuMsPerInvocation),
        errorRatePct: ratio(entry.errors, entry.requests) * 100,
      };
    })
    .sort((a, b) => compareStrings(a.scriptName, b.scriptName));

  const namespaceNames = new Map(inventory.doNamespaces.map((item) => [item.id, item]));

  const durableObjects: DoNamespaceReport[] = Array.from(acc.doObjects.entries())
    .map(([namespaceId, entry]) => {
      const info = namespaceNames.get(namespaceId);
      const activeGbSeconds = activeTimeMicrosecondsToGbSeconds(entry.activeTimeUs);
      const requestsPerDay = entry.requests / days;
      const activeGbSecondsPerDay = activeGbSeconds / days;
      const rowsReadPerDay = entry.rowsRead / days;
      const rowsWrittenPerDay = entry.rowsWritten / days;
      return {
        namespaceId,
        namespaceName: info?.name ?? namespaceId,
        ...(info?.className ? { className: info.className } : {}),
        requests: entry.requests,
        errors: entry.errors,
        activeTimeUs: entry.activeTimeUs,
        activeGbSeconds,
        sqliteRowsRead: entry.rowsRead,
        sqliteRowsWritten: entry.rowsWritten,
        requestsPerDay,
        activeGbSecondsPerDay,
        sqliteRowsReadPerDay: rowsReadPerDay,
        sqliteRowsWrittenPerDay: rowsWrittenPerDay,
        rowsReadPerRequest: ratio(entry.rowsRead, entry.requests),
        rowsWrittenPerRequest: ratio(entry.rowsWritten, entry.requests),
        requestsUtilizationPct: utilizationPct(requestsPerDay, FREE_TIER_LIMITS.doRequestsPerDay),
        durationUtilizationPct: utilizationPct(
          activeGbSecondsPerDay,
          FREE_TIER_LIMITS.doDurationGbSecondsPerDay,
        ),
        sqliteRowsReadUtilizationPct: utilizationPct(
          rowsReadPerDay,
          FREE_TIER_LIMITS.doSqliteRowsReadPerDay,
        ),
        sqliteRowsWrittenUtilizationPct: utilizationPct(
          rowsWrittenPerDay,
          FREE_TIER_LIMITS.doSqliteRowsWrittenPerDay,
        ),
        errorRatePct: ratio(entry.errors, entry.requests) * 100,
      };
    })
    .sort(
      (a, b) =>
        compareStrings(a.namespaceName, b.namespaceName) ||
        compareStrings(a.namespaceId, b.namespaceId),
    );

  let classAOps = 0;
  let classBOps = 0;
  let freeOps = 0;
  let otherOps = 0;
  const byAction: R2ActionReport[] = Array.from(acc.r2ByAction.entries())
    .map(([actionType, requests]) => {
      const operationClass = classifyR2Action(actionType);
      if (operationClass === "classA") classAOps += requests;
      else if (operationClass === "classB") classBOps += requests;
      else if (operationClass === "free") freeOps += requests;
      else otherOps += requests;
      return { actionType, requests, operationClass };
    })
    .sort((a, b) => compareStrings(a.actionType, b.actionType));

  const classAPerDay = classAOps / days;
  const classBPerDay = classBOps / days;
  const classAEstimatedMonthlyOps = classAPerDay * FREE_TIER_LIMITS.r2DaysPerMonth;
  const classBEstimatedMonthlyOps = classBPerDay * FREE_TIER_LIMITS.r2DaysPerMonth;
  const r2: R2Report = {
    classAOps,
    classBOps,
    freeOps,
    otherOps,
    classAPerDay,
    classBPerDay,
    classAEstimatedMonthlyOps,
    classBEstimatedMonthlyOps,
    classAUtilizationPct: utilizationPct(
      classAEstimatedMonthlyOps,
      FREE_TIER_LIMITS.r2ClassAOpsPerMonth,
    ),
    classBUtilizationPct: utilizationPct(
      classBEstimatedMonthlyOps,
      FREE_TIER_LIMITS.r2ClassBOpsPerMonth,
    ),
    byAction,
  };

  const workersRequests = workers.reduce((sum, item) => sum + item.requests, 0);
  const workersRequestsPerDay = workersRequests / days;
  const workerErrors = workers.reduce((sum, item) => sum + item.errors, 0);
  const workerSubrequests = workers.reduce((sum, item) => sum + item.subrequests, 0);
  const workerMaxCpuP50Ms = workers.reduce((max, item) => Math.max(max, item.cpuP50Ms), 0);
  const workerMaxCpuP99Ms = workers.reduce((max, item) => Math.max(max, item.cpuP99Ms), 0);

  const doRequests = durableObjects.reduce((sum, item) => sum + item.requests, 0);
  const doRequestsPerDay = doRequests / days;
  const doErrors = durableObjects.reduce((sum, item) => sum + item.errors, 0);
  const doActiveGbSeconds = durableObjects.reduce((sum, item) => sum + item.activeGbSeconds, 0);
  const doActiveGbSecondsPerDay = doActiveGbSeconds / days;
  const doSqliteRowsRead = durableObjects.reduce((sum, item) => sum + item.sqliteRowsRead, 0);
  const doSqliteRowsReadPerDay = doSqliteRowsRead / days;
  const doSqliteRowsWritten = durableObjects.reduce((sum, item) => sum + item.sqliteRowsWritten, 0);
  const doSqliteRowsWrittenPerDay = doSqliteRowsWritten / days;

  const totals: FreeTierTotals = {
    workersRequests,
    workersRequestsPerDay,
    workersRequestsUtilizationPct: utilizationPct(
      workersRequestsPerDay,
      FREE_TIER_LIMITS.workersRequestsPerDay,
    ),
    workerErrors,
    workerSubrequests,
    workerMaxCpuP50Ms,
    workerMaxCpuP99Ms,
    workerMaxCpuP99UtilizationPct: utilizationPct(
      workerMaxCpuP99Ms,
      FREE_TIER_LIMITS.workersCpuMsPerInvocation,
    ),
    doRequests,
    doRequestsPerDay,
    doRequestsUtilizationPct: utilizationPct(doRequestsPerDay, FREE_TIER_LIMITS.doRequestsPerDay),
    doErrors,
    doActiveGbSeconds,
    doActiveGbSecondsPerDay,
    doDurationUtilizationPct: utilizationPct(
      doActiveGbSecondsPerDay,
      FREE_TIER_LIMITS.doDurationGbSecondsPerDay,
    ),
    doSqliteRowsRead,
    doSqliteRowsReadPerDay,
    doSqliteRowsReadUtilizationPct: utilizationPct(
      doSqliteRowsReadPerDay,
      FREE_TIER_LIMITS.doSqliteRowsReadPerDay,
    ),
    doSqliteRowsWritten,
    doSqliteRowsWrittenPerDay,
    doSqliteRowsWrittenUtilizationPct: utilizationPct(
      doSqliteRowsWrittenPerDay,
      FREE_TIER_LIMITS.doSqliteRowsWrittenPerDay,
    ),
    doSqliteRowsReadPerRequest: ratio(doSqliteRowsRead, doRequests),
    doSqliteRowsWrittenPerRequest: ratio(doSqliteRowsWritten, doRequests),
    r2ClassAMonthlyOps: classAEstimatedMonthlyOps,
    r2ClassAUtilizationPct: r2.classAUtilizationPct,
    r2ClassBMonthlyOps: classBEstimatedMonthlyOps,
    r2ClassBUtilizationPct: r2.classBUtilizationPct,
    totalErrors: workerErrors + doErrors,
  };

  const issues: FreeTierIssue[] = [];

  addIssueIfOverThreshold(
    issues,
    "workers",
    "requests_per_day",
    workersRequestsPerDay,
    FREE_TIER_LIMITS.workersRequestsPerDay,
    totals.workersRequestsUtilizationPct,
    "req/day",
  );
  for (const script of workers) {
    addIssueIfOverThreshold(
      issues,
      `worker:${script.scriptName}`,
      "cpu_p99_ms",
      script.cpuP99Ms,
      FREE_TIER_LIMITS.workersCpuMsPerInvocation,
      script.cpuP99UtilizationPct,
      "ms",
    );
    if (script.cpuP99Ms > FREE_TIER_LIMITS.workersCpuMsPerInvocation) {
      const alreadyCritical = issues.some(
        (issue) =>
          issue.resource === `worker:${script.scriptName}` &&
          issue.metric === "cpu_p99_ms" &&
          issue.severity === "critical",
      );
      if (!alreadyCritical) {
        issues.push({
          resource: `worker:${script.scriptName}`,
          metric: "cpu_p99_ms",
          value: script.cpuP99Ms,
          limit: FREE_TIER_LIMITS.workersCpuMsPerInvocation,
          utilizationPct: script.cpuP99UtilizationPct,
          severity: "critical",
          message: `worker:${script.scriptName} cpu_p99_ms ${formatDecimal(script.cpuP99Ms)} ms exceeds ${FREE_TIER_LIMITS.workersCpuMsPerInvocation} ms Free cap`,
        });
      }
    }
    if (script.errors > 0) {
      issues.push({
        resource: `worker:${script.scriptName}`,
        metric: "errors",
        value: script.errors,
        limit: null,
        utilizationPct: null,
        severity: "critical",
        message: `worker:${script.scriptName} recorded ${script.errors} error(s) in ${input.window}`,
      });
    }
  }

  addIssueIfOverThreshold(
    issues,
    "durable_objects",
    "requests_per_day",
    doRequestsPerDay,
    FREE_TIER_LIMITS.doRequestsPerDay,
    totals.doRequestsUtilizationPct,
    "req/day",
  );
  addIssueIfOverThreshold(
    issues,
    "durable_objects",
    "duration_gb_seconds_per_day",
    doActiveGbSecondsPerDay,
    FREE_TIER_LIMITS.doDurationGbSecondsPerDay,
    totals.doDurationUtilizationPct,
    "GB-s/day",
  );
  addIssueIfOverThreshold(
    issues,
    "durable_objects",
    "sqlite_rows_read_per_day",
    doSqliteRowsReadPerDay,
    FREE_TIER_LIMITS.doSqliteRowsReadPerDay,
    totals.doSqliteRowsReadUtilizationPct,
    "rows/day",
  );
  addIssueIfOverThreshold(
    issues,
    "durable_objects",
    "sqlite_rows_written_per_day",
    doSqliteRowsWrittenPerDay,
    FREE_TIER_LIMITS.doSqliteRowsWrittenPerDay,
    totals.doSqliteRowsWrittenUtilizationPct,
    "rows/day",
  );
  for (const namespace of durableObjects) {
    if (namespace.errors > 0) {
      issues.push({
        resource: `durable_object:${namespace.namespaceName}`,
        metric: "errors",
        value: namespace.errors,
        limit: null,
        utilizationPct: null,
        severity: "critical",
        message: `durable_object:${namespace.namespaceName} recorded ${namespace.errors} error(s) in ${input.window}`,
      });
    }
  }

  addIssueIfOverThreshold(
    issues,
    "r2",
    "class_a_operations_per_month",
    classAEstimatedMonthlyOps,
    FREE_TIER_LIMITS.r2ClassAOpsPerMonth,
    r2.classAUtilizationPct,
    "ops/month",
  );
  addIssueIfOverThreshold(
    issues,
    "r2",
    "class_b_operations_per_month",
    classBEstimatedMonthlyOps,
    FREE_TIER_LIMITS.r2ClassBOpsPerMonth,
    r2.classBUtilizationPct,
    "ops/month",
  );

  return {
    schemaVersion: 1,
    generatedAt: endDate.toISOString(),
    window: input.window,
    windowDays: days,
    range: { start: startDate.toISOString(), end: endDate.toISOString() },
    limits: { ...FREE_TIER_LIMITS },
    inventory,
    workers,
    durableObjects,
    r2,
    totals,
    issues,
    strictPass: issues.length === 0,
  };
}

const WORKER_DIFF_METRICS = [
  "requests",
  "requestsPerDay",
  "errors",
  "subrequests",
  "cpuP50Ms",
  "cpuP99Ms",
  "requestsUtilizationPct",
  "cpuP99UtilizationPct",
] as const;

const DO_DIFF_METRICS = [
  "requests",
  "requestsPerDay",
  "errors",
  "activeGbSeconds",
  "activeGbSecondsPerDay",
  "sqliteRowsRead",
  "sqliteRowsReadPerDay",
  "sqliteRowsWritten",
  "sqliteRowsWrittenPerDay",
  "rowsReadPerRequest",
  "rowsWrittenPerRequest",
  "requestsUtilizationPct",
  "durationUtilizationPct",
  "sqliteRowsReadUtilizationPct",
  "sqliteRowsWrittenUtilizationPct",
] as const;

const TOTAL_DIFF_METRICS = [
  "workersRequests",
  "workersRequestsPerDay",
  "workersRequestsUtilizationPct",
  "workerErrors",
  "workerSubrequests",
  "workerMaxCpuP50Ms",
  "workerMaxCpuP99Ms",
  "doRequests",
  "doRequestsPerDay",
  "doRequestsUtilizationPct",
  "doErrors",
  "doActiveGbSeconds",
  "doActiveGbSecondsPerDay",
  "doDurationUtilizationPct",
  "doSqliteRowsRead",
  "doSqliteRowsReadPerDay",
  "doSqliteRowsReadUtilizationPct",
  "doSqliteRowsWritten",
  "doSqliteRowsWrittenPerDay",
  "doSqliteRowsWrittenUtilizationPct",
  "doSqliteRowsReadPerRequest",
  "doSqliteRowsWrittenPerRequest",
  "r2ClassAMonthlyOps",
  "r2ClassAUtilizationPct",
  "r2ClassBMonthlyOps",
  "r2ClassBUtilizationPct",
  "totalErrors",
] as const;

function metricDelta(before: number, after: number): MetricDelta {
  const delta = after - before;
  return {
    before,
    after,
    delta,
    deltaPct: before !== 0 ? (delta / Math.abs(before)) * 100 : null,
  };
}

function buildMetricsDelta(
  before: Record<string, number>,
  after: Record<string, number>,
  keys: readonly string[],
): Record<string, MetricDelta> {
  const out: Record<string, MetricDelta> = {};
  for (const key of keys) {
    out[key] = metricDelta(before[key] ?? 0, after[key] ?? 0);
  }
  return out;
}

function entityStatus(
  metrics: Record<string, MetricDelta>,
  presentBefore: boolean,
  presentAfter: boolean,
): EntityDelta["status"] {
  if (!presentBefore && presentAfter) return "added";
  if (presentBefore && !presentAfter) return "removed";
  return Object.values(metrics).some((metric) => metric.delta !== 0) ? "changed" : "unchanged";
}

/**
 * Exact before/after diff for every script and Durable Object namespace, plus R2 and account totals.
 * Entities present in only one snapshot are included with zeroes on the missing side.
 */
export function diffSnapshots(baseline: FreeTierSnapshot, current: FreeTierSnapshot): SnapshotDiff {
  const workerMetrics = (snapshot: FreeTierSnapshot, name: string): Record<string, number> => {
    const item = snapshot.workers.find((worker) => worker.scriptName === name);
    if (!item) return {};
    const out: Record<string, number> = {};
    for (const key of WORKER_DIFF_METRICS) {
      const value = item[key];
      out[key] = typeof value === "number" && Number.isFinite(value) ? value : 0;
    }
    return out;
  };

  const workerNames = Array.from(
    new Set([
      ...baseline.workers.map((worker) => worker.scriptName),
      ...current.workers.map((worker) => worker.scriptName),
    ]),
  ).sort(compareStrings);

  const workers: EntityDelta[] = workerNames.map((name) => {
    const presentBefore = baseline.workers.some((worker) => worker.scriptName === name);
    const presentAfter = current.workers.some((worker) => worker.scriptName === name);
    const metrics = buildMetricsDelta(
      workerMetrics(baseline, name),
      workerMetrics(current, name),
      WORKER_DIFF_METRICS,
    );
    return {
      key: name,
      name,
      status: entityStatus(metrics, presentBefore, presentAfter),
      metrics,
    };
  });

  const doKey = (item: { namespaceId: string; namespaceName: string }): string =>
    item.namespaceId || item.namespaceName;

  const doMetrics = (snapshot: FreeTierSnapshot, key: string): Record<string, number> => {
    const item = snapshot.durableObjects.find((namespace) => doKey(namespace) === key);
    if (!item) return {};
    const out: Record<string, number> = {};
    for (const metric of DO_DIFF_METRICS) {
      const value = item[metric];
      out[metric] = typeof value === "number" && Number.isFinite(value) ? value : 0;
    }
    return out;
  };

  const doKeys = Array.from(
    new Set([...baseline.durableObjects.map(doKey), ...current.durableObjects.map(doKey)]),
  ).sort((a, b) => {
    const nameA =
      baseline.durableObjects.find((item) => doKey(item) === a)?.namespaceName ??
      current.durableObjects.find((item) => doKey(item) === a)?.namespaceName ??
      a;
    const nameB =
      baseline.durableObjects.find((item) => doKey(item) === b)?.namespaceName ??
      current.durableObjects.find((item) => doKey(item) === b)?.namespaceName ??
      b;
    return compareStrings(nameA, nameB) || compareStrings(a, b);
  });

  const durableObjects: EntityDelta[] = doKeys.map((key) => {
    const before = baseline.durableObjects.find((item) => doKey(item) === key);
    const after = current.durableObjects.find((item) => doKey(item) === key);
    const metrics = buildMetricsDelta(
      doMetrics(baseline, key),
      doMetrics(current, key),
      DO_DIFF_METRICS,
    );
    return {
      key,
      name: after?.namespaceName ?? before?.namespaceName ?? key,
      status: entityStatus(metrics, Boolean(before), Boolean(after)),
      metrics,
    };
  });

  const r2Before: Record<string, number> = {
    classAOps: baseline.r2.classAOps,
    classBOps: baseline.r2.classBOps,
    freeOps: baseline.r2.freeOps,
    otherOps: baseline.r2.otherOps,
    classAPerDay: baseline.r2.classAPerDay,
    classBPerDay: baseline.r2.classBPerDay,
    classAEstimatedMonthlyOps: baseline.r2.classAEstimatedMonthlyOps,
    classBEstimatedMonthlyOps: baseline.r2.classBEstimatedMonthlyOps,
    classAUtilizationPct: baseline.r2.classAUtilizationPct,
    classBUtilizationPct: baseline.r2.classBUtilizationPct,
  };
  const r2After: Record<string, number> = {
    classAOps: current.r2.classAOps,
    classBOps: current.r2.classBOps,
    freeOps: current.r2.freeOps,
    otherOps: current.r2.otherOps,
    classAPerDay: current.r2.classAPerDay,
    classBPerDay: current.r2.classBPerDay,
    classAEstimatedMonthlyOps: current.r2.classAEstimatedMonthlyOps,
    classBEstimatedMonthlyOps: current.r2.classBEstimatedMonthlyOps,
    classAUtilizationPct: current.r2.classAUtilizationPct,
    classBUtilizationPct: current.r2.classBUtilizationPct,
  };

  const totalsBefore: Record<string, number> = {};
  const totalsAfter: Record<string, number> = {};
  for (const key of TOTAL_DIFF_METRICS) {
    totalsBefore[key] = baseline.totals[key] ?? 0;
    totalsAfter[key] = current.totals[key] ?? 0;
  }

  return {
    baseline: {
      generatedAt: baseline.generatedAt,
      window: baseline.window,
      windowDays: baseline.windowDays,
      range: baseline.range,
    },
    current: {
      generatedAt: current.generatedAt,
      window: current.window,
      windowDays: current.windowDays,
      range: current.range,
    },
    windowsMatch: baseline.window === current.window,
    workers,
    durableObjects,
    r2: buildMetricsDelta(r2Before, r2After, Object.keys(r2Before)),
    totals: buildMetricsDelta(totalsBefore, totalsAfter, TOTAL_DIFF_METRICS),
  };
}

function formatDecimal(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return "n/a";
  const fixed = value.toFixed(digits);
  const [integerPart = "0", fractionalPart] = fixed.split(".");
  const sign = integerPart.startsWith("-") ? "-" : "";
  const unsigned = sign ? integerPart.slice(1) : integerPart;
  const grouped = unsigned.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fractionalPart ? `${sign}${grouped}.${fractionalPart}` : `${sign}${grouped}`;
}

function formatInteger(value: number): string {
  return formatDecimal(value, 0);
}

function padCell(value: string, width: number): string {
  return value.length >= width ? value : `${value}${" ".repeat(width - value.length)}`;
}

function padLeft(value: string, width: number): string {
  return value.length >= width ? value : `${" ".repeat(width - value.length)}${value}`;
}

function tableRow(cells: string[], widths: number[], aligns: Array<"left" | "right">): string {
  return cells
    .map((cell, index) => {
      const width = widths[index] ?? cell.length;
      return aligns[index] === "right" ? padLeft(cell, width) : padCell(cell, width);
    })
    .join("  ")
    .trimEnd();
}

function tableBorder(widths: number[]): string {
  return widths.map((width) => "-".repeat(width)).join("  ");
}

export function formatReportTable(snapshot: FreeTierSnapshot): string {
  const lines: string[] = [];
  lines.push(
    `Cloudflare Free-tier telemetry (${snapshot.window} = ${snapshot.windowDays} day${snapshot.windowDays === 1 ? "" : "s"}, ${snapshot.range.start} -> ${snapshot.range.end}, generated ${snapshot.generatedAt})`,
  );
  lines.push(
    `Free caps: Workers ${formatInteger(FREE_TIER_LIMITS.workersRequestsPerDay)} req/day + ${FREE_TIER_LIMITS.workersCpuMsPerInvocation} ms CPU/invocation | DO ${formatInteger(FREE_TIER_LIMITS.doRequestsPerDay)} req/day, ${formatInteger(FREE_TIER_LIMITS.doDurationGbSecondsPerDay)} GB-s/day, ${formatInteger(FREE_TIER_LIMITS.doSqliteRowsReadPerDay)} rows read/day, ${formatInteger(FREE_TIER_LIMITS.doSqliteRowsWrittenPerDay)} rows written/day | R2 ${formatInteger(FREE_TIER_LIMITS.r2ClassAOpsPerMonth)} Class A/mo, ${formatInteger(FREE_TIER_LIMITS.r2ClassBOpsPerMonth)} Class B/mo`,
  );
  lines.push("");

  lines.push(
    `Workers total: ${formatDecimal(snapshot.totals.workersRequestsPerDay)} req/day (${formatDecimal(snapshot.totals.workersRequestsUtilizationPct)}% of cap), errors: ${formatInteger(snapshot.totals.workerErrors)}, subrequests: ${formatInteger(snapshot.totals.workerSubrequests)}, max CPU p50/p99: ${formatDecimal(snapshot.totals.workerMaxCpuP50Ms)}/${formatDecimal(snapshot.totals.workerMaxCpuP99Ms)} ms`,
  );
  const workerHeaders = [
    "Script",
    "Requests",
    "Req/day",
    "Util%",
    "Errors",
    "CPU p50 ms",
    "CPU p99 ms",
  ];
  const workerWidths = workerHeaders.map((header) => header.length);
  const workerAligns: Array<"left" | "right"> = [
    "left",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
  ];
  const workerRows = snapshot.workers.map((worker) => [
    worker.scriptName,
    formatInteger(worker.requests),
    formatDecimal(worker.requestsPerDay),
    formatDecimal(worker.requestsUtilizationPct),
    formatInteger(worker.errors),
    formatDecimal(worker.cpuP50Ms),
    formatDecimal(worker.cpuP99Ms),
  ]);
  for (const row of workerRows) {
    row.forEach((cell, index) => {
      workerWidths[index] = Math.max(workerWidths[index] ?? 0, cell.length);
    });
  }
  lines.push(tableRow(workerHeaders, workerWidths, workerAligns));
  lines.push(tableBorder(workerWidths));
  if (workerRows.length === 0) {
    lines.push("(no worker scripts found)");
  } else {
    for (const row of workerRows) lines.push(tableRow(row, workerWidths, workerAligns));
  }
  lines.push("");

  lines.push(
    `Durable Objects total: ${formatDecimal(snapshot.totals.doRequestsPerDay)} req/day (${formatDecimal(snapshot.totals.doRequestsUtilizationPct)}% of cap), errors: ${formatInteger(snapshot.totals.doErrors)}, active: ${formatDecimal(snapshot.totals.doActiveGbSecondsPerDay)} GB-s/day (${formatDecimal(snapshot.totals.doDurationUtilizationPct)}%), rows read: ${formatDecimal(snapshot.totals.doSqliteRowsReadPerDay)}/day (${formatDecimal(snapshot.totals.doSqliteRowsReadUtilizationPct)}%), rows written: ${formatDecimal(snapshot.totals.doSqliteRowsWrittenPerDay)}/day (${formatDecimal(snapshot.totals.doSqliteRowsWrittenUtilizationPct)}%)`,
  );
  const doHeaders = [
    "DO namespace",
    "ID",
    "Req/day",
    "Util%",
    "GB-s/day",
    "Util%",
    "Read/day",
    "Util%",
    "Write/day",
    "Util%",
    "Read/req",
    "Write/req",
  ];
  const doWidths = doHeaders.map((header) => header.length);
  const doAligns: Array<"left" | "right"> = [
    "left",
    "left",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
    "right",
  ];
  const doRows = snapshot.durableObjects.map((namespace) => [
    namespace.namespaceName,
    namespace.namespaceId,
    formatDecimal(namespace.requestsPerDay),
    formatDecimal(namespace.requestsUtilizationPct),
    formatDecimal(namespace.activeGbSecondsPerDay),
    formatDecimal(namespace.durationUtilizationPct),
    formatDecimal(namespace.sqliteRowsReadPerDay, 0),
    formatDecimal(namespace.sqliteRowsReadUtilizationPct),
    formatDecimal(namespace.sqliteRowsWrittenPerDay, 0),
    formatDecimal(namespace.sqliteRowsWrittenUtilizationPct),
    formatDecimal(namespace.rowsReadPerRequest, 3),
    formatDecimal(namespace.rowsWrittenPerRequest, 3),
  ]);
  for (const row of doRows) {
    row.forEach((cell, index) => {
      doWidths[index] = Math.max(doWidths[index] ?? 0, cell.length);
    });
  }
  lines.push(tableRow(doHeaders, doWidths, doAligns));
  lines.push(tableBorder(doWidths));
  if (doRows.length === 0) {
    lines.push("(no Durable Object namespaces found)");
  } else {
    for (const row of doRows) lines.push(tableRow(row, doWidths, doAligns));
  }
  lines.push("");

  lines.push(
    `R2 operations: Class A ${formatInteger(snapshot.r2.classAOps)} in window (${formatDecimal(snapshot.r2.classAPerDay)}/day, est. ${formatInteger(snapshot.r2.classAEstimatedMonthlyOps)}/mo = ${formatDecimal(snapshot.r2.classAUtilizationPct)}%), Class B ${formatInteger(snapshot.r2.classBOps)} in window (${formatDecimal(snapshot.r2.classBPerDay)}/day, est. ${formatInteger(snapshot.r2.classBEstimatedMonthlyOps)}/mo = ${formatDecimal(snapshot.r2.classBUtilizationPct)}%), free ${formatInteger(snapshot.r2.freeOps)}, other ${formatInteger(snapshot.r2.otherOps)}`,
  );
  if (snapshot.r2.byAction.length > 0) {
    const actionHeaders = ["R2 action", "Class", "Requests"];
    const actionWidths = actionHeaders.map((header) => header.length);
    const actionAligns: Array<"left" | "right"> = ["left", "left", "right"];
    const actionRows = snapshot.r2.byAction.map((action) => [
      action.actionType,
      action.operationClass,
      formatInteger(action.requests),
    ]);
    for (const row of actionRows) {
      row.forEach((cell, index) => {
        actionWidths[index] = Math.max(actionWidths[index] ?? 0, cell.length);
      });
    }
    lines.push(tableRow(actionHeaders, actionWidths, actionAligns));
    lines.push(tableBorder(actionWidths));
    for (const row of actionRows) lines.push(tableRow(row, actionWidths, actionAligns));
  }
  lines.push("");

  lines.push(
    `Inventory: ${snapshot.inventory.workers.length} Worker script(s), ${snapshot.inventory.doNamespaces.length} DO namespace(s), ${snapshot.inventory.r2Buckets.length} R2 bucket(s), ${snapshot.inventory.d1Databases.length} D1 database(s), ${snapshot.inventory.kvNamespaces.length} KV namespace(s), ${snapshot.inventory.workflows.length} Workflow(s)`,
  );
  if (snapshot.inventory.r2Buckets.length > 0) {
    lines.push(
      `R2 buckets: ${snapshot.inventory.r2Buckets.map((bucket) => bucket.name).join(", ")}`,
    );
  }
  if (snapshot.inventory.d1Databases.length > 0) {
    lines.push(`D1 databases: ${snapshot.inventory.d1Databases.map((db) => db.name).join(", ")}`);
  }
  if (snapshot.inventory.kvNamespaces.length > 0) {
    lines.push(`KV namespaces: ${snapshot.inventory.kvNamespaces.map((kv) => kv.name).join(", ")}`);
  }
  if (snapshot.inventory.workflows.length > 0) {
    lines.push(
      `Workflows: ${snapshot.inventory.workflows.map((workflow) => workflow.name).join(", ")}`,
    );
  }
  lines.push("");

  if (snapshot.issues.length === 0) {
    lines.push("Issues: none");
  } else {
    lines.push(`Issues (${snapshot.issues.length}):`);
    for (const issue of snapshot.issues) {
      lines.push(`  [${issue.severity}] ${issue.message}`);
    }
  }
  lines.push(`Verdict: ${snapshot.strictPass ? "PASS" : "FAIL"} (strict)`);
  return lines.join("\n");
}

function formatMetricDeltaLine(name: string, metric: MetricDelta): string {
  const pct =
    metric.deltaPct === null
      ? "n/a"
      : `${metric.deltaPct >= 0 ? "+" : ""}${formatDecimal(metric.deltaPct)}%`;
  const sign = metric.delta >= 0 ? "+" : "";
  return `    ${padCell(name, 28)} ${padLeft(formatDecimal(metric.before, 4), 14)} -> ${padLeft(formatDecimal(metric.after, 4), 14)}  delta ${padLeft(`${sign}${formatDecimal(metric.delta, 4)}`, 14)} (${pct})`;
}

export function formatDiffTable(diff: SnapshotDiff): string {
  const lines: string[] = [];
  lines.push(
    `Before/after comparison: baseline ${diff.baseline.window} (${diff.baseline.generatedAt}) -> current ${diff.current.window} (${diff.current.generatedAt})`,
  );
  if (!diff.windowsMatch) {
    lines.push(
      `WARNING: windows differ (baseline ${diff.baseline.windowDays}d vs current ${diff.current.windowDays}d); per-day metrics are normalized, raw window totals are not directly comparable.`,
    );
  }
  lines.push("");
  lines.push(`Workers (${diff.workers.length} script${diff.workers.length === 1 ? "" : "s"}):`);
  if (diff.workers.length === 0) lines.push("  (none)");
  for (const worker of diff.workers) {
    lines.push(`  ${worker.name} [${worker.status}]`);
    for (const [metricName, metric] of Object.entries(worker.metrics)) {
      lines.push(formatMetricDeltaLine(metricName, metric));
    }
  }
  lines.push("");
  lines.push(
    `Durable Objects (${diff.durableObjects.length} namespace${diff.durableObjects.length === 1 ? "" : "s"}):`,
  );
  if (diff.durableObjects.length === 0) lines.push("  (none)");
  for (const namespace of diff.durableObjects) {
    lines.push(`  ${namespace.name} (${namespace.key}) [${namespace.status}]`);
    for (const [metricName, metric] of Object.entries(namespace.metrics)) {
      lines.push(formatMetricDeltaLine(metricName, metric));
    }
  }
  lines.push("");
  lines.push("R2:");
  for (const [metricName, metric] of Object.entries(diff.r2)) {
    lines.push(formatMetricDeltaLine(metricName, metric));
  }
  lines.push("");
  lines.push("Account totals:");
  for (const [metricName, metric] of Object.entries(diff.totals)) {
    lines.push(formatMetricDeltaLine(metricName, metric));
  }
  return lines.join("\n");
}

export function resolveCredentials(options: CredentialOptions = {}): Credentials {
  const env = options.env ?? process.env;
  const tokenFile = options.tokenFile?.trim() || env.CLOUDFLARE_API_TOKEN_FILE?.trim();
  let token = env.CLOUDFLARE_API_TOKEN?.trim();

  if (!token && tokenFile) {
    try {
      token = readFileSync(tokenFile, "utf8").trim();
    } catch {
      throw new CredentialError(`Cannot read Cloudflare API token file: ${tokenFile}`);
    }
    if (!token) {
      throw new CredentialError(`Cloudflare API token file is empty: ${tokenFile}`);
    }
  }
  if (!token) {
    throw new CredentialError(
      "Missing Cloudflare API token: set CLOUDFLARE_API_TOKEN or CLOUDFLARE_API_TOKEN_FILE (or pass --token-file)",
    );
  }

  const accountId = options.accountId?.trim() || env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (!accountId) {
    throw new CredentialError(
      "Missing Cloudflare account ID: set CLOUDFLARE_ACCOUNT_ID or pass --account-id",
    );
  }
  return { token, accountId };
}

export function parseCliArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    window: "24h",
    json: false,
    strict: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const rawArg = argv[index] ?? "";
    let flag = rawArg;
    let inlineValue: string | undefined;
    const equalsIndex = rawArg.indexOf("=");
    if (rawArg.startsWith("--") && equalsIndex > 0) {
      flag = rawArg.slice(0, equalsIndex);
      inlineValue = rawArg.slice(equalsIndex + 1);
    }
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`Missing value for ${flag}`);
      index += 1;
      return next;
    };

    if (flag === "--window") {
      const value = takeValue();
      if (!isVerifyWindow(value))
        throw new Error(`Invalid --window "${value}"; expected 24h or 7d`);
      options.window = value;
    } else if (flag === "--json") {
      options.json = true;
    } else if (flag === "--strict") {
      options.strict = true;
    } else if (flag === "--help" || flag === "-h") {
      options.help = true;
    } else if (flag === "--save") {
      options.savePath = takeValue();
    } else if (flag === "--compare") {
      options.comparePath = takeValue();
    } else if (flag === "--account-id") {
      options.accountId = takeValue();
    } else if (flag === "--token-file") {
      options.tokenFile = takeValue();
    } else {
      throw new Error(`Unknown argument: ${rawArg}`);
    }
  }
  return options;
}

export function extractSnapshot(value: unknown): FreeTierSnapshot {
  if (isRecord(value) && isRecord(value.snapshot)) {
    return extractSnapshot(value.snapshot);
  }
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    !Array.isArray(value.workers) ||
    !Array.isArray(value.durableObjects) ||
    !isRecord(value.r2) ||
    !isRecord(value.totals) ||
    !isRecord(value.inventory)
  ) {
    throw new Error(
      "Invalid snapshot JSON: expected a cf-free-verify snapshot with schemaVersion 1",
    );
  }
  return value as unknown as FreeTierSnapshot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  token: string,
  init: RequestInit = {},
): Promise<unknown> {
  const response = await fetchImpl(url, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...init.headers,
    },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const detail = extractApiErrors(parsed) || text.slice(0, 500) || response.statusText;
    throw new Error(`Cloudflare API HTTP ${response.status}: ${detail}`);
  }
  if (isRecord(parsed) && parsed.success === false) {
    const detail = extractApiErrors(parsed) || "unknown API error";
    throw new Error(`Cloudflare API error: ${detail}`);
  }
  if (isRecord(parsed) && "result" in parsed) return parsed.result;
  return parsed;
}

function extractApiErrors(parsed: unknown): string {
  if (!isRecord(parsed)) return "";
  if (!Array.isArray(parsed.errors)) return "";
  return parsed.errors
    .map((error) => {
      if (isRecord(error)) {
        const code = typeof error.code === "number" ? error.code : undefined;
        const message = typeof error.message === "string" ? error.message : "";
        return `${code ? `[${code}] ` : ""}${message}`.trim();
      }
      return typeof error === "string" ? error : "";
    })
    .filter((message) => message.length > 0)
    .join("; ");
}

async function fetchGraphql(
  fetchImpl: typeof fetch,
  token: string,
  query: string,
  variables: Record<string, string>,
): Promise<unknown> {
  const response = await fetchImpl("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const detail = extractApiErrors(parsed) || text.slice(0, 500) || response.statusText;
    throw new Error(`Cloudflare GraphQL HTTP ${response.status}: ${detail}`);
  }
  if (isRecord(parsed) && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    const detail = extractApiErrors(parsed) || "unknown GraphQL error";
    throw new Error(`Cloudflare GraphQL error: ${detail}`);
  }
  if (!isRecord(parsed)) throw new Error("Cloudflare GraphQL returned a non-object response");
  return parsed.data;
}

function gqlRows(data: unknown, field: string): Array<Record<string, unknown>> {
  if (!isRecord(data) || !isRecord(data.viewer) || !Array.isArray(data.viewer.accounts)) return [];
  const firstAccount = data.viewer.accounts[0];
  if (!isRecord(firstAccount)) return [];
  const rows = firstAccount[field];
  if (!Array.isArray(rows)) return [];
  return rows.filter(isRecord);
}

function recordField(
  record: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> {
  if (!record) return {};
  const value = record[key];
  return isRecord(value) ? value : {};
}

function numberField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function listResult(value: unknown, keys: string[]): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value.filter(isRecord);
  if (isRecord(value)) {
    for (const key of keys) {
      const nested = value[key];
      if (Array.isArray(nested)) return nested.filter(isRecord);
    }
  }
  return [];
}

export interface CollectLiveOptions {
  credentials: Credentials;
  window: VerifyWindow;
  now?: Date;
  fetchImpl?: typeof fetch;
}

const WORKERS_QUERY = `query CfFreeVerifyWorkers($accountTag: string!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workersInvocationsAdaptive(
        limit: 10000
        filter: { datetime_geq: $start, datetime_leq: $end }
      ) {
        sum { requests errors subrequests }
        quantiles { cpuTimeP50 cpuTimeP99 }
        dimensions { scriptName status }
      }
    }
  }
}`;

const DO_INVOCATIONS_QUERY = `query CfFreeVerifyDoInvocations($accountTag: string!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      durableObjectsInvocationsAdaptiveGroups(
        limit: 10000
        filter: { datetime_geq: $start, datetime_leq: $end }
      ) {
        sum { requests errors }
        dimensions { namespaceId }
      }
    }
  }
}`;

const DO_PERIODIC_QUERY = `query CfFreeVerifyDoPeriodic($accountTag: string!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      durableObjectsPeriodicGroups(
        limit: 10000
        filter: { datetime_geq: $start, datetime_leq: $end }
      ) {
        sum { activeTime rowsRead rowsWritten }
        dimensions { namespaceId }
      }
    }
  }
}`;

const R2_OPERATIONS_QUERY = `query CfFreeVerifyR2Operations($accountTag: string!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      r2OperationsAdaptiveGroups(
        limit: 10000
        filter: { datetime_geq: $start, datetime_leq: $end }
      ) {
        sum { requests }
        dimensions { actionType }
      }
    }
  }
}`;

export async function collectLiveSnapshot(options: CollectLiveOptions): Promise<FreeTierSnapshot> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const { token, accountId } = options.credentials;
  const days = windowDays(options.window);
  const endDate = options.now ?? new Date();
  const startDate = new Date(endDate.getTime() - days * 24 * 60 * 60 * 1000);
  const start = startDate.toISOString();
  const end = endDate.toISOString();
  const accountPath = `/accounts/${encodeURIComponent(accountId)}`;

  const [
    workersRest,
    doNamespacesRest,
    r2BucketsRest,
    d1Rest,
    kvRest,
    workflowsRest,
    workersGql,
    doInvocationsGql,
    doPeriodicGql,
    r2Gql,
  ] = await Promise.all([
    fetchJson(
      fetchImpl,
      `https://api.cloudflare.com/client/v4${accountPath}/workers/scripts`,
      token,
    ),
    fetchJson(
      fetchImpl,
      `https://api.cloudflare.com/client/v4${accountPath}/workers/durable_objects/namespaces`,
      token,
    ),
    fetchJson(fetchImpl, `https://api.cloudflare.com/client/v4${accountPath}/r2/buckets`, token),
    fetchJson(fetchImpl, `https://api.cloudflare.com/client/v4${accountPath}/d1/database`, token),
    fetchJson(
      fetchImpl,
      `https://api.cloudflare.com/client/v4${accountPath}/storage/kv/namespaces`,
      token,
    ),
    fetchJson(fetchImpl, `https://api.cloudflare.com/client/v4${accountPath}/workflows`, token),
    fetchGraphql(fetchImpl, token, WORKERS_QUERY, { accountTag: accountId, start, end }),
    fetchGraphql(fetchImpl, token, DO_INVOCATIONS_QUERY, { accountTag: accountId, start, end }),
    fetchGraphql(fetchImpl, token, DO_PERIODIC_QUERY, { accountTag: accountId, start, end }),
    fetchGraphql(fetchImpl, token, R2_OPERATIONS_QUERY, { accountTag: accountId, start, end }),
  ]);

  const workersInventory: WorkerInventoryInput[] = listResult(workersRest, ["scripts"]).map(
    (row) => {
      const name = stringField(row, "name", "id") ?? "(unnamed)";
      return { name };
    },
  );

  const doNamespacesInventory: DoNamespaceInventoryInput[] = listResult(doNamespacesRest, [
    "namespaces",
  ]).map((row) => {
    const id = stringField(row, "id", "uuid", "name") ?? "(unknown)";
    const name = stringField(row, "name", "class_name", "className") ?? id;
    const className = stringField(row, "class_name", "className");
    return {
      id,
      name,
      ...(className ? { className } : {}),
    };
  });

  const r2BucketsInventory: NamedInventoryInput[] = listResult(r2BucketsRest, ["buckets"]).map(
    (row) => ({ name: stringField(row, "name") ?? "(unnamed)" }),
  );
  const d1Inventory: NamedInventoryInput[] = listResult(d1Rest, ["databases"]).map((row) => {
    const id = stringField(row, "uuid", "id");
    const name = stringField(row, "name", "uuid", "id") ?? "(unnamed)";
    return id ? { name, id } : { name };
  });
  const kvInventory: NamedInventoryInput[] = listResult(kvRest, ["namespaces"]).map((row) => {
    const id = stringField(row, "id");
    const name = stringField(row, "title", "name", "id") ?? "(unnamed)";
    return id ? { name, id } : { name };
  });
  const workflowsInventory: NamedInventoryInput[] = listResult(workflowsRest, ["workflows"]).map(
    (row) => {
      const id = stringField(row, "id", "uuid");
      const name = stringField(row, "name", "title", "id") ?? "(unnamed)";
      return id ? { name, id } : { name };
    },
  );

  const workers: RawWorkerInvocation[] = gqlRows(workersGql, "workersInvocationsAdaptive").map(
    (row) => {
      const dimensions = recordField(row, "dimensions");
      const sum = recordField(row, "sum");
      const quantiles = recordField(row, "quantiles");
      return {
        scriptName: stringField(dimensions, "scriptName") ?? "(unknown)",
        requests: numberField(sum, "requests"),
        errors: numberField(sum, "errors"),
        subrequests: numberField(sum, "subrequests"),
        cpuP50Us: numberField(quantiles, "cpuTimeP50"),
        cpuP99Us: numberField(quantiles, "cpuTimeP99"),
      };
    },
  );

  const durableObjectInvocations: RawDoInvocation[] = gqlRows(
    doInvocationsGql,
    "durableObjectsInvocationsAdaptiveGroups",
  ).map((row) => {
    const dimensions = recordField(row, "dimensions");
    const sum = recordField(row, "sum");
    return {
      namespaceId:
        stringField(dimensions, "namespaceId", "namespace_id", "durableObjectNamespaceId") ??
        "(unknown)",
      requests: numberField(sum, "requests"),
      errors: numberField(sum, "errors"),
    };
  });

  const durableObjectPeriodic: RawDoPeriodic[] = gqlRows(
    doPeriodicGql,
    "durableObjectsPeriodicGroups",
  ).map((row) => {
    const dimensions = recordField(row, "dimensions");
    const sum = recordField(row, "sum");
    return {
      namespaceId:
        stringField(dimensions, "namespaceId", "namespace_id", "durableObjectNamespaceId") ??
        "(unknown)",
      activeTimeUs: numberField(sum, "activeTime"),
      rowsRead: numberField(sum, "rowsRead"),
      rowsWritten: numberField(sum, "rowsWritten"),
    };
  });

  const r2Operations: RawR2Operation[] = gqlRows(r2Gql, "r2OperationsAdaptiveGroups").map((row) => {
    const dimensions = recordField(row, "dimensions");
    const sum = recordField(row, "sum");
    return {
      actionType: stringField(dimensions, "actionType") ?? "(unknown)",
      requests: numberField(sum, "requests"),
    };
  });

  return computeFreeTierReport({
    window: options.window,
    now: endDate,
    workers,
    durableObjectInvocations,
    durableObjectPeriodic,
    r2Operations,
    inventory: {
      workers: workersInventory,
      doNamespaces: doNamespacesInventory,
      r2Buckets: r2BucketsInventory,
      d1Databases: d1Inventory,
      kvNamespaces: kvInventory,
      workflows: workflowsInventory,
    },
  });
}

const USAGE = `Usage: bun scripts/cf-free-verify.ts [options]

Options:
  --window 24h|7d       Analytics window (default: 24h)
  --json                Print machine-readable snapshot JSON
  --save <path>         Write snapshot JSON to path
  --compare <path>      Print exact before/after deltas against a baseline snapshot
  --strict              Exit 1 if any Free-tier cap >80%, Worker CPU p99 >10 ms, or errors >0
  --account-id <id>     Cloudflare account ID (default: CLOUDFLARE_ACCOUNT_ID)
  --token-file <path>   File containing Cloudflare API token (default: CLOUDFLARE_API_TOKEN_FILE)
  -h, --help            Show this help

Credentials are never printed or stored:
  CLOUDFLARE_API_TOKEN or CLOUDFLARE_API_TOKEN_FILE, plus CLOUDFLARE_ACCOUNT_ID.`;

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let options: CliOptions;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  let credentials: Credentials;
  try {
    credentials = resolveCredentials({
      ...(options.accountId ? { accountId: options.accountId } : {}),
      ...(options.tokenFile ? { tokenFile: options.tokenFile } : {}),
    });
  } catch (error) {
    if (error instanceof CredentialError) {
      console.error(error.message);
      return 2;
    }
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }

  try {
    const snapshot = await collectLiveSnapshot({
      credentials,
      window: options.window,
      now: new Date(),
    });

    if (options.savePath) {
      mkdirSync(dirname(options.savePath), { recursive: true });
      writeFileSync(options.savePath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    }

    let diff: SnapshotDiff | undefined;
    if (options.comparePath) {
      const baselineText = readFileSync(options.comparePath, "utf8");
      const baseline = extractSnapshot(JSON.parse(baselineText) as unknown);
      diff = diffSnapshots(baseline, snapshot);
    }

    if (options.json) {
      console.log(JSON.stringify(diff ? { snapshot, diff } : snapshot, null, 2));
    } else {
      console.log(formatReportTable(snapshot));
      if (diff) {
        console.log("");
        console.log(formatDiffTable(diff));
      }
    }

    return options.strict && !snapshot.strictPass ? 1 : 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message.split(credentials.token).join("[REDACTED]"));
    return 1;
  }
}

if (import.meta.main) {
  main()
    .then((exitCode) => {
      if (exitCode !== 0) process.exit(exitCode);
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
