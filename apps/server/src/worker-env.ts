import type { TockDO } from "./do/index.js";
import type { TockActorDO } from "./do/TockActorDO.js";
import type { ServerEnv } from "./env.js";

/**
 * Worker-edge env: narrows the DO bindings to their concrete classes while inheriting every optional
 * Pure-Cloudflare-Free binding from `ServerEnv` (`TOCK_ARCHIVE_DB`, `EDGE_KV`, `AGENT_WORKFLOW`,
 * `ACTOR_MODE`, `WORKFLOW_MODES`, `CF_FREE_TIER_MODE`).
 */
export interface WorkerEnv extends Omit<ServerEnv, "TOCK_DO" | "TOCK_ACTOR_DO"> {
  TOCK_DO: DurableObjectNamespace<TockDO>;
  TOCK_ACTOR_DO?: DurableObjectNamespace<TockActorDO>;
}

export type { ActorMode, EnvModeBinding, WorkflowMode } from "./env.js";
