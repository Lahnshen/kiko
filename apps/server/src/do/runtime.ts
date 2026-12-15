import type { PiHarness } from "agents/harness/pi";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import type { VirtualActorDispatcher } from "../packages/VirtualActors.js";
import * as DoTasks from "../platform/DoTasks.js";
import { DomainLayer, makeDomainLayer } from "../platform/DomainLayer.js";
import * as PlatformLayer from "../platform/PlatformLayer.js";
import { DoInstance } from "./DoInstance.js";
import { DoState } from "./DoState.js";
import * as McpIdle from "./McpIdle.js";
import * as DoRpc from "./rpc-server.js";
import * as RunSettlement from "./RunSettlement.js";
import * as RunState from "./RunState.js";
import * as SessionList from "./SessionList.js";
import * as SessionOps from "./SessionOps.js";
import * as DoWork from "./DoWork.js";
import * as StreamHub from "./StreamHub.js";

/** Everything the Durable Object hands its runtime: its handles, bindings and scheduler, and the parts not yet services. */
export interface DoSeed extends PlatformLayer.PlatformSeed {
  readonly harness: PiHarness;
  readonly lifecycle: DoInstance["Service"]["lifecycle"];
  readonly owner: () => string;
  readonly scheduler: DoTasks.DoScheduler & RunState.AskScheduler;
  readonly state: DoState["Service"];
  readonly virtualActors?: VirtualActorDispatcher;
}

/** One runtime per Durable Object instance: its services, the domain's and the platform's. Effects run on it only at the DO's entry points. */
export const makeDoRuntime = (seed: DoSeed) => {
  const platform = PlatformLayer.layer(seed).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(DoInstance, DoInstance.of({ ctx: seed.ctx, harness: seed.harness, lifecycle: seed.lifecycle, owner: seed.owner })),
        Layer.succeed(DoState, DoState.of(seed.state)),
      ),
    ),
  );
  const domainLayer = seed.virtualActors
    ? makeDomainLayer({ virtualActorDispatcher: seed.virtualActors })
    : DomainLayer;
  return ManagedRuntime.make(
    DoRpc.layer.pipe(
      Layer.provideMerge(Layer.merge(SessionList.layer, RunSettlement.layer)),
      Layer.provideMerge(SessionOps.layer),
      Layer.provideMerge(Layer.mergeAll(RunState.layer(seed.scheduler), DoWork.layer, McpIdle.layer)),
      Layer.provideMerge(StreamHub.layer),
      Layer.provideMerge(domainLayer),
      Layer.provideMerge(platform),
    ),
  );
};

export type DoRuntime = ReturnType<typeof makeDoRuntime>;

export type DoServices = ManagedRuntime.ManagedRuntime.Services<DoRuntime>;
