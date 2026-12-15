import {
  diffPermissions,
  EMPTY_PERMISSIONS,
  PACKAGE_LIMITS,
  parsePackageIncludeSpec,
  type PackageId,
  type PackageManifest,
  type PackagePermissions,
  type PackageRecord,
  type PackageSource,
  type PackageTrust,
  type PackageUpdateCandidate,
  type PackageValidationReport,
} from "@kiko/protocol/packages";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  PackageConflict,
  PackageInvalid,
  PackageNotFound,
  PackagePermissionDenied,
  type PackageError,
} from "./errors.js";
import type { PackageInstaller, PreparedPackage } from "./Installer.js";
import type { CommitPackageDepInput, PackageRegistry } from "./Registry.js";
import { flattenBundleGraph, type FlattenedBundleGraph } from "./Resolver.js";
import type { PackageRuntime } from "./Runtime.js";

export const withPreviousPermissionDiff = (
  prepared: PreparedPackage,
  previousPermissions?: PackagePermissions,
): PreparedPackage => {
  if (previousPermissions === undefined) return prepared;
  const permissionDiff = diffPermissions(previousPermissions, prepared.manifest.tock.permissions);
  return {
    ...prepared,
    validationReport: {
      ...prepared.validationReport,
      permissionDiff,
    },
  };
};

export const validatePreparedForCommit = Effect.fnUntraced(function* (
  prepared: PreparedPackage,
  approvePermissions?: boolean,
): Effect.fn.Return<void, PackageInvalid | PackagePermissionDenied> {
  if (!prepared.validationReport.ok) {
    const first = prepared.validationReport.issues[0];
    return yield* new PackageInvalid({
      code: first?.code ?? "validation_failed",
      stage: first?.stage ?? "manifest",
      packageId: prepared.id,
      message: first?.message ?? "Package failed validation.",
    });
  }
  if (prepared.validationReport.permissionDiff.escalated && approvePermissions !== true) {
    return yield* new PackagePermissionDenied({
      packageId: prepared.id,
      capability: prepared.validationReport.permissionDiff.added.join(","),
      message: `Permission approval required for: ${prepared.validationReport.permissionDiff.added.join(", ")}`,
    });
  }
});

const childSourceRefFor = (
  source: PackageSource,
  childId: PackageId,
  versionRange: string,
): string | null => {
  if (source === "npm") return `npm:${childId}@${versionRange}`;
  if (source === "marketplace") {
    return versionRange === "*" ? `marketplace:${childId}` : `marketplace:${childId}@${versionRange}`;
  }
  return null;
};

export interface ResolvedBundlePlan {
  readonly flattened: FlattenedBundleGraph;
  readonly preparedById: ReadonlyMap<PackageId, PreparedPackage>;
}

/**
 * Recursively fetches and validates a multi-level bundle DAG before committing any SQLite rows.
 * Rejects invalid include specs, cycles, excessive nesting depth, SemVer conflicts, or unapproved
 * permission escalations atomically in preflight.
 */
