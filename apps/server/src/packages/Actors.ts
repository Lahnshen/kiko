import type { PackageActorRecord, PackageId } from "@kiko/protocol/packages";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import type {
  ActorStatus,
  CallActorInput,
  CallActorResult,
  DestroyActorResult,
  InitActorInput,
  InitActorResult,
} from "../do/TockActorDO.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DoStorage } from "../platform/DoStorage.js";
import { PackageActorError } from "./errors.js";
import { ensurePackageTablesOnce } from "./schema.js";

export function actorDoName(owner: string, packageId: string, actorId: string): string {
  return `actor:${owner}:${packageId}:${actorId}`;
}

/** Free-tier actor ceilings: active actors per package and per owner (TockDO is owner-scoped). */
export const MAX_ACTORS_PER_PACKAGE = 4;
export const MAX_ACTORS_PER_OWNER = 8;

export interface ActorStub {
  readonly initActor: (input: InitActorInput) => Promise<InitActorResult>;
  readonly callActor: (input: CallActorInput) => Promise<CallActorResult>;
  readonly getStatus: () => Promise<ActorStatus>;
  readonly destroyActor: () => Promise<DestroyActorResult>;
}

export interface ActorNamespace {
  readonly idFromName: (name: string) => DurableObjectId;
  readonly get: (id: DurableObjectId) => ActorStub;
}

export interface ActorDispatcher {
  readonly getStub: (doName: string) => ActorStub;
}

export interface SpawnActorInput {
  readonly owner: string;
  readonly packageId: PackageId;
  readonly actorId: string;
  readonly label?: string;
  readonly serverSource: string;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly init?: Readonly<Record<string, unknown>>;
}

export interface SpawnActorResult extends PackageActorRecord {
  readonly created: boolean;
  readonly initResult?: unknown;
}

export interface CallPackageActorInput {
  readonly owner: string;
  readonly packageId: PackageId;
  readonly actorId: string;
  readonly action: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly serverSource?: string;
}

export interface DestroyPackageActorInput {
  readonly owner: string;
  readonly packageId: PackageId;
  readonly actorId: string;
}

export interface DestroyAllActorsInput {
  readonly owner: string;
  readonly packageId: PackageId;
}

export interface DestroyAllActorsResult {
  readonly destroyedCount: number;
  readonly actorIds: readonly string[];
}

export interface PackageActorStatusInput {
  readonly owner: string;
  readonly packageId: PackageId;
  readonly actorId: string;
}

export interface PackageActorsService {
  readonly spawn: (input: SpawnActorInput) => Effect.Effect<SpawnActorResult, PackageActorError>;
  readonly call: (input: CallPackageActorInput) => Effect.Effect<CallActorResult, PackageActorError>;
  readonly list: (packageId: PackageId) => Effect.Effect<readonly PackageActorRecord[]>;
  readonly status: (input: PackageActorStatusInput) => Effect.Effect<ActorStatus, PackageActorError>;
  readonly destroy: (
    input: DestroyPackageActorInput,
  ) => Effect.Effect<{ readonly destroyed: boolean }, PackageActorError>;
  readonly destroyAllForPackage: (
    input: DestroyAllActorsInput,
  ) => Effect.Effect<DestroyAllActorsResult, PackageActorError>;
}

export class PackageActors extends Context.Service<PackageActors, PackageActorsService>()(
  "@kiko/server/packages/Actors/PackageActors",
) {}

function isActorNamespace(value: unknown): value is ActorNamespace {
  return (
    Predicate.isObject(value) &&
    Predicate.hasProperty(value, "idFromName") &&
    Predicate.isFunction(value.idFromName) &&
    Predicate.hasProperty(value, "get") &&
    Predicate.isFunction(value.get)
  );
}

function resolveDispatcherFromEnv(env: unknown): ActorDispatcher | null {
  if (!Predicate.isObject(env) || !Predicate.hasProperty(env, "TOCK_ACTOR_DO")) {
    return null;
  }
  const binding = env.TOCK_ACTOR_DO;
  if (!isActorNamespace(binding)) return null;
  return {
    getStub: (doName) => binding.get(binding.idFromName(doName)),
  };
}

