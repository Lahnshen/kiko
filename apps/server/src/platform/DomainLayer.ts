import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Followups from "../automation/Followups.js";
import * as Pipelines from "../automation/Pipelines.js";
import * as Push from "../automation/Push.js";
import * as Routines from "../automation/Routines.js";
import * as Webhooks from "../automation/Webhooks.js";
import * as Catalog from "../mcp/Catalog.js";
import * as Plugins from "../mcp/Plugins.js";
import * as McpOAuth from "../mcp/McpOAuth.js";
import * as Skills from "../memory/Skills.js";
import * as Reports from "../memory/Reports.js";
import * as Notes from "../memory/Notes.js";
import * as Steps from "../runtime/Steps.js";
import * as ChatLog from "../runtime/ChatLog.js";
import * as Threads from "../channels/Threads.js";
import * as Email from "../channels/Email.js";
import * as Conversations from "../channels/Conversations.js";
import { isFreeTierStrict, resolveActorMode } from "../env.js";
import * as Backup from "../files/Backup.js";
import * as Download from "../files/Download.js";
import * as Extract from "../files/Extract.js";
import * as Files from "../files/Files.js";
import * as Workspace from "../files/Workspace.js";
import * as Writers from "../files/Writers.js";
import * as Mcp from "../mcp/Mcp.js";
import * as Embeddings from "../memory/Embeddings.js";
import * as Memory from "../memory/Memory.js";
import * as Guards from "../runtime/Guards.js";
import * as Subagents from "../runtime/Subagents.js";
import * as Models from "../runtime/Models.js";
import * as Djs from "../runtime/Djs.js";
import * as SandboxGovernor from "../runtime/SandboxGovernor.js";
import * as PackageActors from "../packages/Actors.js";
import * as PackageInstaller from "../packages/Installer.js";
import * as PackageManager from "../packages/Manager.js";
import * as PackageRegistry from "../packages/Registry.js";
import * as PackageRuntime from "../packages/Runtime.js";
import * as PackageValidator from "../packages/Validator.js";
import {
  createVirtualActorDispatcher,
  type VirtualActorDispatcher,
} from "../packages/VirtualActors.js";
import * as ScriptJournal from "../runtime/script-journal.js";
import * as Scripts from "../runtime/Scripts.js";
import * as ArchiveD1 from "../storage/ArchiveD1.js";
import * as Artifacts from "../storage/Artifacts.js";
import * as ArtifactLiveStore from "../storage/ArtifactLiveStore.js";
import * as Deliverables from "../storage/Deliverables.js";
import * as PackedBlobStore from "../storage/PackedBlobStore.js";
import * as Schema from "../storage/Schema.js";
import * as Settings from "../storage/Settings.js";
import * as Surfaces from "../storage/Surfaces.js";
import * as Tasks from "../storage/Tasks.js";
import * as Vault from "../storage/Vault.js";
import * as Visuals from "../storage/Visuals.js";
import * as WorkflowBridge from "../workflows/WorkflowBridge.js";
import { DoEnv } from "./DoEnv.js";
import { DoStorage } from "./DoStorage.js";
import * as IsolateMemoryBudget from "./IsolateMemoryBudget.js";

export interface DomainLayerOptions {
  /** Optional shared virtual actor dispatcher used when `resolveActorMode(env) === "virtual"`. */
  readonly virtualActorDispatcher?: VirtualActorDispatcher;
}

/** Packs chat journals into one ring row per session when strict free-tier mode is explicitly configured. */
const chatLogLayer = Layer.unwrap(
  Effect.gen(function* () {
    const env = yield* DoEnv;
    const configured = typeof env.CF_FREE_TIER_MODE === "string" && env.CF_FREE_TIER_MODE.trim() !== "";
    return configured && isFreeTierStrict(env) ? ChatLog.layerWith({ ring: true }) : ChatLog.layer;
  }),
);

/** Services that need only the platform. */
const Base = Layer.mergeAll(
  Artifacts.layer,
  PackedBlobStore.layer,
  ArchiveD1.layer,
  WorkflowBridge.layer,
  Settings.layer,
  Tasks.layer,
  Deliverables.layer,
  Surfaces.layer,
  Visuals.layer,
  Vault.layer,
  Guards.layer,
  Threads.layer,
  chatLogLayer,
  Steps.layer,
  Notes.layer,
  Reports.layer,
  McpOAuth.layer,
  Workspace.layer,
  Extract.layer,
  Backup.layer,
  ScriptJournal.layer,
  SandboxGovernor.layer,
  IsolateMemoryBudget.layer,
);

/** Services built on the base tier. */
const Features = Layer.mergeAll(
  ArtifactLiveStore.layer,
  Mcp.layer,
  Embeddings.layer,
  Skills.layer,
  Files.layer,
  Followups.layer,
  Subagents.layer,
  Models.layer,
  Pipelines.layer,
  Push.layer,
);

const makePackageActorsLayer = (options?: DomainLayerOptions) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const env = yield* DoEnv;
      if (resolveActorMode(env) === "dedicated") {
        return PackageActors.layer;
      }
      if (options?.virtualActorDispatcher) {
        return PackageActors.layerWithDispatcher(options.virtualActorDispatcher);
      }
      const { sql } = yield* DoStorage;
      return PackageActors.layerWithDispatcher(createVirtualActorDispatcher({ sql }));
    }),
  );

/** Services built on the composite tier. */
const Top = Layer.mergeAll(Catalog.layer, Djs.layer, PackageInstaller.layer);

const Hooks = Layer.mergeAll(Webhooks.layer, PackageManager.layer, Scripts.layer);

const Automation = Routines.layer;

/** Builds the domain service layer for a Durable Object with mode-aware package actor placement. */
export const makeDomainLayer = (options?: DomainLayerOptions) => {
  const Composite = Layer.mergeAll(
    Email.layer,
    Conversations.layer,
    Memory.layer,
    Plugins.layer,
    Writers.layer,
    Download.layer,
    PackageRegistry.layer,
    PackageValidator.layer,
    PackageRuntime.layer,
    makePackageActorsLayer(options),
  );
  return Automation.pipe(
    Layer.provideMerge(Hooks),
    Layer.provideMerge(Top),
    Layer.provideMerge(Composite),
    Layer.provideMerge(Features),
    Layer.provideMerge(Base),
    Layer.provide(Schema.layer),
  );
};

/** Every domain service, built lazily per Durable Object. Requires only the platform services; the schema is ensured first. */
export const DomainLayer = makeDomainLayer();
