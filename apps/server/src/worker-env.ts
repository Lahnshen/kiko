import type { TockDO } from "./do/index.js";
import type { TockActorDO } from "./do/TockActorDO.js";
import type { ServerEnv } from "./env.js";

export interface WorkerEnv extends Omit<ServerEnv, "TOCK_DO" | "TOCK_ACTOR_DO"> {
  TOCK_DO: DurableObjectNamespace<TockDO>;
  TOCK_ACTOR_DO?: DurableObjectNamespace<TockActorDO>;
}