export const resolveBundleDagFromRef = Effect.fn("PackageManager.resolveBundleDagFromRef")(
  function* (input: {
    readonly rootPrepared: PreparedPackage;
    readonly registry: PackageRegistry["Service"];
    readonly installer: PackageInstaller["Service"];
    readonly approvePermissions?: boolean;
    readonly marketplaceIndexUrl?: string;
    readonly npmRegistryUrl?: string;
    readonly maxDepth?: number;
  }): Effect.fn.Return<ResolvedBundlePlan, PackageError> {
    const maxDepth = input.maxDepth ?? PACKAGE_LIMITS.maxBundleDepth;
    const { rootPrepared, registry, installer } = input;
    yield* validatePreparedForCommit(rootPrepared, input.approvePermissions);

    const preparedById = new Map<PackageId, PreparedPackage>([[rootPrepared.id, rootPrepared]]);
    const catalog = new Map<PackageId, PackageManifest>([[rootPrepared.id, rootPrepared.manifest]]);
    const rawRootIncludes = rootPrepared.manifest.tock.includes ?? [];

    if (rawRootIncludes.length === 0) {
      const flattened = yield* flattenBundleGraph({
        rootId: rootPrepared.id,
        catalog,
        maxDepth,
      });
      return { flattened, preparedById };
    }

    const visited = new Set<PackageId>();
    const queue: Array<{ readonly id: PackageId; readonly source: PackageSource; readonly depth: number }> = [
      { id: rootPrepared.id, source: rootPrepared.source, depth: 0 },
    ];

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current.id)) continue;
      visited.add(current.id);

      const manifest = catalog.get(current.id)!;
      for (const rawInclude of manifest.tock.includes ?? []) {
        const parsed = parsePackageIncludeSpec(rawInclude);
        if (Option.isNone(parsed)) {
          return yield* new PackageInvalid({
            code: "invalid_include_spec",
            stage: "manifest",
            packageId: current.id,
            message: `Invalid include specifier "${rawInclude}".`,
          });
        }

        const { id: childId, range } = parsed.value;
        const childDepth = current.depth + 1;
        if (catalog.has(childId)) {
          continue;
        }
        if (childDepth > maxDepth) {
          return yield* new PackageConflict({
            code: "max_bundle_depth_exceeded",
            packageId: childId,
            message: `Bundle ${rootPrepared.id} exceeds maximum nesting depth ${maxDepth} at ${childId} (depth ${childDepth})`,
          });
        }

        const installed = yield* registry.get(childId);
        if (installed) {
          catalog.set(childId, installed.manifest);
          queue.push({ id: childId, source: installed.source, depth: childDepth });
          continue;
        }

        const childRef =
          childSourceRefFor(current.source, childId, range) ??
          childSourceRefFor(rootPrepared.source, childId, range);
        if (!childRef) {
          return yield* new PackageNotFound({
            packageId: childId,
            detail: `included_by:${current.id}`,
          });
        }

        const childPrepared = yield* installer.prepareFromRef(childRef, {
          marketplaceIndexUrl: input.marketplaceIndexUrl,
          npmRegistryUrl: input.npmRegistryUrl,
          expectedPackageId: childId,
        });
        if (childPrepared.id !== childId) {
          return yield* new PackageInvalid({
            code: "package_id_mismatch",
            stage: "manifest",
            packageId: childId,
            message: `Expected included package "${childId}", but archive declared "${childPrepared.id}".`,
          });
        }
        yield* validatePreparedForCommit(childPrepared, input.approvePermissions);

        preparedById.set(childId, childPrepared);
        catalog.set(childId, childPrepared.manifest);
        queue.push({ id: childId, source: childPrepared.source, depth: childDepth });
      }
    }

    const flattened = yield* flattenBundleGraph({
      rootId: rootPrepared.id,
      catalog,
      maxDepth,
    });
    return { flattened, preparedById };
  },
);

/**
 * Validates `includes` for local archive uploads (`installFromBytes`) against already-installed
 * packages using `flattenBundleGraph` and returns direct `tock_package_deps` rows to record.
 */
export const resolveBundleDepsFromInstalled = Effect.fn("PackageManager.resolveBundleDepsFromInstalled")(
  function* (input: {
    readonly prepared: PreparedPackage;
    readonly registry: PackageRegistry["Service"];
    readonly approvePermissions?: boolean;
    readonly maxDepth?: number;
  }): Effect.fn.Return<readonly CommitPackageDepInput[], PackageError> {
    const { prepared, registry } = input;
    yield* validatePreparedForCommit(prepared, input.approvePermissions);

    const rawIncludes = prepared.manifest.tock.includes ?? [];
    if (rawIncludes.length === 0) return [];

    const installed = yield* registry.list();
    const catalog = new Map<PackageId, PackageManifest>();
    for (const pkg of installed) {
      catalog.set(pkg.id, pkg.manifest);
    }
    catalog.set(prepared.id, prepared.manifest);

    const flattened = yield* flattenBundleGraph({
      rootId: prepared.id,
      catalog,
      maxDepth: input.maxDepth ?? PACKAGE_LIMITS.maxBundleDepth,
    });

    return flattened.edges
      .filter((edge) => edge.parentId === prepared.id)
      .map((edge) => ({
        childId: edge.childId,
        versionRange: edge.versionRange,
      }));
  },
);

