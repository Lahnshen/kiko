import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import { PackageActors } from "../../packages/Actors.js";
import { PackageNotFound } from "../../packages/errors.js";
import { PackageManager } from "../../packages/Manager.js";
import { PackageRegistry } from "../../packages/Registry.js";
import { PackageRuntime } from "../../packages/Runtime.js";
import { DoInstance } from "../DoInstance.js";
import { asRpcFailure } from "./failure.js";
import type { Payload } from "./types.js";

export const packageHandlers = {
  "package.list": Effect.fn("Rpc.package.list")(function* (_payload: Payload<"package.list">) {
    const registry = yield* PackageRegistry;
    return yield* registry.list();
  }),
  "package.get": Effect.fn("Rpc.package.get")(function* (payload: Payload<"package.get">) {
    const registry = yield* PackageRegistry;
    return (yield* registry.get(payload.id)) ?? null;
  }),
  "package.resolve": Effect.fn("Rpc.package.resolve")(function* (payload: Payload<"package.resolve">) {
    const registry = yield* PackageRegistry;
    return yield* registry.resolve(payload.scope ?? "global");
  }),
  "package.toggle": Effect.fn("Rpc.package.toggle")(function* (payload: Payload<"package.toggle">) {
    const registry = yield* PackageRegistry;
    return yield* registry.toggle(payload.id, payload.enabled, payload.scope ?? "global").pipe(asRpcFailure);
  }),
  "package.patch": Effect.fn("Rpc.package.patch")(function* (payload: Payload<"package.patch">) {
    const registry = yield* PackageRegistry;
    return yield* registry
      .setPatch(payload.scope ?? "global", payload.targetId, payload.patch)
      .pipe(asRpcFailure);
  }),
  "package.deletePatch": Effect.fn("Rpc.package.deletePatch")(function* (payload: Payload<"package.deletePatch">) {
    const registry = yield* PackageRegistry;
    return { deleted: yield* registry.deletePatch(payload.scope ?? "global", payload.targetId) };
  }),
  "package.stateGet": Effect.fn("Rpc.package.stateGet")(function* (payload: Payload<"package.stateGet">) {
    const registry = yield* PackageRegistry;
    return yield* registry.getState(payload.id, payload.scope ?? "global").pipe(asRpcFailure);
  }),
  "package.statePatch": Effect.fn("Rpc.package.statePatch")(function* (payload: Payload<"package.statePatch">) {
    const registry = yield* PackageRegistry;
    return yield* registry
      .patchState(payload.id, payload.value, {
        scope: payload.scope ?? "global",
        ...(payload.expectedVersion !== undefined ? { expectedVersion: payload.expectedVersion } : {}),
      })
      .pipe(asRpcFailure);
  }),
  "package.call": Effect.fn("Rpc.package.call")(function* (payload: Payload<"package.call">) {
    const manager = yield* PackageManager;
    const { owner } = yield* DoInstance;
    return yield* manager
      .callAction({
        packageId: payload.id,
        action: payload.action,
        args: payload.args,
        channelId: payload.channelId ?? null,
        bridge: { owner: owner() },
      })
      .pipe(asRpcFailure);
  }),
  "package.install": Effect.fn("Rpc.package.install")(function* (payload: Payload<"package.install">) {
    const manager = yield* PackageManager;
    return yield* manager
      .installFromRef({
        ref: payload.ref,
        approvePermissions: payload.approvePermissions,
        enabled: payload.enabled,
        autoUpdate: payload.autoUpdate,
        marketplaceIndexUrl: payload.marketplaceIndexUrl,
        npmRegistryUrl: payload.npmRegistryUrl,
        expectedSha256: payload.expectedSha256,
      })
      .pipe(asRpcFailure);
  }),
  "package.upload": Effect.fn("Rpc.package.upload")(function* (payload: Payload<"package.upload">) {
    const manager = yield* PackageManager;
    const decoded = Base64.decode(payload.contentBase64);
    if (decoded._tag === "Failure") {
      return yield* Effect.fail({ code: "invalid_base64", message: "Invalid base64 archive payload." }).pipe(
        asRpcFailure,
      );
    }
    return yield* manager
      .installFromBytes({
        bytes: decoded.success,
        sourceRef: payload.filename ?? null,
        approvePermissions: payload.approvePermissions,
        enabled: payload.enabled,
        autoUpdate: payload.autoUpdate,
      })
      .pipe(asRpcFailure);
  }),
  "package.checkUpdates": Effect.fn("Rpc.package.checkUpdates")(function* (payload: Payload<"package.checkUpdates">) {
    const manager = yield* PackageManager;
    return yield* manager
      .checkUpdates({
        marketplaceIndexUrl: payload.marketplaceIndexUrl,
        npmRegistryUrl: payload.npmRegistryUrl,
      })
      .pipe(asRpcFailure);
  }),
  "package.update": Effect.fn("Rpc.package.update")(function* (payload: Payload<"package.update">) {
    const manager = yield* PackageManager;
    return yield* manager
      .update({
        id: payload.id,
        approveEscalation: payload.approveEscalation,
        marketplaceIndexUrl: payload.marketplaceIndexUrl,
        npmRegistryUrl: payload.npmRegistryUrl,
      })
      .pipe(asRpcFailure);
  }),
  "package.rollback": Effect.fn("Rpc.package.rollback")(function* (payload: Payload<"package.rollback">) {
    const manager = yield* PackageManager;
    return yield* manager.rollback(payload.id).pipe(asRpcFailure);
  }),
  "package.uninstall": Effect.fn("Rpc.package.uninstall")(function* (payload: Payload<"package.uninstall">) {
    const manager = yield* PackageManager;
    const { owner } = yield* DoInstance;
    return yield* manager.uninstall(payload.id, owner()).pipe(asRpcFailure);
  }),
  "package.actors": Effect.fn("Rpc.package.actors")(function* (payload: Payload<"package.actors">) {
    const manager = yield* PackageManager;
    return yield* manager.listActors(payload.id);
  }),
  "package.diagnostics": Effect.fn("Rpc.package.diagnostics")(function* (payload: Payload<"package.diagnostics">) {
    const registry = yield* PackageRegistry;
    const runtime = yield* PackageRuntime;
    const actors = yield* PackageActors;
    const record = yield* registry.get(payload.id);
    if (!record) {
      return yield* Effect.fail(new PackageNotFound({ packageId: payload.id })).pipe(asRpcFailure);
    }
    const [circuit, actorList] = yield* Effect.all([
      runtime.getCircuitState(payload.id),
      actors.list(payload.id),
    ]);
    return {
      packageId: record.id,
      activeVersion: record.activeVersion,
      previousVersion: record.previousVersion,
      enabled: record.enabled,
      trust: record.trust,
      failureCount: record.failureCount,
      lastError: record.lastError,
      circuit,
      actors: actorList,
      grantedPermissions: record.grantedPermissions,
    };
  }),
  "package.resetCircuit": Effect.fn("Rpc.package.resetCircuit")(function* (payload: Payload<"package.resetCircuit">) {
    const registry = yield* PackageRegistry;
    const runtime = yield* PackageRuntime;
    yield* registry.resetFailures(payload.id).pipe(asRpcFailure);
    yield* runtime.resetCircuit(payload.id);
    const circuit = yield* runtime.getCircuitState(payload.id);
    return {
      ok: true as const,
      packageId: payload.id,
      circuit,
    };
  }),
};
