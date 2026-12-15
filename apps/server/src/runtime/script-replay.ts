import {
  classifyAgentRpc,
  describeDestructiveRpc,
  type ScriptInterrupt,
} from "@kiko/protocol";
import type { SandboxOptions } from "./djs-wasm.js";
import {
  canonicalJson,
  ScriptInFlightError,
  ScriptInterruptError,
  ScriptYieldError,
  type ScriptJournalEntry,
  type ScriptJournalStatus,
} from "./script-journal.js";

export const DEFAULT_YIELD_SUBREQUEST_THRESHOLD = 28;

export interface ScriptApprovalDescriptor {
  readonly title: string;
  readonly details?: string;
  readonly toolKey: string;
  readonly args?: Record<string, unknown>;
}

/**
 * Declarative journaling & gating policy for any async host operation.
 * Future capabilities (e.g. browser/computer host ops) plug into the exact same journal
 * by registering a `JournaledOpPolicy` entry.
 */
export interface JournaledOpPolicy {
  readonly opKind: string;
  readonly isSafeToRepeat: (args: readonly unknown[]) => boolean | Promise<boolean>;
  readonly opKey: (args: readonly unknown[]) => string;
  readonly countsAsSubrequest?: boolean | ((args: readonly unknown[]) => boolean);
  readonly requiresApproval?: (
    args: readonly unknown[],
  ) => ScriptApprovalDescriptor | null | Promise<ScriptApprovalDescriptor | null>;
}

export interface ReplayJournalBridge {
  readonly runId: string;
  readonly trustedTools: ReadonlySet<string>;
  readonly yieldThreshold: number;
  readonly isCancelled?: () => Promise<boolean>;
  readonly peekSubrequests: () => Promise<{ readonly used: number; readonly limit: number }>;
  readonly getEntry: (runId: string, seq: number) => Promise<ScriptJournalEntry | null>;
  readonly recordEntry: (entry: {
    readonly runId: string;
    readonly seq: number;
    readonly opKind: string;
    readonly opKey: string;
    readonly safeToRepeat: boolean;
    readonly status: ScriptJournalStatus;
    readonly valueJson?: string | null;
    readonly error?: string | null;
  }) => Promise<ScriptJournalEntry>;
}

export interface ReplayControlState {
  interrupt: ScriptInterrupt | null;
  yieldError: ScriptYieldError | null;
  inFlightError: ScriptInFlightError | null;
  cancelled: boolean;
  newCompletedSteps: number;
  replayedSteps: number;
  sliceSubrequests: number;
}

const SAFE_HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

function clipKey(raw: string, max = 240): string {
  return raw.length <= max ? raw : `${raw.slice(0, max - 3)}...`;
}

