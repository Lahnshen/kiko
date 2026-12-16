import type { WorkflowInstanceStatus } from "cloudflare:workers";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { DoEnv } from "../platform/DoEnv.js";
import {
  WORKFLOW_RUN_KINDS,
  type AgentWorkflowParams,
  type WorkflowInterruptResolution,
  type WorkflowRunKind,
} from "./checkpoint.js";

export const DEFAULT_WORKFLOW_MODES = "subagent,routine,script,package_loop,webhook,email,followup";
const WILDCARD_MODES = ["subagent", "routine", "script", "package_loop"] as const satisfies readonly WorkflowRunKind[];
export const WORKFLOW_INTERRUPT_EVENT_TYPE = "interrupt_resolved" as const;

export interface WorkflowInstanceHandle {
  readonly id: string;
  readonly status: () => Promise<InstanceStatus>;
  readonly sendEvent: (event: {
    readonly type: string;
    readonly payload: unknown;
  }) => Promise<void>;
}

/** Structural subset of Cloudflare `Workflow<AgentWorkflowParams>` for easy binding & testing. */
export interface WorkflowBinding {
  readonly create: (options?: {
    readonly id?: string;
    readonly params?: AgentWorkflowParams;
  }) => Promise<WorkflowInstanceHandle>;
  readonly get: (id: string) => Promise<WorkflowInstanceHandle>;
}

export interface WorkflowBridgeBindings {
  readonly AGENT_WORKFLOW?: WorkflowBinding;
  readonly WORKFLOW_MODES?: string;
}

export type WorkflowStartResult =
  | {
      readonly ok: true;
      readonly started: true;
      readonly runId: string;
      readonly instanceId: string;
    }
  | {
      readonly ok: false;
      readonly started: false;
      readonly reason: "unbound" | "disabled" | "error";
      readonly error?: string;
    };

export type WorkflowResolveResult =
  | {
      readonly ok: true;
      readonly delivered: true;
      readonly runId: string;
    }
  | {
      readonly ok: false;
      readonly delivered: false;
      readonly reason: "unbound" | "not_found" | "error";
      readonly error?: string;
    };

export type WorkflowRunStatusResult =
  | {
      readonly available: true;
      readonly runId: string;
      readonly status: WorkflowInstanceStatus;
      readonly output?: unknown;
      readonly error?: { readonly name: string; readonly message: string };
    }
  | {
      readonly available: false;
      readonly runId: string;
      readonly reason: "unbound" | "not_found" | "error";
      readonly error?: string;
    };

class WorkflowBridgeError extends Schema.TaggedError<
  WorkflowBridgeError,
  { readonly brand: unique symbol }
