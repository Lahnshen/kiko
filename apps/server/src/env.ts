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
}

export type Env = ServerEnv;
