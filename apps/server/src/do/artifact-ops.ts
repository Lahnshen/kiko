import type {
  ArtifactBindingTrigger,
  ArtifactDatasetProjection,
  ArtifactDbQueryOptions,
  ArtifactFileMap,
  ArtifactLayoutHint,
  ArtifactLifecycle,
  ArtifactManifest,
  ArtifactPatchOp,
  ArtifactPublicationMode,
  ArtifactPublicationRecord,
  ArtifactRefreshMode,
  ArtifactStateScope,
  ArtifactStreamEvent,
} from "@kiko/protocol/artifacts";
import type { UnaryTag } from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { reconcileArtifactTriggers } from "../automation/artifact-triggers.js";
import { materializePublicArtifact, revokePublicArtifactEdge } from "../edge/public-artifacts.js";
import { sha256Hex } from "../lib/crypto.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { executeArtifactServerAction } from "../runtime/artifact-actions.js";
import { buildArtifactToolCatalog, runArtifactServerAction } from "../runtime/artifact-tool-registry.js";
import { Djs } from "../runtime/Djs.js";
import { ArtifactLiveStore } from "../storage/ArtifactLiveStore.js";
import { Artifacts } from "../storage/Artifacts.js";
import { Vault } from "../storage/Vault.js";
import { DoInstance } from "./DoInstance.js";
import {
  executeArtifactExtCommand,
  type ArtifactDoExtCommand,
  type ArtifactExtContext,
} from "./artifact-ops-ext.js";