function mapActorRow(row: Record<string, unknown>): PackageActorRecord {
  const rawStatus = Predicate.isString(row.status) ? row.status : "active";
  const status: PackageActorRecord["status"] =
    rawStatus === "paused" || rawStatus === "archived" ? rawStatus : "active";
  return {
    actorId: Predicate.isString(row.actor_id) ? row.actor_id : "",
    packageId: Predicate.isString(row.package_id) ? row.package_id : "",
    label: Predicate.isString(row.label) ? row.label : "",
    status,
    createdAt: Predicate.isNumber(row.created_at) ? row.created_at : 0,
  };
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const makePackageActors = Effect.fnUntraced(function* (injectedDispatcher?: ActorDispatcher) {
  const { sql } = yield* DoStorage;
  const env = yield* DoEnv;

  const requireStub = Effect.fnUntraced(function* (
    owner: string,
    packageId: string,
    actorId: string,
  ): Effect.fn.Return<ActorStub, PackageActorError> {
    const dispatcher = injectedDispatcher ?? resolveDispatcherFromEnv(env);
    if (!dispatcher) {
      return yield* new PackageActorError({
        packageId,
        actorId,
        message: "actor_binding_unavailable: TOCK_ACTOR_DO binding is not configured",
      });
    }
    return dispatcher.getStub(actorDoName(owner, packageId, actorId));
  });

  const spawn = Effect.fn("PackageActors.spawn")(function* (
    input: SpawnActorInput,
  ): Effect.fn.Return<SpawnActorResult, PackageActorError> {
    const actorId = input.actorId.trim();
    const owner = input.owner.trim();
    if (!actorId || !owner) {
      return yield* new PackageActorError({
        packageId: input.packageId,
        actorId: input.actorId,
        message: "actor_invalid_identity",
      });
    }

    ensurePackageTablesOnce(sql);

    const existingRows = sql
      .exec(
        "SELECT actor_id, package_id, label, status, created_at FROM tock_package_actors WHERE actor_id = ?",
        actorId,
      )
      .toArray();
    const existing = existingRows[0] ? mapActorRow(existingRows[0]) : null;
    if (existing && existing.packageId !== input.packageId) {
      return yield* new PackageActorError({
        packageId: input.packageId,
        actorId,
        message: `actor_id_owned_by_other_package:${existing.packageId}`,
      });
    }

    if (!existing || existing.status !== "active") {
      const packageCountRows = sql
        .exec<{ readonly cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM tock_package_actors WHERE package_id = ? AND status = 'active'",
          input.packageId,
        )
        .toArray();
      const packageCount = Predicate.isNumber(packageCountRows[0]?.cnt) ? packageCountRows[0].cnt : 0;
      if (packageCount >= MAX_ACTORS_PER_PACKAGE) {
        return yield* new PackageActorError({
          packageId: input.packageId,
          actorId,
          message: `actor_limit_exceeded:package:max_${MAX_ACTORS_PER_PACKAGE}`,
        });
      }
      const ownerCountRows = sql
        .exec<{ readonly cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM tock_package_actors WHERE status = 'active'",
        )
        .toArray();
      const ownerCount = Predicate.isNumber(ownerCountRows[0]?.cnt) ? ownerCountRows[0].cnt : 0;
      if (ownerCount >= MAX_ACTORS_PER_OWNER) {
        return yield* new PackageActorError({
          packageId: input.packageId,
          actorId,
          message: `actor_limit_exceeded:owner:max_${MAX_ACTORS_PER_OWNER}`,
        });
      }
    }

    const label = input.label ?? existing?.label ?? actorId;
    const stub = yield* requireStub(owner, input.packageId, actorId);
    const initialized = yield* Effect.tryPromise({
      try: () =>
        stub.initActor({
          owner,
          packageId: input.packageId,
          actorId,
          label,
          serverSource: input.serverSource,
          ...(input.config !== undefined ? { config: input.config } : {}),
          ...(input.init !== undefined ? { init: input.init } : {}),
        }),
      catch: (cause) =>
        new PackageActorError({
          packageId: input.packageId,
          actorId,
          message: `actor_spawn_failed:${errorMessage(cause)}`,
        }),
    });

    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      `INSERT INTO tock_package_actors (actor_id, package_id, label, status, created_at)
       VALUES (?, ?, ?, 'active', ?)
       ON CONFLICT(actor_id) DO UPDATE SET
         label = excluded.label,
         status = 'active'`,
      actorId,
      input.packageId,
      label,
      now,
    );

    const createdAt = existing ? existing.createdAt : now;
    return {
      actorId,
      packageId: input.packageId,
      label,
      status: "active",
      createdAt,
      created: initialized.created,
      ...(initialized.initResult !== undefined ? { initResult: initialized.initResult } : {}),
    };
  });

  const call = Effect.fn("PackageActors.call")(function* (
    input: CallPackageActorInput,
  ): Effect.fn.Return<CallActorResult, PackageActorError> {
    const actorId = input.actorId.trim();
    ensurePackageTablesOnce(sql);

    const rows = sql
      .exec(
        "SELECT actor_id, package_id, label, status, created_at FROM tock_package_actors WHERE actor_id = ? AND package_id = ?",
        actorId,
        input.packageId,
      )
      .toArray();
    if (!rows[0]) {
      return yield* new PackageActorError({
        packageId: input.packageId,
        actorId,
        message: "actor_not_found",
      });
    }

    const stub = yield* requireStub(input.owner, input.packageId, actorId);
    return yield* Effect.tryPromise({
      try: () =>
        stub.callActor({
          action: input.action,
          ...(input.args !== undefined ? { args: input.args } : {}),
          ...(input.serverSource !== undefined ? { serverSource: input.serverSource } : {}),
        }),
      catch: (cause) =>
        new PackageActorError({
          packageId: input.packageId,
          actorId,
          message: `actor_call_failed:${input.action}:${errorMessage(cause)}`,
        }),
    });
  });

  const list = Effect.fn("PackageActors.list")((packageId: PackageId) =>
    Effect.sync((): readonly PackageActorRecord[] => {
      ensurePackageTablesOnce(sql);
      const rows = sql
        .exec(
          "SELECT actor_id, package_id, label, status, created_at FROM tock_package_actors WHERE package_id = ? ORDER BY created_at ASC, actor_id ASC",
          packageId,
        )
        .toArray();
      return rows.map((row) => mapActorRow(row));
    }),
  );

  const status = Effect.fn("PackageActors.status")(function* (
    input: PackageActorStatusInput,
  ): Effect.fn.Return<ActorStatus, PackageActorError> {
    const stub = yield* requireStub(input.owner, input.packageId, input.actorId);
    return yield* Effect.tryPromise({
      try: () => stub.getStatus(),
      catch: (cause) =>
        new PackageActorError({
          packageId: input.packageId,
          actorId: input.actorId,
          message: `actor_status_failed:${errorMessage(cause)}`,
        }),
    });
  });

  const destroy = Effect.fn("PackageActors.destroy")(function* (
    input: DestroyPackageActorInput,
  ): Effect.fn.Return<{ readonly destroyed: boolean }, PackageActorError> {
    const actorId = input.actorId.trim();
    ensurePackageTablesOnce(sql);

    const rows = sql
      .exec(
        "SELECT actor_id FROM tock_package_actors WHERE actor_id = ? AND package_id = ?",
        actorId,
        input.packageId,
      )
      .toArray();
    if (!rows[0]) {
      return { destroyed: false };
    }

    const stub = yield* requireStub(input.owner, input.packageId, actorId);
    yield* Effect.tryPromise({
      try: () => stub.destroyActor(),
      catch: (cause) =>
        new PackageActorError({
          packageId: input.packageId,
          actorId,
          message: `actor_destroy_failed:${errorMessage(cause)}`,
        }),
    });

    sql.exec(
      "DELETE FROM tock_package_actors WHERE actor_id = ? AND package_id = ?",
      actorId,
      input.packageId,
    );
    return { destroyed: true };
  });

  const destroyAllForPackage = Effect.fn("PackageActors.destroyAllForPackage")(function* (
    input: DestroyAllActorsInput,
  ): Effect.fn.Return<DestroyAllActorsResult, PackageActorError> {
    ensurePackageTablesOnce(sql);
    const rows = sql
      .exec(
        "SELECT actor_id FROM tock_package_actors WHERE package_id = ? ORDER BY created_at ASC, actor_id ASC",
        input.packageId,
      )
      .toArray();
    if (rows.length === 0) {
      return { destroyedCount: 0, actorIds: [] };
    }

    const destroyedIds: string[] = [];
    const failures: Array<{ readonly actorId: string; readonly message: string }> = [];
    for (const row of rows) {
      const actorId = Predicate.isString(row.actor_id) ? row.actor_id : "";
      if (!actorId) continue;
      const stubResult = yield* requireStub(input.owner, input.packageId, actorId).pipe(Effect.result);
      if (Result.isFailure(stubResult)) {
        failures.push({ actorId, message: stubResult.failure.message });
        continue;
      }
      const destroyResult = yield* Effect.tryPromise({
        try: () => stubResult.success.destroyActor(),
        catch: (cause) => errorMessage(cause),
      }).pipe(Effect.result);
      if (Result.isFailure(destroyResult)) {
        failures.push({ actorId, message: destroyResult.failure });
        continue;
      }
      sql.exec(
        "DELETE FROM tock_package_actors WHERE actor_id = ? AND package_id = ?",
        actorId,
        input.packageId,
      );
      destroyedIds.push(actorId);
    }

    if (failures.length > 0) {
      const summary = failures.map((f) => `${f.actorId}:${f.message}`).join("; ");
      return yield* new PackageActorError({
        packageId: input.packageId,
        actorId: failures[0]!.actorId,
        message: `actor_destroy_all_failed:${summary}`,
      });
    }

    return {
      destroyedCount: destroyedIds.length,
      actorIds: destroyedIds,
    };
  });

  return PackageActors.of({
    spawn,
    call,
    list,
    status,
    destroy,
    destroyAllForPackage,
  });
});

export const layer = Layer.effect(PackageActors, makePackageActors());

export const layerWithDispatcher = (dispatcher: ActorDispatcher) =>
  Layer.effect(PackageActors, makePackageActors(dispatcher));
