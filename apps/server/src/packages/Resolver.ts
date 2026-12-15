import {
  PACKAGE_LIMITS,
  parsePackageIncludeSpec,
  type ExclusiveSlotName,
  type PackageId,
  type PackageKind,
  type PackageManifest,
  type PackagePatchRecord,
  type PackagePatchValue,
  type PackageRecord,
  type PackageScope,
  type ResolvedPackageEntry,
  type ResolvedProfile,
  type SemVerString,
} from "@kiko/protocol/packages";
import * as Effect from "effect/Effect";
import * as Graph from "effect/Graph";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as SemVer from "effect/SemVer";
import * as SemVerRange from "effect/SemVerRange";
import { PackageConflict, PackageInvalid, PackageNotFound } from "./errors.js";
import { DEFAULT_EXCLUSIVE_SLOTS, IN_BOX_PACKAGES } from "./InBox.js";

const IN_BOX_ORDER = new Map<PackageId, number>(
  IN_BOX_PACKAGES.map((manifest, index) => [manifest.name, index]),
);

const KIND_RANK: Readonly<Record<PackageKind, number>> = {
  in_box: 0,
  bundle: 1,
  package: 2,
  skin: 3,
};

export interface FlattenBundleGraphInput {
  readonly rootId: PackageId;
  readonly catalog: ReadonlyMap<PackageId, PackageManifest> | Readonly<Record<string, PackageManifest>>;
  readonly maxDepth?: number;
}

export interface FlattenedBundleEdge {
  readonly parentId: PackageId;
  readonly childId: PackageId;
  readonly versionRange: string;
}

export interface FlattenedBundleNode {
  readonly id: PackageId;
  readonly version: SemVerString;
  readonly depth: number;
  readonly requiredRanges: readonly string[];
}

export interface FlattenedBundleGraph {
  readonly rootId: PackageId;
  readonly installOrder: readonly PackageId[];
  readonly nodes: readonly FlattenedBundleNode[];
  readonly edges: readonly FlattenedBundleEdge[];
}

const lookupCatalog = (
  catalog: FlattenBundleGraphInput["catalog"],
  id: PackageId,
): PackageManifest | undefined =>
  catalog instanceof Map ? catalog.get(id) : (catalog as Readonly<Record<string, PackageManifest>>)[id];

/**
 * Pure bundle graph flattener backed by `effect/Graph` + `effect/SemVer`/`SemVerRange`.
 * Detects dependency cycles (`Graph.isAcyclic`), enforces `maxBundleDepth`, validates every
 * SemVer include range against resolved versions, and returns dependency-first topological install order.
 */