export function approvalBindingKey(toolKey: string, args?: Record<string, unknown>): string {
  return args ? clipKey(`${toolKey}:${canonicalJson(args)}`) : clipKey(toolKey);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function buildDefaultJournaledOpPolicies(deps: {
  readonly isMcpToolReadOnly: (server: string, tool: string) => Promise<boolean>;
  readonly gateWriteMcp?: boolean;
  readonly gateWriteRpc?: boolean;
}): Record<string, JournaledOpPolicy> {
  const gateWriteMcp = deps.gateWriteMcp !== false;
  const gateWriteRpc = deps.gateWriteRpc === true;

  return {
    "kiko.fetch": {
      opKind: "fetch",
      countsAsSubrequest: true,
      isSafeToRepeat: (args) => {
        const init = asRecord(args[1]);
        const method = typeof init.method === "string" ? init.method.toUpperCase() : "GET";
        return SAFE_HTTP_METHODS.has(method);
      },
      opKey: (args) => {
        const url = String(args[0] ?? "");
        const init = asRecord(args[1]);
        const method = typeof init.method === "string" ? init.method.toUpperCase() : "GET";
        const bodyPart = typeof init.body === "string" ? `:${init.body}` : "";
        return clipKey(`${method} ${url}${bodyPart}`);
      },
    },
    "kiko.callMcp": {
      opKind: "callMcp",
      countsAsSubrequest: true,
      isSafeToRepeat: async (args) => {
        const server = String(args[0] ?? "");
        const tool = String(args[1] ?? "");
        return deps.isMcpToolReadOnly(server, tool);
      },
      opKey: (args) => {
        const server = String(args[0] ?? "");
        const tool = String(args[1] ?? "");
        return clipKey(`${server}/${tool}:${canonicalJson(asRecord(args[2]))}`);
      },
      requiresApproval: async (args) => {
        if (!gateWriteMcp) return null;
        const server = String(args[0] ?? "");
        const tool = String(args[1] ?? "");
        const readOnly = await deps.isMcpToolReadOnly(server, tool);
        if (readOnly) return null;
        const callArgs = asRecord(args[2]);
        return {
          title: `Allow ${server}/${tool}?`,
          details: `External MCP tool call: ${server}/${tool}`,
          toolKey: `mcp:${server}/${tool}`,
          args: callArgs,
        };
      },
    },
    "kiko.rpc": {
      opKind: "rpc",
      countsAsSubrequest: false,
      isSafeToRepeat: (args) => {
        const method = String(args[0] ?? "").trim();
        const payload = asRecord(args[1]);
        return classifyAgentRpc(method, payload) === "read";
      },
      opKey: (args) => {
        const method = String(args[0] ?? "").trim();
        return clipKey(`${method}:${canonicalJson(asRecord(args[1]))}`);
      },
      requiresApproval: (args) => {
        const method = String(args[0] ?? "").trim();
        const payload = asRecord(args[1]);
        const access = classifyAgentRpc(method, payload);
        if (access === "destructive") {
          const { question, summary } = describeDestructiveRpc(method, payload);
          return {
            title: question,
            details: summary,
            toolKey: `rpc:${method}`,
            args: payload,
          };
        }
        if (gateWriteRpc && access === "write") {
          return {
            title: `Allow ${method}?`,
            details: `Backend write RPC: ${method}`,
            toolKey: `rpc:${method}`,
            args: payload,
          };
        }
        return null;
      },
    },
    "kiko.memorySave": {
      opKind: "memorySave",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson({ kind: args[0], content: args[1] })),
    },
    "kiko.writeFile": {
      opKind: "writeFile",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson({ name: args[0], mime: args[2], len: String(args[1] ?? "").length })),
    },
    "kiko.createFile": {
      opKind: "createFile",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson(args[0] ?? null)),
    },
    "kiko.createFiles": {
      opKind: "createFiles",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson(args[0] ?? null)),
    },
    "kiko.shareFile": {
      opKind: "shareFile",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(String(args[0] ?? "")),
    },
    "kiko.fsWrite": {
      opKind: "fsWrite",
      isSafeToRepeat: () => true,
      opKey: (args) => clipKey(String(args[0] ?? "")),
    },
    "kiko.fsEdit": {
      opKind: "fsEdit",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson({ path: args[0], old: args[1], replaceAll: Boolean(args[3]) })),
    },
    "kiko.fsDelete": {
      opKind: "fsDelete",
      isSafeToRepeat: () => true,
      opKey: (args) => clipKey(String(args[0] ?? "")),
    },
    "kiko.scheduleFollowup": {
      opKind: "scheduleFollowup",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson({ delaySeconds: args[0], note: args[1] })),
    },
    "kiko.notify": {
      opKind: "notify",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson({ title: args[0], body: args[1], urgency: args[2] })),
    },
    "kiko.publishDeliverable": {
      opKind: "publishDeliverable",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson(args[0] ?? {})),
    },
    "kiko.markReported": {
      opKind: "markReported",
      isSafeToRepeat: () => true,
      opKey: (args) => clipKey(canonicalJson({ key: args[0], summary: args[1] })),
    },
    "kiko.artifactStatePatch": {
      opKind: "artifactStatePatch",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson(args)),
    },
    "kiko.artifactDatasetUpdate": {
      opKind: "artifactDatasetUpdate",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson(args)),
    },
    "kiko.artifactDbPut": {
      opKind: "artifactDbPut",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson(args)),
    },
    "kiko.artifactDbPatch": {
      opKind: "artifactDbPatch",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson(args)),
    },
    "kiko.artifactDbDelete": {
      opKind: "artifactDbDelete",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson(args)),
    },
    "kiko.artifactSql": {
      opKind: "artifactSql",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson(args)),
    },
    "kiko.artifactMigrate": {
      opKind: "artifactMigrate",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson(args)),
    },
    "kiko.artifactCacheSet": {
      opKind: "artifactCacheSet",
      isSafeToRepeat: () => true,
      opKey: (args) => clipKey(canonicalJson(args)),
    },
    "kiko.artifactCacheDelete": {
      opKind: "artifactCacheDelete",
      isSafeToRepeat: () => true,
      opKey: (args) => clipKey(canonicalJson(args)),
    },
    "kiko.artifactBlobPut": {
      opKind: "artifactBlobPut",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson({ key: args[0] })),
    },
    "kiko.artifactBlobDelete": {
      opKind: "artifactBlobDelete",
      isSafeToRepeat: () => true,
      opKey: (args) => clipKey(canonicalJson({ key: args[0] })),
    },
    "kiko.artifactMcpCall": {
      opKind: "artifactMcpCall",
      isSafeToRepeat: () => false,
      opKey: (args) => clipKey(canonicalJson({ server: args[0], tool: args[1], args: args[2] })),
    },
  };
}

