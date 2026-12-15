import * as Effect from "effect/Effect";
import { DomainEvents } from "../../platform/DomainEvents.js";
import { ArtifactLiveStore } from "../../storage/ArtifactLiveStore.js";
import type { Payload } from "./types.js";

export const artifactHandlers = {
  "artifact.mcpGrants.list": Effect.fn("Rpc.artifact.mcpGrants.list")(function* (
    payload: Payload<"artifact.mcpGrants.list">,
  ) {
    const live = yield* ArtifactLiveStore;
    const grants = yield* live.listMcpGrants(payload.artifactId, true);
    return { grants };
  }),
  "artifact.mcpGrants.approve": Effect.fn("Rpc.artifact.mcpGrants.approve")(function* (
    payload: Payload<"artifact.mcpGrants.approve">,
  ) {
    const live = yield* ArtifactLiveStore;
    const events = yield* DomainEvents;
    const res = yield* live.approveMcpGrant({
      artifactId: payload.artifactId,
      server: payload.server,
      tools: payload.tools,
      grantedBy: "owner",
    });
    if (res.ok) {
      yield* events.announce("domain.changed", {
        domain: "artifacts",
        action: "upsert",
        id: payload.artifactId,
      });
    }
    return res;
  }),
  "artifact.mcpGrants.revoke": Effect.fn("Rpc.artifact.mcpGrants.revoke")(function* (
    payload: Payload<"artifact.mcpGrants.revoke">,
  ) {
    const live = yield* ArtifactLiveStore;
    const events = yield* DomainEvents;
    const res = yield* live.revokeMcpGrant({
      artifactId: payload.artifactId,
      server: payload.server,
      tool: payload.tool,
    });
    if (res.revoked) {
      yield* events.announce("domain.changed", {
        domain: "artifacts",
        action: "upsert",
        id: payload.artifactId,
      });
    }
    return res;
  }),
};
