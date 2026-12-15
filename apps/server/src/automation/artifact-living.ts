import { projectDatasetValue, type ArtifactStreamEvent } from "@kiko/protocol/artifacts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DomainEvents } from "../platform/DomainEvents.js";
import { encodeJson } from "../platform/Json.js";
import { toBytes } from "../lib/crypto.js";
import { executeArtifactServerAction } from "../runtime/artifact-actions.js";
import { Djs } from "../runtime/Djs.js";
import { ArtifactLiveStore } from "../storage/ArtifactLiveStore.js";
import type { Artifacts } from "../storage/Artifacts.js";
import type { Vault } from "../storage/Vault.js";

const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const TRANSFORM_MAX_FUEL = 500_000;
const TRANSFORM_MEMORY_LIMIT = 8 << 20;
const BINDING_RUN_WRITE_INTERVAL_MS = 15 * 60_000;

const bindingRunRecordFresh = (
  binding: {
    readonly failureCount: number
    readonly lastError: string | null
    readonly lastRunAt: number | null
  },
  now: number,
) =>
  binding.failureCount === 0 &&
  binding.lastError === null &&
  binding.lastRunAt !== null &&
  now - binding.lastRunAt < BINDING_RUN_WRITE_INTERVAL_MS;

export interface TriggerMeta {
  readonly sourceEventId?: string | null
  readonly sourceTimestamp?: number | null
  readonly causeId?: string | null
}

export interface TriggerBindingOutcome {
  readonly bindingId: string
  readonly artifactId: string
  readonly datasetSlot: string
  readonly ok: boolean
  readonly applied: boolean
  readonly result?: unknown
  readonly error?: string
}