export const flattenBundleGraph = Effect.fnUntraced(function* (
  input: FlattenBundleGraphInput,
): Effect.fn.Return<FlattenedBundleGraph, PackageConflict | PackageInvalid | PackageNotFound> {
  const maxDepth = input.maxDepth ?? PACKAGE_LIMITS.maxBundleDepth;
  const rootManifest = lookupCatalog(input.catalog, input.rootId);
  if (rootManifest === undefined) {
    return yield* new PackageNotFound({ packageId: input.rootId, detail: "bundle_root_missing" });
  }

  const visited = new Set<PackageId>();
  const manifests = new Map<PackageId, PackageManifest>();
  const requiredRangesById = new Map<PackageId, string[]>();
  const edges: FlattenedBundleEdge[] = [];
  const childrenByParent = new Map<PackageId, PackageId[]>();
  const queue: PackageId[] = [input.rootId];

  manifests.set(input.rootId, rootManifest);
  requiredRangesById.set(input.rootId, []);

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    if (visited.has(currentId)) continue;
    visited.add(currentId);

    const manifest = manifests.get(currentId)!;
    const rawIncludes = manifest.tock.includes ?? [];
    const childList: PackageId[] = [];
    childrenByParent.set(currentId, childList);

    for (const rawSpec of rawIncludes) {
      const parsedSpec = parsePackageIncludeSpec(rawSpec);
      if (Option.isNone(parsedSpec)) {
        return yield* new PackageInvalid({
          code: "invalid_include_spec",
          message: `Invalid bundle include specifier "${rawSpec}" in ${currentId}`,
          packageId: currentId,
          stage: "manifest",
        });
      }

      const { id: childId, range } = parsedSpec.value;
      const childManifest = lookupCatalog(input.catalog, childId);
      if (childManifest === undefined) {
        return yield* new PackageNotFound({
          packageId: childId,
          detail: `included_by:${currentId}`,
        });
      }

      const parsedRange = SemVerRange.parse(range);
      if (Result.isFailure(parsedRange)) {
        return yield* new PackageInvalid({
          code: "invalid_semver_range",
          message: `Invalid SemVer range "${range}" for ${childId} in ${currentId}`,
          packageId: currentId,
          stage: "manifest",
        });
      }

      const parsedVersion = SemVer.parse(childManifest.version);
      if (Result.isFailure(parsedVersion)) {
        return yield* new PackageInvalid({
          code: "invalid_semver",
          message: `Invalid SemVer version "${childManifest.version}" on ${childId}`,
          packageId: childId,
          stage: "manifest",
        });
      }

      if (!SemVerRange.matches(parsedRange.success, parsedVersion.success)) {
        return yield* new PackageConflict({
          code: "incompatible_version_range",
          message: `${currentId} requires ${childId}@${range}, but resolved version is ${childManifest.version}`,
          packageId: childId,
        });
      }

      manifests.set(childId, childManifest);
      const existingRanges = requiredRangesById.get(childId) ?? [];
      if (!existingRanges.includes(range)) existingRanges.push(range);
      requiredRangesById.set(childId, existingRanges);

      edges.push({ parentId: currentId, childId, versionRange: range });
      childList.push(childId);

      if (!visited.has(childId)) {
        queue.push(childId);
      }
    }
  }

  const nodeIndexById = new Map<PackageId, Graph.NodeIndex>();
  const addedEdgeKeys = new Set<string>();
  const graph = Graph.directed<PackageId, string>((mutable) => {
    for (const id of manifests.keys()) {
      nodeIndexById.set(id, Graph.addNode(mutable, id));
    }
    for (const edge of edges) {
      const childIdx = nodeIndexById.get(edge.childId)!;
      const parentIdx = nodeIndexById.get(edge.parentId)!;
      const key = `${childIdx}->${parentIdx}`;
      if (addedEdgeKeys.has(key)) continue;
      addedEdgeKeys.add(key);
      Graph.addEdge(mutable, childIdx, parentIdx, edge.versionRange);
    }
  });

  if (!Graph.isAcyclic(graph)) {
    return yield* new PackageConflict({
      code: "dependency_cycle",
      message: `Dependency cycle detected while flattening bundle ${input.rootId}`,
      packageId: input.rootId,
    });
  }

  const installOrder = Array.from(Graph.values(Graph.topo(graph)));

  const depthById = new Map<PackageId, number>([[input.rootId, 0]]);
  for (let i = installOrder.length - 1; i >= 0; i -= 1) {
    const parentId = installOrder[i]!;
    const parentDepth = depthById.get(parentId);
    if (parentDepth === undefined) continue;
    for (const childId of childrenByParent.get(parentId) ?? []) {
      const nextDepth = parentDepth + 1;
      const prevDepth = depthById.get(childId) ?? 0;
      if (nextDepth > prevDepth) {
        depthById.set(childId, nextDepth);
      }
    }
  }

  for (const [id, depth] of depthById) {
    if (depth > maxDepth) {
      return yield* new PackageConflict({
        code: "max_bundle_depth_exceeded",
        message: `Bundle ${input.rootId} exceeds maximum nesting depth ${maxDepth} at ${id} (depth ${depth})`,
        packageId: id,
      });
    }
  }

  const nodes: FlattenedBundleNode[] = installOrder.map((id) => ({
    id,
    version: manifests.get(id)!.version,
    depth: depthById.get(id) ?? 0,
    requiredRanges: requiredRangesById.get(id) ?? [],
  }));

  return {
    rootId: input.rootId,
    installOrder,
    nodes,
    edges,
  };
});

