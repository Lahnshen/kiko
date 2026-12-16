import {
  PACKAGE_LIMITS,
  type PackageId,
  type PackageRecord,
  type PackageScope,
  type PackageStateSnapshot,
  type ResolvedPackageEntry,
  type ResolvedProfile,
} from "@kiko/protocol/packages";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { DomainEvents } from "../platform/DomainEvents.js";
import { encodeJson } from "../platform/Json.js";
import { PackageConflict, PackageInvalid, PackageNotFound } from "./errors.js";
import { DEFAULT_EXCLUSIVE_SLOTS } from "./InBox.js";
import {
  decodePatchJson,
  decodeScope,
  decodeUnknownJson,
  readAllPackagesSql,
  readPackageByIdSql,
  USER_PIN_PARENT,
  utf8,
  type PatchPackageStateOptions,
  type RawPatchRow,
  type RawStateRow,
  type UninstallPackageResult,
} from "./registry-sql.js";
import { resolveProfile } from "./Resolver.js";
import { dropPackageTables } from "./SqlSandbox.js";

export interface RegistryLifecycleDeps {
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  readonly events: DomainEvents["Service"];
  readonly ensureReady: () => Effect.Effect<void>;
  readonly invalidateCache: Effect.Effect<void>;
  readonly withLock: <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly getKnownFailureCount: (id: PackageId) => number | undefined;
  readonly setKnownFailureCount: (id: PackageId, count: number) => void;
  readonly clearPackageCaches: (id: PackageId) => void;
  readonly clearRevisionCacheForPackage: (id: PackageId) => void;
  readonly setActiveVersion: (id: PackageId, version: string) => void;
}