export type ArtifactDoCommand =
  | { readonly op: "list"; readonly lifecycle?: ArtifactLifecycle | "all"; readonly query?: string; readonly limit?: number }
  | { readonly op: "get"; readonly artifactId: string; readonly revisionId?: string }
  | {
      readonly op: "create"
      readonly id?: string
      readonly title: string
      readonly description?: string
      readonly sourceThreadId?: string | null
      readonly entry?: string
      readonly layout?: ArtifactLayoutHint
      readonly manifest?: Partial<ArtifactManifest>
      readonly files: ArtifactFileMap
      readonly author?: string
      readonly reason?: string
    }
  | {
      readonly op: "patch"
      readonly artifactId: string
      readonly expectedRevisionNumber?: number
      readonly ops: readonly ArtifactPatchOp[]
      readonly manifestPatch?: Partial<ArtifactManifest>
      readonly author?: string
      readonly reason?: string
    }
  | { readonly op: "listRevisions"; readonly artifactId: string; readonly limit?: number }
  | { readonly op: "getRevision"; readonly artifactId: string; readonly revisionId: string }
  | { readonly op: "restoreRevision"; readonly artifactId: string; readonly targetRevisionId: string; readonly reason?: string }
  | { readonly op: "setLifecycle"; readonly artifactId: string; readonly lifecycle: ArtifactLifecycle }
  | { readonly op: "getState"; readonly artifactId: string; readonly scope: ArtifactStateScope }
  | {
      readonly op: "patchState"
      readonly artifactId: string
      readonly scope: ArtifactStateScope
      readonly value: unknown
      readonly expectedVersion?: number
    }
  | { readonly op: "listDatasets"; readonly artifactId: string }
  | {
      readonly op: "upsertDataset"
      readonly artifactId: string
      readonly slot: string
      readonly snapshot: unknown
      readonly cursor?: string | null
      readonly sourceEventId?: string | null
      readonly sourceTimestamp?: number | null
      readonly freshnessMs?: number | null
    }
  | { readonly op: "listBindings"; readonly artifactId: string }
  | {
      readonly op: "upsertBinding"
      readonly id?: string
      readonly artifactId: string
      readonly datasetSlot: string
      readonly trigger: ArtifactBindingTrigger
      readonly selectedFields?: readonly string[]
      readonly transformScript?: string | null
      readonly enabled?: boolean
    }
  | { readonly op: "setBindingEnabled"; readonly artifactId?: string; readonly bindingId: string; readonly enabled: boolean; readonly pausedReason?: string | null }
  | { readonly op: "listPublications"; readonly artifactId: string }
  | {
      readonly op: "createPublication"
      readonly artifactId: string
      readonly revisionId?: string
      readonly title?: string
      readonly refreshMode?: ArtifactRefreshMode
      readonly mode?: ArtifactPublicationMode
      readonly submitCollections?: readonly string[]
      readonly readCollections?: readonly string[]
      readonly wakeAgent?: boolean
      readonly projections?: readonly ArtifactDatasetProjection[]
      readonly allowRemix?: boolean
      readonly allowDownload?: boolean
      readonly expiresAt?: number | null
    }
  | { readonly op: "rotatePublication"; readonly artifactId?: string; readonly publicationId: string }
  | { readonly op: "revokePublication"; readonly artifactId?: string; readonly publicationId: string }
  | { readonly op: "resolvePublication"; readonly publicationId: string; readonly secret: string }
  | {
      readonly op: "invokeAction"
      readonly artifactId: string
      readonly actionName: string
      readonly requestId: string
      readonly args?: Record<string, unknown>
    }
  | { readonly op: "setPin"; readonly artifactId: string; readonly pinned: boolean; readonly pinOrder?: number | null }
  | { readonly op: "markOpened"; readonly artifactId: string; readonly lastView?: string | null }
  | { readonly op: "listEventsAfter"; readonly artifactId: string; readonly afterSeq: number }
  | { readonly op: "exportBundle"; readonly artifactId: string; readonly revisionId?: string }
  | {
      readonly op: "fork"
      readonly artifactId: string
      readonly revisionId?: string
      readonly title?: string
      readonly description?: string
      readonly author?: string
    }
  | { readonly op: "dbListCollections"; readonly artifactId: string }
  | {
      readonly op: "dbQuery"
      readonly artifactId: string
      readonly collection: string
      readonly opts?: ArtifactDbQueryOptions
    }
  | { readonly op: "dbGet"; readonly artifactId: string; readonly collection: string; readonly id: string }
  | {
      readonly op: "dbPut"
      readonly artifactId: string
      readonly collection: string
      readonly id?: string
      readonly data: unknown
      readonly sortKey?: string
      readonly expectedVersion?: number
    }
  | {
      readonly op: "dbPatch"
      readonly artifactId: string
      readonly collection: string
      readonly id: string
      readonly patch: Record<string, unknown>
      readonly sortKey?: string
      readonly expectedVersion?: number
    }
  | { readonly op: "dbDelete"; readonly artifactId: string; readonly collection: string; readonly id: string }
  | { readonly op: "listActionReceipts"; readonly artifactId: string; readonly limit?: number }
  | { readonly op: "listTools"; readonly query?: string; readonly artifactId?: string; readonly slug?: string; readonly readOnlyOnly?: boolean }
  | { readonly op: "callTool"; readonly toolName?: string; readonly artifactId?: string; readonly slug?: string; readonly action?: string; readonly args?: Record<string, unknown>; readonly requestId?: string; readonly requireReadOnly?: boolean }
  | { readonly op: "reconcileTriggers"; readonly artifactId: string; readonly pauseAll?: boolean }
  | ArtifactDoExtCommand;

export interface ArtifactCommandContext extends ArtifactExtContext {
  readonly callBackendRpc?: (tag: UnaryTag, payload: Record<string, unknown>) => Effect.Effect<unknown>;
  readonly getAppOrigin?: () => string;
  readonly trusted?: boolean;
}