function throwPendingControl(control: ReplayControlState): void {
  if (control.cancelled) throw new Error("script_cancelled");
  if (control.inFlightError) throw control.inFlightError;
  if (control.interrupt) throw new ScriptInterruptError({ interrupt: control.interrupt });
  if (control.yieldError) throw control.yieldError;
}

function decodeCachedValue(valueJson: string | null): unknown {
  if (valueJson === null) return undefined;
  try {
    return JSON.parse(valueJson);
  } catch {
    return valueJson;
  }
}

export function wrapReplayableHostFunctions(
  baseHostFunctions: NonNullable<SandboxOptions["asyncFunctions"]>,
  policies: Readonly<Record<string, JournaledOpPolicy>>,
  bridge: ReplayJournalBridge,
): {
  readonly hostFunctions: NonNullable<SandboxOptions["asyncFunctions"]>;
  readonly control: ReplayControlState;
} {
  let nextSeq = 0;
  const control: ReplayControlState = {
    interrupt: null,
    yieldError: null,
    inFlightError: null,
    cancelled: false,
    newCompletedSteps: 0,
    replayedSteps: 0,
    sliceSubrequests: 0,
  };

  const wrapped: NonNullable<SandboxOptions["asyncFunctions"]> = { ...baseHostFunctions };

  for (const [fnName, policy] of Object.entries(policies)) {
    const rawFn = baseHostFunctions[fnName];
    if (typeof rawFn !== "function") continue;
    const invokeRaw = rawFn;

    wrapped[fnName] = async (...args: unknown[]) => {
      throwPendingControl(control);
      const seq = nextSeq++;
      const existing = await bridge.getEntry(bridge.runId, seq);

      if (existing) {
        if (existing.status === "ok") {
          control.replayedSteps += 1;
          return decodeCachedValue(existing.valueJson);
        }
        if (existing.status === "error") {
          throw new Error(existing.error ?? "journaled_operation_failed");
        }
        if (existing.status === "denied") {
          throw new Error(existing.error ?? "owner_denied");
        }
        if (existing.status === "in_flight" && !existing.safeToRepeat) {
          const err = new ScriptInFlightError({
            seq,
            opKind: existing.opKind,
            opKey: existing.opKey,
          });
          control.inFlightError = err;
          throw err;
        }
      }

      if (bridge.isCancelled && (await bridge.isCancelled())) {
        control.cancelled = true;
        throw new Error("script_cancelled");
      }

      if (policy.requiresApproval) {
        const prompt = await policy.requiresApproval(args);
        if (prompt && !bridge.trustedTools.has(prompt.toolKey)) {
          const boundKey = approvalBindingKey(prompt.toolKey, prompt.args);
          const approvalMatches =
            existing?.status === "approved" &&
            existing.opKind === policy.opKind &&
            existing.opKey === boundKey;
          if (!approvalMatches) {
            const interrupt: ScriptInterrupt = {
              kind: "approval",
              seq,
              title: prompt.title,
              ...(prompt.details !== undefined ? { details: prompt.details } : {}),
              toolKey: prompt.toolKey,
              opKind: policy.opKind,
              ...(prompt.args !== undefined ? { args: prompt.args } : {}),
            };
            control.interrupt = interrupt;
            throw new ScriptInterruptError({ interrupt });
          }
        }
      }

      const isSubrequest =
        typeof policy.countsAsSubrequest === "function"
          ? policy.countsAsSubrequest(args)
          : Boolean(policy.countsAsSubrequest);
      if (isSubrequest) {
        const guardState = await bridge.peekSubrequests();
        const effectiveLimit = Math.min(bridge.yieldThreshold, guardState.limit);
        const used = Math.max(control.sliceSubrequests, guardState.used);
        if (used >= effectiveLimit) {
          const err = new ScriptYieldError({ reason: "subrequests", used, limit: effectiveLimit });
          control.yieldError = err;
          throw err;
        }
      }

      const safeToRepeat = await policy.isSafeToRepeat(args);
      const opKey = policy.opKey(args);

      if (!safeToRepeat) {
        await bridge.recordEntry({
          runId: bridge.runId,
          seq,
          opKind: policy.opKind,
          opKey,
          safeToRepeat: false,
          status: "in_flight",
        });
      }

      if (isSubrequest) {
        control.sliceSubrequests += 1;
      }

      try {
        const value = await invokeRaw(...args);
        const valueJson = value === undefined ? null : (JSON.stringify(value) ?? null);
        await bridge.recordEntry({
          runId: bridge.runId,
          seq,
          opKind: policy.opKind,
          opKey,
          safeToRepeat,
          status: "ok",
          valueJson,
        });
        control.newCompletedSteps += 1;
        return value;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.startsWith("subrequest_budget_exceeded")) {
          const yieldErr = new ScriptYieldError({
            reason: "subrequests",
            used: control.sliceSubrequests,
            limit: bridge.yieldThreshold,
          });
          control.yieldError = yieldErr;
          throw yieldErr;
        }
        await bridge.recordEntry({
          runId: bridge.runId,
          seq,
          opKind: policy.opKind,
          opKey,
          safeToRepeat,
          status: "error",
          error: message,
        });
        throw err;
      }
    };
  }

  wrapped["kiko.askApproval"] = async (titleArg: unknown, detailsArg?: unknown) => {
    throwPendingControl(control);
    const seq = nextSeq++;
    const title = String(titleArg ?? "Approve action?");
    const existing = await bridge.getEntry(bridge.runId, seq);
    if (existing) {
      if (existing.status === "ok") {
        control.replayedSteps += 1;
        return Boolean(decodeCachedValue(existing.valueJson));
      }
      if (existing.status === "denied") {
        control.replayedSteps += 1;
        return false;
      }
    }

    const detailsObj =
      detailsArg && typeof detailsArg === "object" && !Array.isArray(detailsArg)
        ? (detailsArg as Record<string, unknown>)
        : null;
    const toolKey =
      detailsObj && typeof detailsObj.toolKey === "string" && detailsObj.toolKey.trim()
        ? detailsObj.toolKey.trim()
        : `approval:${title.trim()}`;
    const detailsText =
      typeof detailsArg === "string"
        ? detailsArg
        : detailsObj
          ? typeof detailsObj.summary === "string"
            ? detailsObj.summary
            : JSON.stringify(detailsObj)
          : undefined;

    if (bridge.trustedTools.has(toolKey)) {
      await bridge.recordEntry({
        runId: bridge.runId,
        seq,
        opKind: "askApproval",
        opKey: toolKey,
        safeToRepeat: true,
        status: "ok",
        valueJson: "true",
      });
      control.newCompletedSteps += 1;
      return true;
    }

    const interrupt: ScriptInterrupt = {
      kind: "approval",
      seq,
      title,
      ...(detailsText !== undefined ? { details: detailsText } : {}),
      toolKey,
      opKind: "askApproval",
      ...(detailsObj ? { args: detailsObj } : {}),
    };
    control.interrupt = interrupt;
    throw new ScriptInterruptError({ interrupt });
  };

  wrapped["kiko.askInput"] = async (promptArg: unknown, schemaArg?: unknown) => {
    throwPendingControl(control);
    const seq = nextSeq++;
    const prompt = String(promptArg ?? "Provide input");
    const existing = await bridge.getEntry(bridge.runId, seq);
    if (existing) {
      if (existing.status === "ok") {
        control.replayedSteps += 1;
        return decodeCachedValue(existing.valueJson);
      }
      if (existing.status === "denied") {
        throw new Error(existing.error ?? "input_cancelled");
      }
    }

    const schemaObj =
      schemaArg && typeof schemaArg === "object" && !Array.isArray(schemaArg)
        ? (schemaArg as Record<string, unknown>)
        : undefined;
    const interrupt: ScriptInterrupt = {
      kind: "input",
      seq,
      prompt,
      ...(schemaObj ? { schema: schemaObj } : {}),
    };
    control.interrupt = interrupt;
    throw new ScriptInterruptError({ interrupt });
  };

  return { hostFunctions: wrapped, control };
}

export function isFuelExhaustedError(message: string): boolean {
  return /\b(?:out of fuel|fuel exhausted|fuel limit)\b/i.test(message);
}