export function createRegistryLifecycleOps(deps: RegistryLifecycleDeps) {
  const {
    storage,
    sql,
    events,
    ensureReady,
    invalidateCache,
    withLock,
    getKnownFailureCount,
    setKnownFailureCount,
    clearPackageCaches,
    clearRevisionCacheForPackage,
    setActiveVersion,
  } = deps;
  const readPackageById = (id: PackageId) => readPackageByIdSql(sql, id);

  const uninstall = Effect.fn("PackageRegistry.uninstall")(function* (
    id: PackageId,
  ): Effect.fn.Return<UninstallPackageResult, PackageNotFound | PackageConflict> {
    yield* ensureReady();
    return yield* withLock(
      id,
      Effect.gen(function* () {
        const rootRow = sql
          .exec<{ readonly id: string; readonly kind: string }>(
            `SELECT id, kind FROM tock_packages WHERE id = ?`,
            id,
          )
          .toArray()[0];
        if (!rootRow) return yield* new PackageNotFound({ packageId: id });
        if (rootRow.kind === "in_box") {
          return yield* new PackageConflict({
            code: "cannot_uninstall_in_box",
            message: `Built-in package ${id} cannot be uninstalled; disable it instead`,
            packageId: id,
          });
        }

        const hasSecretsTable =
          sql
            .exec<{ readonly name: string }>(
              `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tock_secrets'`,
            )
            .toArray().length > 0;

        const result = storage.transactionSync(() => {
          const queue: PackageId[] = [id];
          const removedIds: PackageId[] = [];
          const removedSet = new Set<PackageId>();
          const droppedTables: string[] = [];
          let removedSecrets = 0;

          while (queue.length > 0) {
            const currentId = queue.shift()!;
            if (removedSet.has(currentId)) continue;

            const pkgRow = sql
              .exec<{ readonly kind: string }>(`SELECT kind FROM tock_packages WHERE id = ?`, currentId)
              .toArray()[0];
            if (!pkgRow || pkgRow.kind === "in_box") continue;

            const children = sql
              .exec<{ readonly child_id: string; readonly pinned_by_user: number }>(
                `SELECT child_id, pinned_by_user FROM tock_package_deps WHERE parent_id = ?`,
                currentId,
              )
              .toArray();

            for (const child of children) {
              if (Number(child.pinned_by_user) !== 0) {
                sql.exec(
                  `INSERT OR IGNORE INTO tock_package_deps (parent_id, child_id, version_range, pinned_by_user)
                   VALUES (?, ?, '*', 1)`,
                  USER_PIN_PARENT,
                  child.child_id,
                );
              }
            }

            sql.exec(`DELETE FROM tock_package_deps WHERE parent_id = ?`, currentId);
            sql.exec(`DELETE FROM tock_package_deps WHERE child_id = ?`, currentId);

            for (const child of children) {
              if (Number(child.pinned_by_user) !== 0) continue;
              const refRow = sql
                .exec<{ readonly cnt: number }>(
                  `SELECT COUNT(*) AS cnt FROM tock_package_deps WHERE child_id = ?`,
                  child.child_id,
                )
                .toArray()[0];
              if (Number(refRow?.cnt ?? 0) === 0) {
                queue.push(child.child_id);
              }
            }

            const { dropped } = dropPackageTables(sql, currentId);
            droppedTables.push(...dropped);

            sql.exec(`DELETE FROM tock_package_state WHERE package_id = ?`, currentId);
            sql.exec(`DELETE FROM tock_package_actors WHERE package_id = ?`, currentId);
            sql.exec(`DELETE FROM tock_package_patches WHERE target_id = ?`, currentId);

            const slotPatches = sql
              .exec<RawPatchRow>(
                `SELECT scope, target_id, patch_json, updated_at
                 FROM tock_package_patches
                 WHERE substr(target_id, 1, 5) = 'slot:'`,
              )
              .toArray();
            for (const sp of slotPatches) {
              if (decodePatchJson(sp.patch_json).slotWinner === currentId) {
                sql.exec(
                  `DELETE FROM tock_package_patches WHERE scope = ? AND target_id = ?`,
                  sp.scope,
                  sp.target_id,
                );
              }
            }

            sql.exec(`DELETE FROM tock_package_revisions WHERE package_id = ?`, currentId);
            sql.exec(`DELETE FROM tock_packages WHERE id = ?`, currentId);

            if (hasSecretsTable) {
              const secretPrefix = `pkg:${currentId}:`;
              const secretCursor = sql.exec(
                `DELETE FROM tock_secrets WHERE substr(name, 1, ?) = ?`,
                secretPrefix.length,
                secretPrefix,
              );
              removedSecrets += secretCursor.rowsWritten;
            }

            removedSet.add(currentId);
            removedIds.push(currentId);
          }

          return { removedIds, droppedTables, removedSecrets };
        });

        for (const removedId of result.removedIds) {
          clearPackageCaches(removedId);
        }
        yield* invalidateCache;
        yield* events.changed("packages", { action: "delete", id });
        return result;
      }),
    );
  });

  const getState = Effect.fn("PackageRegistry.getState")(function* (
    packageId: PackageId,
    scope: PackageScope = "global",
  ): Effect.fn.Return<PackageStateSnapshot, PackageNotFound> {
    yield* ensureReady();
    const pkg = readPackageById(packageId);
    if (!pkg) return yield* new PackageNotFound({ packageId });

    const row = sql
      .exec<RawStateRow>(
        `SELECT version, value_json, updated_at
         FROM tock_package_state
         WHERE package_id = ? AND scope = ?`,
        packageId,
        scope,
      )
      .toArray()[0];

    if (!row) {
      return {
        packageId,
        scope,
        version: 0,
        value: pkg.manifest.tock.state?.default ?? null,
        updatedAt: 0,
      };
    }

    return {
      packageId,
      scope,
      version: Number(row.version),
      value: decodeUnknownJson(row.value_json),
      updatedAt: Number(row.updated_at),
    };
  });

  const patchState = Effect.fn("PackageRegistry.patchState")(function* (
    packageId: PackageId,
    value: unknown,
    opts?: PatchPackageStateOptions,
  ): Effect.fn.Return<PackageStateSnapshot, PackageNotFound | PackageInvalid | PackageConflict> {
    yield* ensureReady();
    const scope: PackageScope = opts?.scope ?? "global";
    if (Option.isNone(decodeScope(scope))) {
      return yield* new PackageInvalid({
        code: "invalid_scope",
        message: `Invalid package state scope "${scope}"`,
        packageId,
      });
    }

    const normalizedValue = value === undefined ? null : value;
    const valueJson = yield* encodeJson(normalizedValue);
    const byteLength = utf8.encode(valueJson).byteLength;
    if (byteLength > PACKAGE_LIMITS.maxStateBytes) {
      return yield* new PackageInvalid({
        code: "state_too_large",
        message: `Package state payload (${byteLength} bytes) exceeds limit (${PACKAGE_LIMITS.maxStateBytes} bytes)`,
        packageId,
      });
    }

    return yield* withLock(
      packageId,
      Effect.gen(function* () {
        const exists = sql
          .exec<{ readonly id: string }>(`SELECT id FROM tock_packages WHERE id = ?`, packageId)
          .toArray()[0];
        if (!exists) return yield* new PackageNotFound({ packageId });

        const now = yield* Clock.currentTimeMillis;
        const outcome = storage.transactionSync(
          ():
            | { readonly ok: true; readonly version: number; readonly updatedAt: number; readonly changed: boolean }
            | { readonly ok: false; readonly currentVersion: number } => {
            const row = sql
              .exec<{ readonly version: number; readonly value_json: string; readonly updated_at: number }>(
                `SELECT version, value_json, updated_at FROM tock_package_state WHERE package_id = ? AND scope = ?`,
                packageId,
                scope,
              )
              .toArray()[0];
            const currentVersion = row ? Number(row.version) : 0;
            if (opts?.expectedVersion !== undefined && opts.expectedVersion !== currentVersion) {
              return { ok: false, currentVersion };
            }
            if (row && row.value_json === valueJson) {
              return {
                ok: true,
                version: currentVersion,
                updatedAt: Number(row.updated_at),
                changed: false,
              };
            }
            const nextVersion = currentVersion + 1;
            sql.exec(
              `INSERT INTO tock_package_state (package_id, scope, version, value_json, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(package_id, scope) DO UPDATE SET
                 version = excluded.version,
                 value_json = excluded.value_json,
                 updated_at = excluded.updated_at`,
              packageId,
              scope,
              nextVersion,
              valueJson,
              now,
            );
            return { ok: true, version: nextVersion, updatedAt: now, changed: true };
          },
        );

        if (!outcome.ok) {
          return yield* new PackageConflict({
            code: "state_version_conflict",
            message: `Expected state version ${opts?.expectedVersion}, but current version is ${outcome.currentVersion}`,
            packageId,
          });
        }

        const snapshot: PackageStateSnapshot = {
          packageId,
          scope,
          version: outcome.version,
          value: normalizedValue,
          updatedAt: outcome.updatedAt,
        };
        if (outcome.changed) {
          yield* events.announce("package.state.changed", snapshot);
        }
        return snapshot;
      }),
    );
  });

  const recordFailure = Effect.fn("PackageRegistry.recordFailure")(function* (
    id: PackageId,
    error: string,
  ): Effect.fn.Return<PackageRecord, PackageNotFound> {
    yield* ensureReady();
    return yield* withLock(
      id,
      Effect.gen(function* () {
        const row = sql
          .exec<{ readonly failure_count: number }>(
            `SELECT failure_count FROM tock_packages WHERE id = ?`,
            id,
          )
          .toArray()[0];
        if (!row) return yield* new PackageNotFound({ packageId: id });
        const nextFailureCount = Number(row.failure_count) + 1;

        const now = yield* Clock.currentTimeMillis;
        sql.exec(
          `UPDATE tock_packages
           SET failure_count = ?,
               last_error = ?,
               updated_at = ?
           WHERE id = ?`,
          nextFailureCount,
          error,
          now,
          id,
        );
        setKnownFailureCount(id, nextFailureCount);
        yield* invalidateCache;
        yield* events.changed("packages", { action: "upsert", id });
        return readPackageById(id)!;
      }),
    );
  });

  const clearFailuresIfNonZero = Effect.fn("PackageRegistry.clearFailuresIfNonZero")(function* (
    id: PackageId,
  ) {
    yield* ensureReady();
    if (getKnownFailureCount(id) === 0) return;
    return yield* withLock(
      id,
      Effect.gen(function* () {
        if (getKnownFailureCount(id) === 0) return;
        const row = sql
          .exec<{ readonly failure_count: number; readonly last_error: string | null }>(
            `SELECT failure_count, last_error FROM tock_packages WHERE id = ?`,
            id,
          )
          .toArray()[0];
        if (!row) return;
        if (Number(row.failure_count) === 0 && row.last_error === null) {
          setKnownFailureCount(id, 0);
          return;
        }

        const now = yield* Clock.currentTimeMillis;
        sql.exec(
          `UPDATE tock_packages
           SET failure_count = 0,
               last_error = NULL,
               updated_at = ?
           WHERE id = ?`,
          now,
          id,
        );
        setKnownFailureCount(id, 0);
        yield* invalidateCache;
        yield* events.changed("packages", { action: "upsert", id });
      }),
    );
  });

  const resetFailures = Effect.fn("PackageRegistry.resetFailures")(function* (
    id: PackageId,
  ): Effect.fn.Return<PackageRecord, PackageNotFound> {
    yield* ensureReady();
    return yield* withLock(
      id,
      Effect.gen(function* () {
        const row = sql
          .exec<{ readonly failure_count: number; readonly last_error: string | null }>(
            `SELECT failure_count, last_error FROM tock_packages WHERE id = ?`,
            id,
          )
          .toArray()[0];
        if (!row) return yield* new PackageNotFound({ packageId: id });
        if (Number(row.failure_count) === 0 && row.last_error === null) {
          setKnownFailureCount(id, 0);
          return readPackageById(id)!;
        }

        const now = yield* Clock.currentTimeMillis;
        sql.exec(
          `UPDATE tock_packages
           SET failure_count = 0,
               last_error = NULL,
               updated_at = ?
           WHERE id = ?`,
          now,
          id,
        );
        setKnownFailureCount(id, 0);
        yield* invalidateCache;
        yield* events.changed("packages", { action: "upsert", id });
        return readPackageById(id)!;
      }),
    );
  });


  const rollback = Effect.fn("PackageRegistry.rollback")(function* (
    id: PackageId,
  ): Effect.fn.Return<PackageRecord, PackageNotFound | PackageConflict> {
    yield* ensureReady();
    return yield* withLock(
      id,
      Effect.gen(function* () {
        const current = sql
          .exec<{
            readonly active_version: string;
            readonly previous_version: string | null;
          }>(`SELECT active_version, previous_version FROM tock_packages WHERE id = ?`, id)
          .toArray()[0];

        if (!current) return yield* new PackageNotFound({ packageId: id });
        if (!current.previous_version) {
          return yield* new PackageConflict({
            code: "no_previous_version",
            message: `Package ${id} has no previous version available for rollback`,
            packageId: id,
          });
        }

        const prevRev = sql
          .exec<{ readonly permissions_json: string }>(
            `SELECT permissions_json FROM tock_package_revisions WHERE package_id = ? AND version = ?`,
            id,
            current.previous_version,
          )
          .toArray()[0];
        if (!prevRev) {
          return yield* new PackageNotFound({
            packageId: id,
            detail: `revision:${current.previous_version}`,
          });
        }

        const now = yield* Clock.currentTimeMillis;
        storage.transactionSync(() => {
          sql.exec(
            `UPDATE tock_packages
             SET active_version = ?,
                 previous_version = ?,
                 granted_permissions_json = ?,
                 failure_count = 0,
                 last_error = NULL,
                 updated_at = ?
             WHERE id = ?`,
            current.previous_version,
            current.active_version,
            prevRev.permissions_json,
            now,
            id,
          );
        });

        clearRevisionCacheForPackage(id);
        setKnownFailureCount(id, 0);
        setActiveVersion(id, current.previous_version);
        yield* invalidateCache;
        yield* events.changed("packages", { action: "upsert", id });
        return readPackageById(id)!;
      }),
    );
  });

  const resolveSafeMode = Effect.fn("PackageRegistry.resolveSafeMode")(function* (
    scope: PackageScope,
    epoch: number,
  ): Effect.fn.Return<ResolvedProfile> {
    yield* ensureReady();
    const allPackages = readAllPackagesSql(sql);
    const inBoxRecords = allPackages
      .filter((pkg) => pkg.kind === "in_box")
      .map((pkg) => ({ ...pkg, enabled: true, failureCount: 0 }));
    const baseProfile = resolveProfile({
      scope,
      epoch,
      packages: inBoxRecords,
      patches: [],
      safeMode: true,
    });
    const externalEntries: ResolvedPackageEntry[] = allPackages
      .filter((pkg) => pkg.kind !== "in_box")
      .sort((a, b) => a.installedAt - b.installedAt || a.id.localeCompare(b.id))
      .map((pkg, idx) => ({
        id: pkg.id,
        kind: pkg.kind,
        version: pkg.activeVersion,
        enabled: false,
        degraded: pkg.failureCount >= PACKAGE_LIMITS.circuitBreakerConsecutiveFailures,
        order: 2000 + idx,
        config: {},
        manifest: pkg.manifest,
        grantedPermissions: pkg.grantedPermissions,
      }));
    const exclusiveSlots: Record<string, PackageId> = {};
    for (const [slot, winnerId] of Object.entries(DEFAULT_EXCLUSIVE_SLOTS)) {
      if (winnerId !== undefined) exclusiveSlots[slot] = winnerId;
    }
    const packages = [...baseProfile.packages, ...externalEntries];
    const disabledIds = packages
      .filter((pkg) => !pkg.enabled)
      .map((pkg) => pkg.id)
      .sort();
    return { scope, epoch, packages, exclusiveSlots, disabledIds };
  });

  const previewUninstall = Effect.fn("PackageRegistry.previewUninstall")(function* (
    id: PackageId,
  ): Effect.fn.Return<readonly PackageId[], PackageNotFound | PackageConflict> {
    yield* ensureReady();
    const rootRow = sql
      .exec<{ readonly id: string; readonly kind: string }>(
        `SELECT id, kind FROM tock_packages WHERE id = ?`,
        id,
      )
      .toArray()[0];
    if (!rootRow) return yield* new PackageNotFound({ packageId: id });
    if (rootRow.kind === "in_box") {
      return yield* new PackageConflict({
        code: "cannot_uninstall_in_box",
        message: `Built-in package ${id} cannot be uninstalled; disable it instead`,
        packageId: id,
      });
    }

    const kindById = new Map<string, string>(
      sql
        .exec<{ readonly id: string; readonly kind: string }>(`SELECT id, kind FROM tock_packages`)
        .toArray()
        .map((r) => [r.id, r.kind]),
    );
    const deps = sql
      .exec<{ readonly parent_id: string; readonly child_id: string; readonly pinned_by_user: number }>(
        `SELECT parent_id, child_id, pinned_by_user FROM tock_package_deps`,
      )
      .toArray()
      .map((r) => ({
        parentId: r.parent_id,
        childId: r.child_id,
        pinnedByUser: Number(r.pinned_by_user) !== 0,
      }));

    let remaining = deps;
    const queue: PackageId[] = [id];
    const removedIds: PackageId[] = [];
    const removedSet = new Set<PackageId>();

    while (queue.length > 0) {
      const currentId = queue.shift()!;
      if (removedSet.has(currentId)) continue;
      const kind = kindById.get(currentId);
      if (!kind || kind === "in_box") continue;

      const children = remaining.filter((d) => d.parentId === currentId);
      for (const child of children) {
        if (child.pinnedByUser) {
          const hasUserPin = remaining.some(
            (d) => d.parentId === USER_PIN_PARENT && d.childId === child.childId,
          );
          if (!hasUserPin) {
            remaining.push({ parentId: USER_PIN_PARENT, childId: child.childId, pinnedByUser: true });
          }
        }
      }

      remaining = remaining.filter((d) => d.parentId !== currentId && d.childId !== currentId);

      for (const child of children) {
        if (child.pinnedByUser) continue;
        const hasRefs = remaining.some((d) => d.childId === child.childId);
        if (!hasRefs) queue.push(child.childId);
      }

      removedSet.add(currentId);
      removedIds.push(currentId);
    }

    return removedIds;
  });

  return {
    rollback,
    uninstall,
    previewUninstall,
    resolveSafeMode,
    getState,
    patchState,
    recordFailure,
    resetFailures,
    clearFailuresIfNonZero,
  };
}