export const applyTriggerToArtifactBindings = Effect.fn("Artifacts.applyTrigger")(function* (
  deps: {
    readonly live: ArtifactLiveStore["Service"]
    readonly djs: Djs["Service"]
    readonly events: DomainEvents["Service"]
    readonly artifacts?: Artifacts["Service"]
    readonly vault?: Vault["Service"]
  },
  triggerKind: "routine" | "webhook",
  triggerRef: string,
  rawPayload: unknown,
  meta: TriggerMeta = {},
) {
  const { live, djs, events, artifacts, vault } = deps;

  const bindings = yield* live.listBindingsForTrigger(triggerKind, triggerRef);
  if (bindings.length === 0) return [];

  const outcomes: TriggerBindingOutcome[] = [];

  for (const binding of bindings) {
    const projectedInput =
      binding.selectedFields.length > 0
        ? projectDatasetValue(rawPayload, binding.selectedFields)
        : rawPayload;

    // Direct `server.js` action trigger (`datasetSlot: "@action:<actionName>"`):
    // lets any Tock Routine or HMAC-verified Webhook drive an artifact's full-stack backend handler.
    if (binding.datasetSlot.startsWith("@action:") && artifacts && vault) {
      const actionName = binding.datasetSlot.slice("@action:".length).trim();
      const rev = yield* artifacts.getRevision(binding.artifactId);
      const serverEntry = rev?.manifest.serverEntry ?? "server.js";
      const serverSource = rev?.files[serverEntry];
      if (!rev || !serverSource || !actionName) {
        const err = !rev ? "artifact_not_found" : !serverSource ? "server_entry_missing" : "invalid_action_name";
        yield* live.recordBindingResult(binding.id, { ok: false, error: err });
        outcomes.push({
          bindingId: binding.id,
          artifactId: binding.artifactId,
          datasetSlot: binding.datasetSlot,
          ok: false,
          applied: false,
          error: err,
        });
        continue;
      }
      const actionSpec = rev.manifest.actions?.find((a) => a.name === actionName);
      if (actionSpec?.requiresApproval) {
        const err = "approval_required_for_trigger";
        yield* live.recordBindingResult(binding.id, { ok: false, error: err });
        outcomes.push({
          bindingId: binding.id,
          artifactId: binding.artifactId,
          datasetSlot: binding.datasetSlot,
          ok: false,
          applied: false,
          error: err,
        });
        continue;
      }
      const now = yield* Clock.currentTimeMillis;
      const requestId = `trig_${triggerKind}_${meta.sourceEventId ?? now}_${binding.id}`;
      const spreadInput =
        projectedInput !== null && typeof projectedInput === "object" && !Array.isArray(projectedInput)
          ? (projectedInput as Record<string, unknown>)
          : undefined;
      const exec = yield* executeArtifactServerAction({
        djs,
        vault,
        artifactId: binding.artifactId,
        revisionId: rev.id,
        serverSource,
        actionName,
        args: {
          ...spreadInput,
          input: projectedInput,
          trigger: {
            kind: triggerKind,
            ref: triggerRef,
            sourceEventId: meta.sourceEventId ?? null,
            sourceTimestamp: meta.sourceTimestamp ?? now,
          },
        },
      });
      const receipt = yield* live.recordActionReceipt({
        artifactId: binding.artifactId,
        actionName,
        requestId,
        status: exec.ok ? "completed" : "failed",
        result: exec.ok ? exec.result : undefined,
        error: exec.ok ? undefined : exec.error,
        durationMs: exec.durationMs,
        logs: exec.logs,
      });
      const tail = yield* live.listEventsAfter(binding.artifactId, 0);
      yield* events.announce("artifact.event", {
        artifactId: binding.artifactId,
        seq: tail.latestSeq,
        causeId: meta.causeId ?? null,
        createdAt: receipt.createdAt,
        payload: { kind: "action_receipt", receipt },
      } satisfies ArtifactStreamEvent);
      yield* live.recordBindingResult(
        binding.id,
        exec.ok ? { ok: true } : { ok: false, error: exec.error ?? "server_action_failed" },
      );
      outcomes.push({
        bindingId: binding.id,
        artifactId: binding.artifactId,
        datasetSlot: binding.datasetSlot,
        ok: exec.ok,
        applied: exec.ok,
        ...(exec.ok ? { result: exec.result } : { error: exec.error }),
      });
      continue;
    }

    let nextSnapshot: unknown = projectedInput;

    if (binding.transformScript?.trim()) {
      const existing = yield* live.getDataset(binding.artifactId, binding.datasetSlot);
      const run = yield* djs.runCode(
        binding.transformScript,
        {
          input: projectedInput,
          previous: existing?.snapshot ?? null,
          meta: {
            triggerKind,
            triggerRef,
            sourceEventId: meta.sourceEventId ?? null,
            sourceTimestamp: meta.sourceTimestamp ?? null,
          },
        },
        {
          readOnly: true,
          artifactId: binding.artifactId,
          maxFuel: TRANSFORM_MAX_FUEL,
          memoryLimit: TRANSFORM_MEMORY_LIMIT,
        },
      );

      if (!run.ok) {
        const err = run.error ?? "transform_failed";
        yield* live.recordDatasetFailure(binding.artifactId, binding.datasetSlot, err);
        yield* live.recordBindingResult(binding.id, { ok: false, error: err });
        outcomes.push({
          bindingId: binding.id,
          artifactId: binding.artifactId,
          datasetSlot: binding.datasetSlot,
          ok: false,
          applied: false,
          error: err,
        });
        continue;
      }

      if (run.valueJson === undefined) {
        // Transform returned undefined -> explicit no-op (keep existing snapshot).
        const nowForBinding = yield* Clock.currentTimeMillis;
        if (!bindingRunRecordFresh(binding, nowForBinding)) {
          yield* live.recordBindingResult(binding.id, { ok: true });
        }
        outcomes.push({
          bindingId: binding.id,
          artifactId: binding.artifactId,
          datasetSlot: binding.datasetSlot,
          ok: true,
          applied: false,
        });
        continue;
      }

      const decoded = decodeJsonUnknown(run.valueJson);
      if (Option.isNone(decoded)) {
        const err = "transform_invalid_json";
        yield* live.recordDatasetFailure(binding.artifactId, binding.datasetSlot, err);
        yield* live.recordBindingResult(binding.id, { ok: false, error: err });
        outcomes.push({
          bindingId: binding.id,
          artifactId: binding.artifactId,
          datasetSlot: binding.datasetSlot,
          ok: false,
          applied: false,
          error: err,
        });
        continue;
      }
      nextSnapshot = decoded.value;
    }

    const saved = yield* live.upsertDatasetSnapshot({
      artifactId: binding.artifactId,
      slot: binding.datasetSlot,
      snapshot: nextSnapshot,
      sourceEventId: meta.sourceEventId ?? null,
      sourceTimestamp: meta.sourceTimestamp ?? null,
      causeId: meta.causeId ?? null,
    });

    if (!saved.ok) {
      yield* live.recordDatasetFailure(binding.artifactId, binding.datasetSlot, saved.error);
      yield* live.recordBindingResult(binding.id, { ok: false, error: saved.error });
      outcomes.push({
        bindingId: binding.id,
        artifactId: binding.artifactId,
        datasetSlot: binding.datasetSlot,
        ok: false,
        applied: false,
        error: saved.error,
      });
      continue;
    }

    const nowForBinding = yield* Clock.currentTimeMillis;
    if (saved.applied || !bindingRunRecordFresh(binding, nowForBinding)) {
      yield* live.recordBindingResult(binding.id, { ok: true });
    }

    if (saved.applied && saved.eventSeq !== undefined) {
      const encoded = yield* encodeJson(saved.dataset.snapshot ?? null);
      const wsSnapshot: unknown = toBytes(encoded).byteLength <= 64 * 1024 ? saved.dataset.snapshot : undefined;
      const ev: ArtifactStreamEvent = {
        artifactId: binding.artifactId,
        seq: saved.eventSeq,
        causeId: meta.causeId ?? null,
        createdAt: saved.dataset.updatedAt,
        payload: {
          kind: "dataset",
          slot: binding.datasetSlot,
          datasetSequence: saved.dataset.sequence,
          snapshot: wsSnapshot,
          updatedAt: saved.dataset.updatedAt,
        },
      };
      yield* events.announce("artifact.event", ev);
    }

    outcomes.push({
      bindingId: binding.id,
      artifactId: binding.artifactId,
      datasetSlot: binding.datasetSlot,
      ok: true,
      applied: saved.applied,
    });
  }

  return outcomes;
});