export const commitPreparedPackage = Effect.fn("PackageManager.commitPreparedPackage")(function* (input: {
  readonly registry: PackageRegistry["Service"];
  readonly runtime: PackageRuntime["Service"];
  readonly prepared: PreparedPackage;
  readonly approvePermissions?: boolean;
  readonly enabled?: boolean;
  readonly autoUpdate?: boolean;
  readonly pinnedByUser?: boolean;
  readonly deps?: readonly CommitPackageDepInput[];
}): Effect.fn.Return<PackageRecord, PackageError> {
  yield* validatePreparedForCommit(input.prepared, input.approvePermissions);
  const granted: PackagePermissions = input.prepared.manifest.tock.permissions ?? EMPTY_PERMISSIONS;
  const kind = input.prepared.manifest.tock.kind ?? "package";
  const entries = input.prepared.manifest.tock.entries;
  const hasCode =
    Boolean(entries?.server || entries?.ui) ||
    Object.keys(input.prepared.files).some((file) => /\.(?:m?js|cjs|ts|tsx|jsx)$/i.test(file));
  const trust: PackageTrust =
    input.prepared.source === "builtin"
      ? "native"
      : kind === "skin" && !hasCode
        ? "declarative"
        : "sandboxed";
  const record = yield* input.registry.commitRevision({
    manifest: input.prepared.manifest,
    kind,
    source: input.prepared.source,
    sourceRef: input.prepared.sourceRef,
    trust,
    sha256: input.prepared.sha256,
    files: input.prepared.files,
    grantedPermissions: granted,
    enabled: input.enabled ?? true,
    autoUpdate: input.autoUpdate ?? false,
    pinnedByUser: input.pinnedByUser ?? true,
    ...(input.deps !== undefined ? { deps: input.deps } : {}),
  });
  yield* input.runtime.resetCircuit(record.id);
  return record;
});

export const commitResolvedBundlePlan = Effect.fn("PackageManager.commitResolvedBundlePlan")(function* (input: {
  readonly plan: ResolvedBundlePlan;
  readonly rootId: PackageId;
  readonly registry: PackageRegistry["Service"];
  readonly runtime: PackageRuntime["Service"];
  readonly approvePermissions?: boolean;
  readonly enabled?: boolean;
  readonly autoUpdate?: boolean;
}): Effect.fn.Return<{ readonly record: PackageRecord; readonly installedBundleChildren: readonly PackageId[] }, PackageError> {
  const edgesByParent = new Map<PackageId, CommitPackageDepInput[]>();
  for (const edge of input.plan.flattened.edges) {
    const list = edgesByParent.get(edge.parentId) ?? [];
    list.push({ childId: edge.childId, versionRange: edge.versionRange });
    edgesByParent.set(edge.parentId, list);
  }

  const installedBundleChildren: PackageId[] = [];
  let rootRecord: PackageRecord | undefined;

  for (const pkgId of input.plan.flattened.installOrder) {
    const prepared = input.plan.preparedById.get(pkgId);
    if (!prepared) continue;
    const deps = edgesByParent.get(pkgId) ?? [];
    const isRoot = pkgId === input.rootId;
    const record = yield* commitPreparedPackage({
      registry: input.registry,
      runtime: input.runtime,
      prepared,
      approvePermissions: input.approvePermissions,
      enabled: input.enabled,
      autoUpdate: isRoot ? input.autoUpdate : false,
      pinnedByUser: isRoot,
      deps,
    });
    if (isRoot) {
      rootRecord = record;
    } else {
      installedBundleChildren.push(pkgId);
    }
  }

  return { record: rootRecord!, installedBundleChildren };
});

export const checkInstalledPackageUpdates = Effect.fn("PackageManager.checkInstalledPackageUpdates")(
  function* (input: {
    readonly registry: PackageRegistry["Service"];
    readonly installer: PackageInstaller["Service"];
    readonly marketplaceIndexUrl?: string;
    readonly npmRegistryUrl?: string;
  }): Effect.fn.Return<readonly PackageUpdateCandidate[], PackageError> {
    const all = yield* input.registry.list();
    const candidates: PackageUpdateCandidate[] = [];
    for (const pkg of all) {
      if (pkg.source === "builtin" || pkg.source === "upload" || pkg.source === "local") continue;
      const candidate = yield* input.installer
        .checkUpdate({
          id: pkg.id,
          version: pkg.activeVersion,
          source: pkg.source,
          sourceRef: pkg.sourceRef,
          grantedPermissions: pkg.grantedPermissions,
          marketplaceIndexUrl: input.marketplaceIndexUrl,
          npmRegistryUrl: input.npmRegistryUrl,
        })
        .pipe(Effect.orElseSucceed(() => Option.none<PackageUpdateCandidate>()));
      if (Option.isSome(candidate)) candidates.push(candidate.value);
    }
    return candidates;
  },
);

export interface ManagerBundleDeps {
  readonly registry: PackageRegistry["Service"];
  readonly installer: PackageInstaller["Service"];
  readonly runtime: PackageRuntime["Service"];
}

export interface BundleInstallResult {
  readonly record: PackageRecord;
  readonly validation: PackageValidationReport;
  readonly installedBundleChildren: readonly PackageId[];
}

