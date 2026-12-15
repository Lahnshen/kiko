import * as Effect from "effect/Effect";
import { exportArtifactBundle, importArtifactBundle } from "../../files/artifact-bundle.js";
import { base64ToBytes, bytesToBase64 } from "../../lib/crypto.js";
import { DomainEvents } from "../../platform/DomainEvents.js";
import {
  buildArtifactToolCatalog,
  runArtifactServerAction,
} from "../../runtime/artifact-tool-registry.js";
import { Djs } from "../../runtime/Djs.js";
import { ArtifactLiveStore } from "../../storage/ArtifactLiveStore.js";
import { Artifacts } from "../../storage/Artifacts.js";
import { Vault } from "../../storage/Vault.js";
import { asRpcFailure, toRpcFailure } from "./failure.js";
import type { Payload } from "./types.js";

export const artifactHandlers = {
  "artifact.tools": Effect.fn("Rpc.artifact.tools")(function* (payload: Payload<"artifact.tools">) {
    const artifacts = yield* Artifacts;
    const tools = yield* buildArtifactToolCatalog(
      { artifacts },
      {
        query: payload.query,
        artifactId: payload.artifactId,
        slug: payload.slug,
      },
    );
    return { tools };
  }),
  "artifact.callTool": Effect.fn("Rpc.artifact.callTool")(function* (
    payload: Payload<"artifact.callTool">,
  ) {
    const artifacts = yield* Artifacts;
    const artifactLive = yield* ArtifactLiveStore;
    const djs = yield* Djs;
    const vault = yield* Vault;
    const events = yield* DomainEvents;
    return yield* runArtifactServerAction(
      {
        artifacts,
        artifactLive,
        djs,
        vault,
        emitEvent: (event) => events.announce("artifact.event", event),
      },
      {
        toolName: payload.toolName,
        artifactId: payload.artifactId,
        slug: payload.slug,
        action: payload.action,
        args: payload.args,
        requestId: payload.requestId,
      },
    );
  }),
  "artifact.exportBundle": Effect.fn("Rpc.artifact.exportBundle")(function* (
    payload: Payload<"artifact.exportBundle">,
  ) {
    const exported = yield* exportArtifactBundle(payload.artifactId, {
      revisionId: payload.revisionId,
      includeSchemaMigrations: payload.includeSchemaMigrations,
    });
    if (!exported) {
      return yield* toRpcFailure(new Error(`artifact_not_found:${payload.artifactId}`));
    }
    return {
      ok: true as const,
      filename: exported.filename,
      contentBase64: bytesToBase64(exported.bytes),
      manifest: exported.manifest,
    };
  }),
  "artifact.importBundle": Effect.fn("Rpc.artifact.importBundle")(function* (
    payload: Payload<"artifact.importBundle">,
  ) {
    const bytes = yield* Effect.try({
      try: () => base64ToBytes(payload.contentBase64),
      catch: toRpcFailure,
    });
    const imported = yield* importArtifactBundle(bytes, {
      title: payload.title,
      description: payload.description,
      activateTriggers: payload.activateTriggers,
      forkFromId: payload.forkFromId,
    }).pipe(asRpcFailure);
    return { ok: true as const, ...imported };
  }),
};