export function declaredExclusiveSlotsOf(manifest: PackageManifest): readonly ExclusiveSlotName[] {
  const slots: ExclusiveSlotName[] = [];
  for (const decl of manifest.tock.slots?.exclusive ?? []) {
    if (!slots.includes(decl.slot)) slots.push(decl.slot);
  }
  if (manifest.tock.backend?.agentLoop && !slots.includes("agent.loop")) {
    slots.push("agent.loop");
  }
  return slots;
}

export interface ResolveProfileInput {
  readonly scope: PackageScope;
  readonly epoch?: number;
  readonly packages: readonly PackageRecord[];
  readonly patches: readonly PackagePatchRecord[];
  readonly bundleChildIds?: ReadonlySet<PackageId>;
  readonly safeMode?: boolean;
}

interface WorkingEntry {
  readonly record: PackageRecord;
  readonly degraded: boolean;
  enabled: boolean;
  order: number;
  config: Record<string, unknown>;
}

const defaultOrderOf = (record: PackageRecord, fallbackIndex: number): number => {
  if (record.kind === "in_box") {
    return IN_BOX_ORDER.get(record.id) ?? fallbackIndex;
  }
  if (record.kind === "bundle") {
    return 1000 + fallbackIndex;
  }
  return 2000 + fallbackIndex;
};

const applyPackagePatch = (entry: WorkingEntry, patch: PackagePatchValue): void => {
  if (patch.disabled !== undefined) {
    entry.enabled = !patch.disabled;
  }
  if (patch.order !== undefined) {
    entry.order = patch.order;
  }
  if (patch.config !== undefined) {
    entry.config = { ...entry.config, ...patch.config };
  }
};

/**
 * Pure deterministic 5-layer profile resolver:
 * 1. In-Box Defaults
 * 2. Installed Bundles (priority-ordered, contributing children + bundle patch defaults)
 * 3. Standalone External Packages
 * 4. User Patch Layer (`global`)
 * 5. Channel Patch Layer (`channel:<id>`)
 */