export const installPackageFromRefFlow = Effect.fn("PackageManager.installFromRef")(function* (
  deps: ManagerBundleDeps,
  input: {
    readonly ref: string;
    readonly approvePermissions?: boolean;
    readonly enabled?: boolean;
    readonly autoUpdate?: boolean;
    readonly marketplaceIndexUrl?: string;
    readonly npmRegistryUrl?: string;
    readonly expectedSha256?: string;
  },
): Effect.fn.Return<BundleInstallResult, PackageError> {
  const rawPrepared = yield* deps.installer.prepareFromRef(input.ref, {
    marketplaceIndexUrl: input.marketplaceIndexUrl,
    npmRegistryUrl: input.npmRegistryUrl,
    expectedSha256: input.expectedSha256,
  });
  const existing = yield* deps.registry.get(rawPrepared.id);
  const rootPrepared = withPreviousPermissionDiff(rawPrepared, existing?.grantedPermissions);
  const plan = yield* resolveBundleDagFromRef({
    rootPrepared,
    registry: deps.registry,
    installer: deps.installer,
    approvePermissions: input.approvePermissions,
    marketplaceIndexUrl: input.marketplaceIndexUrl,
    npmRegistryUrl: input.npmRegistryUrl,
  });
  const { record, installedBundleChildren } = yield* commitResolvedBundlePlan({
    plan,
    rootId: rootPrepared.id,
    registry: deps.registry,
    runtime: deps.runtime,
    approvePermissions: input.approvePermissions,
    enabled: input.enabled,
    autoUpdate: input.autoUpdate,
  });
  return { record, validation: rootPrepared.validationReport, installedBundleChildren };
});

export const installPackageFromBytesFlow = Effect.fn("PackageManager.installFromBytes")(function* (
  deps: ManagerBundleDeps,
  input: {
    readonly bytes: Uint8Array;
    readonly sourceRef?: string | null;
    readonly approvePermissions?: boolean;
    readonly enabled?: boolean;
    readonly autoUpdate?: boolean;
    readonly expectedSha256?: string;
  },
): Effect.fn.Return<BundleInstallResult, PackageError> {
  const rawPrepared = yield* deps.installer.prepareFromBytes({
    bytes: input.bytes,
    source: "upload",
    sourceRef: input.sourceRef ?? null,
    expectedSha256: input.expectedSha256,
  });
  const existing = yield* deps.registry.get(rawPrepared.id);
  const prepared = withPreviousPermissionDiff(rawPrepared, existing?.grantedPermissions);
  const bundleDeps = yield* resolveBundleDepsFromInstalled({
    prepared,
    registry: deps.registry,
    approvePermissions: input.approvePermissions,
  });
  const record = yield* commitPreparedPackage({
    registry: deps.registry,
    runtime: deps.runtime,
    prepared,
    approvePermissions: input.approvePermissions,
    enabled: input.enabled,
    autoUpdate: input.autoUpdate,
    pinnedByUser: true,
    deps: bundleDeps,
  });
  return { record, validation: prepared.validationReport, installedBundleChildren: [] };
});

export const updateInstalledPackageFlow = Effect.fn("PackageManager.update")(function* (
  deps: ManagerBundleDeps,
  input: {
    readonly id: PackageId;
    readonly approveEscalation?: boolean;
    readonly marketplaceIndexUrl?: string;
    readonly npmRegistryUrl?: string;
  },
): Effect.fn.Return<BundleInstallResult, PackageError> {
  const existing = yield* deps.registry.get(input.id);
  if (!existing) return yield* new PackageNotFound({ packageId: input.id });
  if (!existing.sourceRef) {
    return yield* new PackageConflict({
      code: "no_update_source",
      packageId: input.id,
      message: `Package "${input.id}" has no remote update source.`,
    });
  }
  const prepared = yield* deps.installer.prepareFromRef(existing.sourceRef, {
    previousPermissions: existing.grantedPermissions,
    marketplaceIndexUrl: input.marketplaceIndexUrl,
    npmRegistryUrl: input.npmRegistryUrl,
    expectedPackageId: existing.id,
  });
  const plan = yield* resolveBundleDagFromRef({
    rootPrepared: prepared,
    registry: deps.registry,
    installer: deps.installer,
    approvePermissions: input.approveEscalation ?? false,
    marketplaceIndexUrl: input.marketplaceIndexUrl,
    npmRegistryUrl: input.npmRegistryUrl,
  });
  const { record, installedBundleChildren } = yield* commitResolvedBundlePlan({
    plan,
    rootId: prepared.id,
    registry: deps.registry,
    runtime: deps.runtime,
    approvePermissions: input.approveEscalation ?? false,
    enabled: existing.enabled,
    autoUpdate: existing.autoUpdate,
  });
  return { record, validation: prepared.validationReport, installedBundleChildren };
});
