export interface SendEmailBinding {
  send(message: unknown): Promise<void>;
}

/**
 * Pure runtime environment bindings (zero local imports so no domain module ever forms a cycle with `do.ts`).
 * Worker-edge files that call typed RPC methods on `env.TOCK_DO` use `WorkerEnv` from `./worker-env.js`.
 */
export interface ServerEnv {
  TOCK_DO: DurableObjectNamespace;
  TOCK_ACTOR_DO?: DurableObjectNamespace;
  SEND_EMAIL?: SendEmailBinding;
  FILES?: R2Bucket;
  EMBEDDING_MODEL?: string;
  EMBEDDING_URL?: string;
  VAULT_MASTER_KEY: string;
  KIKO_ACCESS_KEY?: string;
  ASSETS?: Fetcher;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  DEV_ALLOW_ANON?: string;
  /** Default chat model as provider/id; unset means opencode-go/deepseek-v4.1-flash (kiko/demo only under DEV_ALLOW_ANON). */
  KIKO_MODEL?: string;
  /** Legacy name for KIKO_MODEL; still accepted so existing deployment config keep working. */
  TOCK_MODEL?: string;
  BACKGROUND_MODEL?: string;
  /** `off` turns mid-run side replies off: a send during a run ends that run, as before. */
  KIKO_MIDRUN_REPLIES?: string;
  /** Seeded on boot into the vault as llm:opencode-go when that credential is absent. */
  OPENCODE_API_KEY?: string;
  DEFAULT_TIMEZONE?: string;
  AI_GATEWAY_URL?: string;
  EMAIL_DOMAIN?: string;
  EMAIL_OWNER?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  WEBHOOK_EDGE_SECRET?: string;
  WEBHOOK_SECRETS_JSON?: string;
  /** Optional R2 S3 credentials JSON minted by Alchemy for direct browser presigned uploads/downloads. */
  FILES_S3?: string;
  /** Optional GitHub PAT for higher rate limits on GitHub API catalog/plugin/skill fetches. */
  GITHUB_TOKEN?: string;
  /** Read-only server-side Composio toolkit catalog discovery only; never exposed to clients or used for user auth. */
  COMPOSIO_API_KEY?: string;
  /** Comma-separated allowed CORS origins for BYOB cross-origin clients (e.g. "https://app.kiko.works"). */
  ALLOWED_ORIGINS?: string;
  /** Deployed server bundle version reported by /api/v1/health for 1-click user worker upgrades. */
  KIKO_SERVER_VERSION?: string;
  /** Milliseconds a WebSocket upgrade waits for the Durable Object before 503 starting; unset means 8000. */
  DO_START_BUDGET_MS?: string;
  /** Optional D1 archive mirror. All archive writes degrade gracefully when this binding is absent. */
  TOCK_ARCHIVE_DB?: D1Database;
  /** Optional edge cache/kv binding. Callers must fall back to Durable Object storage when absent. */
  EDGE_KV?: KVNamespace;
  /** Optional Workflows binding. Workflow-backed execution falls back to in-DO scheduling when absent. */
  AGENT_WORKFLOW?: Workflow;
  /** Package actor placement: "virtual" shares the host DO (default), "dedicated" requires TOCK_ACTOR_DO. */
  ACTOR_MODE?: "virtual" | "dedicated";
  /** Comma-separated allowlist of enabled execution workflow modes; unset or "all"/"*" enables every mode. */
  WORKFLOW_MODES?: string;
  /** Free-tier budget profile: "strict" (default) enforces conservative limits; "off"/"relaxed" disables strict checks. */
  CF_FREE_TIER_MODE?: string;
}

export type Env = ServerEnv;

export type ActorMode = "virtual" | "dedicated";

export type WorkflowMode = "chat" | "subagent" | "routine" | "script" | "package_loop";

export const ALL_WORKFLOW_MODES: readonly WorkflowMode[] = [
  "chat",
  "subagent",
  "routine",
  "script",
  "package_loop",
];

const WORKFLOW_MODE_SET: ReadonlySet<string> = new Set(ALL_WORKFLOW_MODES);

/** Pure env-slice accepted by the parsing helpers below (works for both `ServerEnv` and `WorkerEnv`). */
export type EnvModeBinding = Pick<ServerEnv, "ACTOR_MODE" | "WORKFLOW_MODES" | "CF_FREE_TIER_MODE">;

/** Resolves package actor placement; unknown or unset values default to the free-tier-safe "virtual" mode. */
export function resolveActorMode(env: EnvModeBinding): ActorMode {
  const raw = typeof env.ACTOR_MODE === "string" ? env.ACTOR_MODE.trim().toLowerCase() : "";
  return raw === "dedicated" ? "dedicated" : "virtual";
}

/**
 * Parses the enabled execution workflow modes.
 * - Unset/blank, "all", or "*": every workflow mode is enabled.
 * - Otherwise comma- or whitespace-separated names; unknown names are ignored (an invalid-only list yields an empty set).
 */
export function parseWorkflowModes(env: EnvModeBinding): ReadonlySet<WorkflowMode> {
  const raw = typeof env.WORKFLOW_MODES === "string" ? env.WORKFLOW_MODES.trim().toLowerCase() : "";
  if (!raw || raw === "all" || raw === "*") return new Set(ALL_WORKFLOW_MODES);
  const modes = new Set<WorkflowMode>();
  for (const token of raw.split(/[\s,]+/)) {
    if (WORKFLOW_MODE_SET.has(token)) modes.add(token as WorkflowMode);
  }
  return modes;
}

/**
 * Whether conservative free-tier budget checks are active. Defaults to strict when unset; only an explicit
 * "off"/"false"/"0"/"disabled"/"relaxed" opts out.
 */
export function isFreeTierStrict(env: EnvModeBinding): boolean {
  const raw = typeof env.CF_FREE_TIER_MODE === "string" ? env.CF_FREE_TIER_MODE.trim().toLowerCase() : "";
  if (!raw) return true;
  return !["off", "false", "0", "disabled", "relaxed"].includes(raw);
}