>()(
  "WorkflowBridgeError",
  {
    notFound: Schema.Boolean,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const VALID_MODES: ReadonlyMap<string, WorkflowRunKind> = new Map(
  WORKFLOW_RUN_KINDS.map((kind) => [kind, kind]),
);

const DISABLED_MODE_TOKENS: ReadonlySet<string> = new Set(["none", "off", "false", "0"]);
const ALL_MODE_TOKENS: ReadonlySet<string> = new Set(["all", "*"]);

export function parseWorkflowModes(raw: string | undefined): ReadonlySet<WorkflowRunKind> {
  if (raw === undefined) {
    return new Set(WORKFLOW_RUN_KINDS);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return new Set();
  }
  const lower = trimmed.toLowerCase();
  if (DISABLED_MODE_TOKENS.has(lower)) {
    return new Set();
  }
  if (ALL_MODE_TOKENS.has(lower)) {
    return new Set(WILDCARD_MODES);
  }
  const enabled = new Set<WorkflowRunKind>();
  for (const token of trimmed.split(",")) {
    const normalized = token.trim().toLowerCase();
    if (ALL_MODE_TOKENS.has(normalized)) {
      for (const kind of WORKFLOW_RUN_KINDS) enabled.add(kind);
      continue;
    }
    const matched = VALID_MODES.get(normalized);
    if (matched) enabled.add(matched);
  }
  return enabled;
}

function isWorkflowBinding(value: unknown): value is WorkflowBinding {
  return (
    typeof value === "object" &&
    value !== null &&
    "create" in value &&
    typeof value.create === "function" &&
    "get" in value &&
    typeof value.get === "function"
  );
}

function readBindingsFromEnv(env: unknown): WorkflowBridgeBindings {
  if (typeof env !== "object" || env === null) return {};
  const binding =
    "AGENT_WORKFLOW" in env && isWorkflowBinding(env.AGENT_WORKFLOW)
      ? env.AGENT_WORKFLOW
      : undefined;
  const modes =
    "WORKFLOW_MODES" in env && typeof env.WORKFLOW_MODES === "string"
      ? env.WORKFLOW_MODES
      : undefined;
  return {
    ...(binding !== undefined ? { AGENT_WORKFLOW: binding } : {}),
    ...(modes !== undefined ? { WORKFLOW_MODES: modes } : {}),
  };
}

function toBridgeError(cause: unknown): WorkflowBridgeError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  const notFound = /\b(not[_ ]?found|does not exist|unknown instance|no such instance|404)\b/i.test(
    detail,
  );
  return new WorkflowBridgeError({ notFound, detail });
}

export interface WorkflowBridgeService {
  readonly isEnabled: (kind: WorkflowRunKind) => Effect.Effect<boolean>;
  readonly startRun: (params: AgentWorkflowParams) => Effect.Effect<WorkflowStartResult>;
  readonly resolveInterrupt: (
    runId: string,
    payload: WorkflowInterruptResolution,
  ) => Effect.Effect<WorkflowResolveResult>;
  readonly getStatus: (runId: string) => Effect.Effect<WorkflowRunStatusResult>;
}

/**
 * Effect v4 service bridging optional Cloudflare Workflows (`AGENT_WORKFLOW`) and `WORKFLOW_MODES`.
 * Degrades gracefully without throwing when `AGENT_WORKFLOW` is unbound.
 */
export class WorkflowBridge extends Context.Service<WorkflowBridge, WorkflowBridgeService>()(
  "@kiko/server/workflows/WorkflowBridge",
) {}

export function makeWorkflowBridgeService(bindings: WorkflowBridgeBindings): WorkflowBridgeService {
  const workflow = bindings.AGENT_WORKFLOW;
  const rawModes = bindings.WORKFLOW_MODES;
  const wildcard = rawModes !== undefined && ALL_MODE_TOKENS.has(rawModes.trim().toLowerCase());
  const enabledModes = workflow ? (wildcard ? new Set(WORKFLOW_RUN_KINDS) : parseWorkflowModes(rawModes)) : new Set<WorkflowRunKind>();

  const isEnabled = Effect.fn("WorkflowBridge.isEnabled")((kind: WorkflowRunKind) =>
    Effect.succeed(workflow !== undefined && enabledModes.has(kind)),
  );

  const startRun = Effect.fn("WorkflowBridge.startRun")(function* (params: AgentWorkflowParams) {
    if (!workflow) {
      return {
        ok: false,
        started: false,
        reason: "unbound",
      } satisfies WorkflowStartResult;
    }
    if (!enabledModes.has(params.kind)) {
      return {
        ok: false,
        started: false,
        reason: "disabled",
      } satisfies WorkflowStartResult;
    }

    return yield* Effect.tryPromise({
      try: () => workflow.create({ id: params.runId, params }),
      catch: toBridgeError,
    }).pipe(
      Effect.match({
        onFailure: (err): WorkflowStartResult => ({
          ok: false,
          started: false,
          reason: "error",
          error: err.detail,
        }),
        onSuccess: (instance): WorkflowStartResult => ({
          ok: true,
          started: true,
          runId: params.runId,
          instanceId: instance.id,
        }),
      }),
    );
  });

  const resolveInterrupt = Effect.fn("WorkflowBridge.resolveInterrupt")(function* (
    runId: string,
    payload: WorkflowInterruptResolution,
  ) {
    if (!workflow) {
      return {
        ok: false,
        delivered: false,
        reason: "unbound",
      } satisfies WorkflowResolveResult;
    }

    return yield* Effect.tryPromise({
      try: async () => {
        const instance = await workflow.get(runId);
        await instance.sendEvent({
          type: WORKFLOW_INTERRUPT_EVENT_TYPE,
          payload,
        });
      },
      catch: toBridgeError,
    }).pipe(
      Effect.match({
        onFailure: (err): WorkflowResolveResult => ({
          ok: false,
          delivered: false,
          reason: err.notFound ? "not_found" : "error",
          error: err.detail,
        }),
        onSuccess: (): WorkflowResolveResult => ({
          ok: true,
          delivered: true,
          runId,
        }),
      }),
    );
  });

  const getStatus = Effect.fn("WorkflowBridge.getStatus")(function* (runId: string) {
    if (!workflow) {
      return {
        available: false,
        runId,
        reason: "unbound",
      } satisfies WorkflowRunStatusResult;
    }

    return yield* Effect.tryPromise({
      try: async () => {
        const instance = await workflow.get(runId);
        return instance.status();
      },
      catch: toBridgeError,
    }).pipe(
      Effect.match({
        onFailure: (err): WorkflowRunStatusResult => ({
          available: false,
          runId,
          reason: err.notFound ? "not_found" : "error",
          error: err.detail,
        }),
        onSuccess: (st): WorkflowRunStatusResult => ({
          available: true,
          runId,
          status: st.status,
          ...(st.output !== undefined ? { output: st.output } : {}),
          ...(st.error !== undefined ? { error: st.error } : {}),
        }),
      }),
    );
  });

  return WorkflowBridge.of({
    isEnabled,
    startRun,
    resolveInterrupt,
    getStatus,
  });
}

const make = Effect.gen(function* () {
  const env = yield* DoEnv;
  return makeWorkflowBridgeService(readBindingsFromEnv(env));
});

export const layer = Layer.effect(WorkflowBridge, make);

export const makeLayer = (bindings: WorkflowBridgeBindings): Layer.Layer<WorkflowBridge> =>
  Layer.succeed(WorkflowBridge, makeWorkflowBridgeService(bindings));
