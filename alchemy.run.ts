import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

const OPTIONAL_VARS = [
  "EMAIL_DOMAIN",
  "EMAIL_OWNER",
  "DEV_ALLOW_ANON",
  "ACCESS_TEAM_DOMAIN",
  "ACCESS_AUD",
  "KIKO_MODEL",
  "BACKGROUND_MODEL",
  "EMBEDDING_MODEL",
  "EMBEDDING_URL",
  "AI_GATEWAY_URL",
  "VAPID_PUBLIC_KEY",
  "VAPID_SUBJECT",
  "ACTOR_MODE",
  "WORKFLOW_MODES",
  "CF_FREE_TIER_MODE",
] as const;

const OPTIONAL_SECRETS = [
  "KIKO_ACCESS_KEY",
  "OPENCODE_API_KEY",
  "VAPID_PRIVATE_KEY",
  "WEBHOOK_EDGE_SECRET",
  "WEBHOOK_SECRETS_JSON",
  "FILES_S3",
] as const;

// Logical IDs ("Tock" stack/worker, TOCK_DO binding, TockDO class) stay as-is: renaming them would orphan Alchemy state and the production Durable Object.
export default Alchemy.Stack(
  "Tock",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const files = yield* Cloudflare.R2.Bucket("Files");
    const workerName = yield* Config.String("KIKO_WORKER_NAME").pipe(Config.withDefault("kiko"));
    const defaultTimezone = yield* Config.String("DEFAULT_TIMEZONE").pipe(Config.withDefault("UTC"));
    const vaultMasterKey = yield* Config.Redacted("VAULT_MASTER_KEY");

    const optionalEnv: Record<string, string | Redacted.Redacted<string>> = {};
    for (const key of OPTIONAL_VARS) {
      const value = yield* Config.option(Config.String(key));
      if (Option.isSome(value)) optionalEnv[key] = value.value;
    }
    for (const key of OPTIONAL_SECRETS) {
      const value = yield* Config.option(Config.Redacted(key));
      if (Option.isSome(value)) optionalEnv[key] = value.value;
    }

    const worker = yield* Cloudflare.Worker("Tock", {
      name: workerName,
      main: "./apps/server/src/index.ts",
      compatibility: {
        date: "2026-09-01",
        flags: ["nodejs_compat", "durable_object_io_tasks_prevent_eviction"],
      },
      codeUpdateStrategy: {
        mode: "deferred",
        maxDelay: "1 minute",
      },
      observability: {
        enabled: true,
        logs: { enabled: true, invocationLogs: true },
      },
      assets: {
        directory: "./apps/web/dist",
        htmlHandling: "auto-trailing-slash",
        notFoundHandling: "single-page-application",
        runWorkerFirst: [
          "/api/*",
          "/ws",
          "/p/*",
          "/a/pub/*",
          "/mcp",
          "/mcp/*",
          "/oauth/*",
          "/.well-known/*",
        ],
      },
      env: {
        TOCK_DO: Cloudflare.DurableObject("TOCK_DO", {
          className: "TockDO",
          storage: "sqlite",
        }),
        TOCK_ACTOR_DO: Cloudflare.DurableObject("TOCK_ACTOR_DO", {
          className: "TockActorDO",
          storage: "sqlite",
        }),
        FILES: files,
        VAULT_MASTER_KEY: vaultMasterKey,
        DEFAULT_TIMEZONE: defaultTimezone,
        ...optionalEnv,
      },
    });

    return {
      url: worker.url,
      filesBucket: files.bucketName,
    };
  }),
);