export function resolveProfile(input: ResolveProfileInput): ResolvedProfile {
  const scope = input.scope;
  const epoch = input.epoch ?? 0;
  const safeMode = input.safeMode ?? false;

  const globalPkgPatches = new Map<string, PackagePatchValue>();
  const globalSlotPatches = new Map<string, PackageId>();
  const channelPkgPatches = new Map<string, PackagePatchValue>();
  const channelSlotPatches = new Map<string, PackageId>();

  for (const rec of input.patches) {
    const isSlotTarget = rec.targetId.startsWith("slot:");
    const slotName = isSlotTarget ? rec.targetId.slice(5) : "";
    if (rec.scope === "global") {
      if (isSlotTarget) {
        if (rec.patch.slotWinner !== undefined) globalSlotPatches.set(slotName, rec.patch.slotWinner);
      } else {
        globalPkgPatches.set(rec.targetId, rec.patch);
      }
    } else if (scope !== "global" && rec.scope === scope) {
      if (isSlotTarget) {
        if (rec.patch.slotWinner !== undefined) channelSlotPatches.set(slotName, rec.patch.slotWinner);
      } else {
        channelPkgPatches.set(rec.targetId, rec.patch);
      }
    }
  }

  const entries = new Map<PackageId, WorkingEntry>();
  const sortedInputs = [...input.packages].sort(
    (a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || a.installedAt - b.installedAt || a.id.localeCompare(b.id),
  );

  for (let i = 0; i < sortedInputs.length; i += 1) {
    const record = sortedInputs[i]!;
    if (safeMode && record.kind !== "in_box") continue;
    const degraded = record.failureCount >= PACKAGE_LIMITS.circuitBreakerConsecutiveFailures;
    entries.set(record.id, {
      record,
      degraded,
      enabled: record.enabled,
      order: defaultOrderOf(record, i),
      config: {},
    });
  }

  const exclusiveSlots: Record<string, PackageId> = {};

  // Layer 1: In-Box Defaults
  for (const [slot, defaultId] of Object.entries(DEFAULT_EXCLUSIVE_SLOTS)) {
    if (defaultId === undefined) continue;
    const entry = entries.get(defaultId);
    if (entry && entry.enabled && !entry.degraded) {
      exclusiveSlots[slot] = defaultId;
    }
  }
  for (const entry of entries.values()) {
    if (entry.record.kind !== "in_box" || !entry.enabled || entry.degraded) continue;
    for (const slot of declaredExclusiveSlotsOf(entry.record.manifest)) {
      if (exclusiveSlots[slot] === undefined) {
        exclusiveSlots[slot] = entry.record.id;
      }
    }
  }

  if (!safeMode) {
    // Layer 2: Installed Bundles (active bundles ordered by effective priority)
    const activeBundles = [...entries.values()]
      .filter((entry) => {
        if (entry.record.kind !== "bundle" || entry.degraded) return false;
        const chanPatch = channelPkgPatches.get(entry.record.id);
        if (chanPatch?.disabled !== undefined) return !chanPatch.disabled;
        const globPatch = globalPkgPatches.get(entry.record.id);
        if (globPatch?.disabled !== undefined) return !globPatch.disabled;
        return entry.record.enabled;
      })
      .sort((a, b) => {
        const orderA =
          channelPkgPatches.get(a.record.id)?.order ?? globalPkgPatches.get(a.record.id)?.order ?? a.order;
        const orderB =
          channelPkgPatches.get(b.record.id)?.order ?? globalPkgPatches.get(b.record.id)?.order ?? b.order;
        return (
          orderA - orderB ||
          a.record.installedAt - b.record.installedAt ||
          a.record.id.localeCompare(b.record.id)
        );
      });

    const includedByActiveBundle = new Set<PackageId>(input.bundleChildIds ?? []);
    for (const bundle of activeBundles) {
      const bundleChildren: PackageId[] = [];
      for (const rawInclude of bundle.record.manifest.tock.includes ?? []) {
        const parsed = parsePackageIncludeSpec(rawInclude);
        if (Option.isSome(parsed)) {
          includedByActiveBundle.add(parsed.value.id);
          bundleChildren.push(parsed.value.id);
        }
      }

      for (const childId of bundleChildren) {
        const child = entries.get(childId);
        if (!child || !child.enabled || child.degraded) continue;
        for (const slot of declaredExclusiveSlotsOf(child.record.manifest)) {
          exclusiveSlots[slot] = child.record.id;
        }
      }

      const bundlePatch = bundle.record.manifest.tock.patch;
      if (bundlePatch) {
        for (const targetId of bundlePatch.disable ?? []) {
          const target = entries.get(targetId);
          if (target) target.enabled = false;
        }
        for (const targetId of bundlePatch.enable ?? []) {
          const target = entries.get(targetId);
          if (target) target.enabled = true;
        }
        if (bundlePatch.config) {
          for (const [targetId, cfg] of Object.entries(bundlePatch.config)) {
            const target = entries.get(targetId);
            if (target && Predicate.isObject(cfg)) {
              target.config = { ...target.config, ...cfg };
            }
          }
        }
        if (bundlePatch.exclusiveSlots) {
          for (const [slot, winnerId] of Object.entries(bundlePatch.exclusiveSlots)) {
            exclusiveSlots[slot] = winnerId;
          }
        }
      }
    }

    // Layer 3: Standalone External Packages
    const standalonePackages = [...entries.values()]
      .filter(
        (entry) =>
          (entry.record.kind === "package" || entry.record.kind === "skin") &&
          !includedByActiveBundle.has(entry.record.id),
      )
      .sort(
        (a, b) =>
          a.record.installedAt - b.record.installedAt || a.record.id.localeCompare(b.record.id),
      );

    for (const entry of standalonePackages) {
      if (!entry.enabled || entry.degraded) continue;
      for (const slot of declaredExclusiveSlotsOf(entry.record.manifest)) {
        exclusiveSlots[slot] = entry.record.id;
      }
    }

    // Layer 4: User Patch Layer (global)
    for (const [targetId, patch] of globalPkgPatches) {
      const target = entries.get(targetId);
      if (target) applyPackagePatch(target, patch);
    }
    for (const [slot, winnerId] of globalSlotPatches) {
      exclusiveSlots[slot] = winnerId;
    }

    // Layer 5: Channel Patch Layer (channel:<id>)
    if (scope !== "global") {
      for (const [targetId, patch] of channelPkgPatches) {
        const target = entries.get(targetId);
        if (target) applyPackagePatch(target, patch);
      }
      for (const [slot, winnerId] of channelSlotPatches) {
        exclusiveSlots[slot] = winnerId;
      }
    }
  }

  // Enforce degraded circuit-breaker state
  for (const entry of entries.values()) {
    if (entry.degraded) {
      entry.enabled = false;
    }
  }

  // Validate exclusive slot winners and apply deterministic fallback when a winner is disabled or degraded
  const isEligible = (id: PackageId | undefined): id is PackageId => {
    if (id === undefined) return false;
    const entry = entries.get(id);
    return entry !== undefined && entry.enabled && !entry.degraded;
  };

  const allSlots = new Set<string>([
    ...Object.keys(exclusiveSlots),
    ...Object.keys(DEFAULT_EXCLUSIVE_SLOTS),
  ]);
  for (const entry of entries.values()) {
    if (!entry.enabled || entry.degraded) continue;
    for (const slot of declaredExclusiveSlotsOf(entry.record.manifest)) {
      allSlots.add(slot);
    }
  }

  for (const slot of allSlots) {
    const candidate = exclusiveSlots[slot];
    if (isEligible(candidate)) continue;

    const candidateEntry = candidate !== undefined ? entries.get(candidate) : undefined;
    const defaultId = DEFAULT_EXCLUSIVE_SLOTS[slot as ExclusiveSlotName];
    if (isEligible(defaultId)) {
      exclusiveSlots[slot] = defaultId;
      continue;
    }

    // If a custom agent.loop tripped the circuit breaker and @tock/agent-pi was only disabled by a bundle,
    // recover to @tock/agent-pi unless the user explicitly disabled it in L4/L5 or @tock/agent-pi is degraded.
    if (slot === "agent.loop" && candidateEntry?.degraded && defaultId !== undefined) {
      const defaultEntry = entries.get(defaultId);
      const explicitlyDisabledByUser =
        channelPkgPatches.get(defaultId)?.disabled === true ||
        (channelPkgPatches.get(defaultId)?.disabled === undefined &&
          globalPkgPatches.get(defaultId)?.disabled === true);
      if (defaultEntry && !defaultEntry.degraded && !explicitlyDisabledByUser) {
        exclusiveSlots[slot] = defaultId;
        continue;
      }
    }

    const fallback = [...entries.values()]
      .filter(
        (entry) =>
          entry.enabled &&
          !entry.degraded &&
          declaredExclusiveSlotsOf(entry.record.manifest).includes(slot as ExclusiveSlotName),
      )
      .sort(
        (a, b) =>
          KIND_RANK[b.record.kind] - KIND_RANK[a.record.kind] ||
          b.order - a.order ||
          a.record.id.localeCompare(b.record.id),
      )[0];

    if (fallback !== undefined) {
      exclusiveSlots[slot] = fallback.record.id;
    } else {
      delete exclusiveSlots[slot];
    }
  }

  const packages: ResolvedPackageEntry[] = [...entries.values()]
    .sort(
      (a, b) =>
        a.order - b.order ||
        KIND_RANK[a.record.kind] - KIND_RANK[b.record.kind] ||
        a.record.id.localeCompare(b.record.id),
    )
    .map((entry) => ({
      id: entry.record.id,
      kind: entry.record.kind,
      version: entry.record.activeVersion,
      enabled: entry.enabled,
      degraded: entry.degraded,
      order: entry.order,
      config: entry.config,
      manifest: entry.record.manifest,
      grantedPermissions: entry.record.grantedPermissions,
    }));

  const disabledIds = packages
    .filter((pkg) => !pkg.enabled)
    .map((pkg) => pkg.id)
    .sort();

  return {
    scope,
    epoch,
    packages,
    exclusiveSlots,
    disabledIds,
  };
}