export const executeArtifactCommand = Effect.fn("Artifacts.executeCommand")(function* (
  cmd: ArtifactDoCommand,
  ctx?: ArtifactCommandContext,
) {
  const artifacts = yield* Artifacts;
  const live = yield* ArtifactLiveStore;
  const events = yield* DomainEvents;
  const djs = yield* Djs;
  const vault = yield* Vault;
  const env = yield* DoEnv;
  const owner = (yield* DoInstance).owner();

  const emit = (event: ArtifactStreamEvent) => events.announce("artifact.event", event);
  const edgeSync = Effect.fn("Artifacts.edgeSync")(function* (pub: ArtifactPublicationRecord | undefined, secret: string) {
    if (!pub || pub.refreshMode !== "frozen" || !env.FILES || !env.EDGE_KV) return;
    const payload = yield* live.resolvePublication(pub.id, secret).pipe(Effect.catchCause(() => Effect.succeed(null)));
    const secretHash = yield* Effect.promise(() => sha256Hex(secret)).pipe(Effect.catchCause(() => Effect.succeed("")));
    if (!payload || !secretHash) return;
    yield* Effect.ignoreCause(Effect.promise(() => materializePublicArtifact({ r2: env.FILES!, kv: env.EDGE_KV! }, { pubId: pub.id, owner, artifactId: pub.artifactId, secretHash, revocationEpoch: pub.revocationEpoch, mode: pub.mode, refreshMode: pub.refreshMode, submitCollections: pub.submitCollections, readCollections: pub.readCollections, wakeAgent: pub.wakeAgent, expiresAt: pub.expiresAt, revokedAt: pub.revokedAt, payload })));
  });
  const inlineWsSnapshot = (snapshot: unknown): unknown => {
    try {
      const encoded = JSON.stringify(snapshot ?? null);
      return new TextEncoder().encode(encoded).byteLength <= 64 * 1024 ? snapshot : undefined;
    } catch {
      return undefined;
    }
  };

  switch (cmd.op) {
    case "list": {
      const [items, library] = yield* Effect.all([
        artifacts.list({ lifecycle: cmd.lifecycle, query: cmd.query, limit: cmd.limit }),
        artifacts.listLibrary(),
      ]);
      return { artifacts: items, library };
    }
    case "get": {
      const artifact = yield* artifacts.get(cmd.artifactId);
      if (!artifact || artifact.lifecycle === "deleted") return null;
      const [revision, datasets, bindings, publications, library] = yield* Effect.all([
        artifacts.getRevision(artifact.id, cmd.revisionId),
        live.listDatasets(artifact.id),
        live.listBindings(artifact.id),
        live.listPublications(artifact.id),
        artifacts.listLibrary(),
      ]);
      const scopes = revision?.manifest.permissions.stateScopes ?? ["personal"];
      const stateEntries = yield* Effect.forEach(scopes, (scope) =>
        artifacts.getState(artifact.id, scope).pipe(Effect.map((entry) => [scope, entry] as const)),
      );
      const states = Object.fromEntries(stateEntries);
      const lib = library.find((entry) => entry.artifactId === artifact.id) ?? null;
      return { artifact, revision: revision ?? null, datasets, bindings, publications, library: lib, states };
    }
    case "create": {
      const res = yield* artifacts.create(cmd);
      if (res.ok) {
        yield* emit({
          artifactId: res.artifact.id,
          seq: res.eventSeq,
          causeId: null,
          createdAt: res.revision.createdAt,
          payload: { kind: "revision", revisionId: res.revision.id, revisionNumber: res.revision.revisionNumber, title: res.artifact.title, author: res.revision.author, reason: res.revision.reason },
        });
        yield* reconcileArtifactTriggers(res.artifact.id);
      }
      return res;
    }
    case "patch": {
      const res = yield* artifacts.patch(cmd);
      if (res.ok) {
        yield* emit({
          artifactId: res.artifact.id,
          seq: res.eventSeq,
          causeId: null,
          createdAt: res.revision.createdAt,
          payload: { kind: "revision", revisionId: res.revision.id, revisionNumber: res.revision.revisionNumber, title: res.artifact.title, author: res.revision.author, reason: res.revision.reason },
        });
        yield* live.broadcastReload(res.artifact.id, {
          revisionId: res.revision.id,
          revisionNumber: res.revision.revisionNumber,
          reason: res.revision.reason ?? "patch",
        });
        yield* reconcileArtifactTriggers(res.artifact.id);
      }
      return res;
    }
    case "listRevisions":
      return { revisions: yield* artifacts.listRevisions(cmd.artifactId, cmd.limit) };
    case "getRevision":
      return { revision: (yield* artifacts.getRevision(cmd.artifactId, cmd.revisionId)) ?? null };
    case "restoreRevision": {
      const res = yield* artifacts.restoreRevision({
        artifactId: cmd.artifactId,
        targetRevisionId: cmd.targetRevisionId,
        author: "owner",
        reason: cmd.reason,
      });
      if (res.ok) {
        yield* emit({
          artifactId: res.artifact.id,
          seq: res.eventSeq,
          causeId: null,
          createdAt: res.revision.createdAt,
          payload: { kind: "revision", revisionId: res.revision.id, revisionNumber: res.revision.revisionNumber, title: res.artifact.title, author: res.revision.author, reason: res.revision.reason },
        });
        yield* live.broadcastReload(res.artifact.id, {
          revisionId: res.revision.id,
          revisionNumber: res.revision.revisionNumber,
          reason: res.revision.reason ?? "restore",
        });
        yield* reconcileArtifactTriggers(res.artifact.id);
      }
      return res;
    }
    case "setLifecycle": {
      const updated = yield* artifacts.setLifecycle(cmd.artifactId, cmd.lifecycle);
      if (updated) {
        const tail = yield* live.listEventsAfter(cmd.artifactId, 0);
        yield* emit({
          artifactId: cmd.artifactId,
          seq: tail.latestSeq,
          causeId: null,
          createdAt: updated.updatedAt,
          payload: { kind: "lifecycle", lifecycle: cmd.lifecycle },
        });
        yield* reconcileArtifactTriggers(cmd.artifactId);
      }
      return { artifact: updated ?? null };
    }
    case "getState": {
      const artifact = yield* artifacts.get(cmd.artifactId);
      if (!artifact || artifact.lifecycle === "deleted") {
        return { ok: false as const, error: "artifact_not_found" };
      }
      return yield* artifacts.getState(cmd.artifactId, cmd.scope);
    }
    case "patchState": {
      const artifact = yield* artifacts.get(cmd.artifactId);
      if (!artifact || artifact.lifecycle === "deleted") {
        return { ok: false as const, error: "artifact_not_found" };
      }
      const rev = yield* artifacts.getRevision(cmd.artifactId);
      if (rev && !rev.manifest.permissions.stateScopes.includes(cmd.scope)) {
        return { ok: false as const, error: "scope_not_permitted" };
      }
      const res = yield* artifacts.patchState(cmd);
      if (res.ok) {
        const statePayload = {
          kind: "state" as const,
          scope: cmd.scope,
          principal: "owner",
          version: res.version,
          value: res.value,
        };
        yield* emit({
          artifactId: cmd.artifactId,
          seq: res.eventSeq ?? 0,
          causeId: null,
          createdAt: res.updatedAt,
          payload: statePayload,
        });
      }
      return res;
    }
    case "listDatasets":
      return { datasets: yield* live.listDatasets(cmd.artifactId) };
    case "upsertDataset": {
      const res = yield* live.upsertDatasetSnapshot(cmd);
      if (res.ok && res.applied && res.eventSeq !== undefined) {
        yield* emit({
          artifactId: cmd.artifactId,
          seq: res.eventSeq,
          causeId: null,
          createdAt: res.dataset.updatedAt,
          payload: {
            kind: "dataset",
            slot: cmd.slot,
            datasetSequence: res.dataset.sequence,
            snapshot: inlineWsSnapshot(res.dataset.snapshot),
            updatedAt: res.dataset.updatedAt,
          },
        });
      }
      return res;
    }
    case "listBindings":
      return { bindings: yield* live.listBindings(cmd.artifactId) };
    case "upsertBinding":
      return { binding: yield* live.upsertBinding(cmd) };
    case "setBindingEnabled": {
      if (cmd.artifactId) {
        const existing = yield* live.getBinding(cmd.bindingId);
        if (!existing || existing.artifactId !== cmd.artifactId) {
          return { binding: null, error: "not_found" as const };
        }
      }
      return { binding: (yield* live.setBindingEnabled(cmd.bindingId, cmd.enabled, cmd.pausedReason)) ?? null };
    }
    case "listPublications":
      return { publications: yield* live.listPublications(cmd.artifactId) };
    case "createPublication": {
      const res = yield* live.createPublication(cmd);
      if (res.ok) {
        const tail = yield* live.listEventsAfter(cmd.artifactId, 0);
        yield* emit({
          artifactId: cmd.artifactId,
          seq: tail.latestSeq,
          causeId: null,
          createdAt: res.publication.createdAt,
          payload: { kind: "publication", publicationId: res.publication.id, action: "created" },
        });
        yield* edgeSync(res.publication, res.secret);
      }
      return res;
    }
    case "rotatePublication": {
      const existing = yield* live.getPublication(cmd.publicationId);
      if (cmd.artifactId && (!existing || existing.artifactId !== cmd.artifactId)) {
        return { ok: false as const, error: "not_found" };
      }
      const res = yield* live.rotatePublicationSecret(cmd.publicationId);
      if (res.ok && existing) {
        const tail = yield* live.listEventsAfter(existing.artifactId, 0);
        const now = yield* Clock.currentTimeMillis;
        yield* emit({
          artifactId: existing.artifactId,
          seq: tail.latestSeq,
          causeId: null,
          createdAt: now,
          payload: { kind: "publication", publicationId: cmd.publicationId, action: "rotated" },
        });
        yield* edgeSync((yield* live.getPublication(cmd.publicationId)) ?? { ...existing, revocationEpoch: existing.revocationEpoch + 1 }, res.secret);
      }
      return res;
    }
    case "revokePublication": {
      const existing = yield* live.getPublication(cmd.publicationId);
      if (cmd.artifactId && (!existing || existing.artifactId !== cmd.artifactId)) {
        return { revoked: false, error: "not_found" as const };
      }
      const revoked = yield* live.revokePublication(cmd.publicationId);
      if (revoked && existing) {
        const tail = yield* live.listEventsAfter(existing.artifactId, 0);
        const now = yield* Clock.currentTimeMillis;
        yield* emit({
          artifactId: existing.artifactId,
          seq: tail.latestSeq,
          causeId: null,
          createdAt: now,
          payload: { kind: "publication", publicationId: cmd.publicationId, action: "revoked" },
        });
        if (env.EDGE_KV) yield* Effect.ignoreCause(Effect.promise(() => revokePublicArtifactEdge({ kv: env.EDGE_KV! }, cmd.publicationId)));
      }
      return { revoked };
    }
    case "resolvePublication":
      return yield* live.resolvePublication(cmd.publicationId, cmd.secret);
    case "invokeAction": {
      const artifact = yield* artifacts.get(cmd.artifactId);
      if (!artifact || artifact.lifecycle === "deleted") return { ok: false, error: "artifact_not_found" };
      const rev = yield* artifacts.getRevision(cmd.artifactId);
      if (!rev) return { ok: false, error: "artifact_not_found" };
      const existingReceipt = yield* live.getActionReceipt(cmd.artifactId, cmd.requestId);
      if (existingReceipt) {
        return {
          ok: existingReceipt.status === "completed",
          ...(existingReceipt.result !== undefined ? { result: existingReceipt.result } : {}),
          ...(existingReceipt.error ? { error: existingReceipt.error } : {}),
          receipt: existingReceipt,
        };
      }
      const emitReceipt = Effect.fnUntraced(function* (
        receipt: import("@kiko/protocol/artifacts").ArtifactActionReceipt,
      ) {
        const tail = yield* live.listEventsAfter(cmd.artifactId, 0);
        yield* emit({
          artifactId: cmd.artifactId,
          seq: tail.latestSeq,
          causeId: null,
          createdAt: receipt.createdAt,
          payload: { kind: "action_receipt", receipt },
        });
      });
      const serverEntry = rev.manifest.serverEntry ?? "server.js";
      const serverSource = rev.files[serverEntry];
      if (!rev.manifest.permissions.actions.includes(cmd.actionName) && !serverSource) {
        const receipt = yield* live.recordActionReceipt({
          artifactId: cmd.artifactId,
          actionName: cmd.actionName,
          requestId: cmd.requestId,
          status: "rejected",
          error: "action_not_permitted",
        });
        yield* emitReceipt(receipt);
        return { ok: false, error: "action_not_permitted", receipt };
      }
      const actionSpec = rev.manifest.actions?.find((a) => a.name === cmd.actionName);
      if (actionSpec?.requiresApproval) {
        const receipt = yield* live.recordActionReceipt({
          artifactId: cmd.artifactId,
          actionName: cmd.actionName,
          requestId: cmd.requestId,
          status: "pending_approval",
          result: { args: cmd.args ?? {} },
          error: "approval_required",
        });
        yield* emitReceipt(receipt);
        return { ok: false, error: "approval_required", receipt };
      }
      if (serverSource) {
        const exec = yield* executeArtifactServerAction({
          djs,
          vault,
          artifactId: cmd.artifactId,
          revisionId: rev.id,
          manifest: rev.manifest,
          trusted: ctx?.trusted ?? true,
          serverSource,
          actionName: cmd.actionName,
          args: cmd.args,
          callBackendRpc: ctx?.callBackendRpc,
          getAppOrigin: ctx?.getAppOrigin,
        });
        const receipt = yield* live.recordActionReceipt({
          artifactId: cmd.artifactId,
          actionName: cmd.actionName,
          requestId: cmd.requestId,
          status: exec.ok ? "completed" : "failed",
          result: exec.ok ? exec.result : undefined,
          error: exec.ok ? undefined : exec.error,
          durationMs: exec.durationMs,
          logs: exec.logs,
        });
        yield* emitReceipt(receipt);
        return {
          ok: exec.ok,
          ...(exec.ok ? { result: exec.result } : { error: exec.error }),
          receipt,
        };
      }
      const receipt = yield* live.recordActionReceipt({
        artifactId: cmd.artifactId,
        actionName: cmd.actionName,
        requestId: cmd.requestId,
        status: "completed",
        result: { accepted: true, args: cmd.args ?? {} },
      });
      yield* emitReceipt(receipt);
      return { ok: true, result: receipt.result, receipt };
    }
    case "setPin":
      return { library: yield* artifacts.setPin(cmd.artifactId, cmd.pinned, cmd.pinOrder) };
    case "markOpened":
      return { library: yield* artifacts.markOpened(cmd.artifactId, cmd.lastView) };
    case "listEventsAfter":
      return yield* live.listEventsAfter(cmd.artifactId, cmd.afterSeq);
    case "exportBundle": {
      const artifact = yield* artifacts.get(cmd.artifactId);
      if (!artifact) return null;
      const revision = yield* artifacts.getRevision(artifact.id, cmd.revisionId);
      if (!revision) return null;
      const datasets = yield* live.listDatasets(artifact.id);
      return {
        format: "tock-artifact-export.v1",
        exportedAt: DateTime.formatIso(DateTime.makeUnsafe(revision.createdAt)),
        artifact: {
          id: artifact.id,
          title: artifact.title,
          description: artifact.description,
          layout: artifact.layout,
        },
        revision: {
          id: revision.id,
          revisionNumber: revision.revisionNumber,
          entry: revision.entry,
          runtimeVersion: revision.runtimeVersion,
          manifest: revision.manifest,
          files: revision.files,
        },
        datasets: datasets.map((d) => ({
          slot: d.slot,
          sequence: d.sequence,
          snapshot: d.snapshot,
          updatedAt: d.updatedAt,
        })),
      };
    }
    case "fork": {
      const source = yield* artifacts.get(cmd.artifactId);
      if (!source) return { ok: false, error: "artifact_not_found" };
      const rev = yield* artifacts.getRevision(source.id, cmd.revisionId);
      if (!rev) return { ok: false, error: "revision_not_found" };
      // Remix copies only source files and manifest — never owner bindings, publications, or credentials.
      const nextTitle = cmd.title?.trim() || `${source.title} (Fork)`;
      const res = yield* artifacts.create({
        title: nextTitle,
        description: cmd.description ?? source.description,
        sourceThreadId: null,
        entry: rev.entry,
        layout: source.layout,
        manifest: {
          ...rev.manifest,
          title: nextTitle,
          description: cmd.description ?? rev.manifest.description,
        },
        files: rev.files,
        author: cmd.author ?? "owner",
        reason: `fork:${source.id}@${rev.id}`,
      });
      if (res.ok) {
        yield* emit({
          artifactId: res.artifact.id,
          seq: res.eventSeq,
          causeId: null,
          createdAt: res.revision.createdAt,
          payload: { kind: "revision", revisionId: res.revision.id, revisionNumber: res.revision.revisionNumber, title: res.artifact.title, author: res.revision.author, reason: res.revision.reason },
        });
        yield* reconcileArtifactTriggers(res.artifact.id, { pauseAll: true });
      }
      return res;
    }
    case "dbListCollections": {
      const artifact = yield* artifacts.get(cmd.artifactId);
      if (!artifact || artifact.lifecycle === "deleted") return { ok: false as const, error: "artifact_not_found" };
      const collections = yield* live.dbListCollections(cmd.artifactId);
      return { ok: true as const, collections };
    }
    case "dbQuery": {
      const artifact = yield* artifacts.get(cmd.artifactId);
      if (!artifact || artifact.lifecycle === "deleted") return { ok: false as const, error: "artifact_not_found" };
      const res = yield* live.dbQuery(cmd.artifactId, cmd.collection, cmd.opts);
      return { ok: true as const, ...res };
    }
    case "dbGet": {
      const artifact = yield* artifacts.get(cmd.artifactId);
      if (!artifact || artifact.lifecycle === "deleted") return { ok: false as const, error: "artifact_not_found" };
      const record = yield* live.dbGet(cmd.artifactId, cmd.collection, cmd.id);
      return { ok: true as const, record };
    }
    case "dbPut": {
      const artifact = yield* artifacts.get(cmd.artifactId);
      if (!artifact || artifact.lifecycle === "deleted") return { ok: false as const, error: "artifact_not_found" };
      const res = yield* live.dbPut(cmd.artifactId, cmd.collection, {
        id: cmd.id,
        data: cmd.data,
        sortKey: cmd.sortKey,
        expectedVersion: cmd.expectedVersion,
      });
      if (res.ok) {
        yield* emit({
          artifactId: cmd.artifactId,
          seq: res.eventSeq,
          causeId: null,
          createdAt: res.record.updatedAt,
          payload: { kind: "db", collection: cmd.collection, op: "put", id: res.record.id, record: res.record },
        });
      }
      return res;
    }
    case "dbPatch": {
      const artifact = yield* artifacts.get(cmd.artifactId);
      if (!artifact || artifact.lifecycle === "deleted") return { ok: false as const, error: "artifact_not_found" };
      const res = yield* live.dbPatch(cmd.artifactId, cmd.collection, cmd.id, {
        patch: cmd.patch,
        sortKey: cmd.sortKey,
        expectedVersion: cmd.expectedVersion,
      });
      if (res.ok) {
        yield* emit({
          artifactId: cmd.artifactId,
          seq: res.eventSeq,
          causeId: null,
          createdAt: res.record.updatedAt,
          payload: { kind: "db", collection: cmd.collection, op: "patch", id: cmd.id, record: res.record },
        });
      }
      return res;
    }
    case "dbDelete": {
      const artifact = yield* artifacts.get(cmd.artifactId);
      if (!artifact || artifact.lifecycle === "deleted") return { ok: false as const, error: "artifact_not_found" };
      const res = yield* live.dbDelete(cmd.artifactId, cmd.collection, cmd.id);
      if (res.ok && res.deleted && res.eventSeq !== undefined) {
        const now = yield* Clock.currentTimeMillis;
        yield* emit({
          artifactId: cmd.artifactId,
          seq: res.eventSeq,
          causeId: null,
          createdAt: now,
          payload: { kind: "db", collection: cmd.collection, op: "delete", id: cmd.id },
        });
      }
      return res;
    }
    case "listActionReceipts": {
      const artifact = yield* artifacts.get(cmd.artifactId);
      if (!artifact || artifact.lifecycle === "deleted") return { ok: false as const, error: "artifact_not_found" };
      const receipts = yield* live.listActionReceipts(cmd.artifactId, cmd.limit);
      return { ok: true as const, receipts };
    }
    case "listTools":
      return { tools: yield* buildArtifactToolCatalog({ artifacts }, cmd) };
    case "callTool":
      return yield* runArtifactServerAction(
        { artifacts, artifactLive: live, djs, vault, emitEvent: emit, callBackendRpc: ctx?.callBackendRpc, getAppOrigin: ctx?.getAppOrigin },
        cmd,
      );
    case "reconcileTriggers":
      return yield* reconcileArtifactTriggers(cmd.artifactId, { pauseAll: cmd.pauseAll });
    default:
      return yield* executeArtifactExtCommand(cmd, ctx);
  }
});
