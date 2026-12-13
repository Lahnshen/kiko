import { projectDatasetValue, type ArtifactStreamEvent } from "@kiko/protocol/artifacts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DomainEvents } from "../platform/DomainEvents.js";
import { encodeJson } from "../platform/Json.js";
import { toBytes } from "../lib/crypto.js";
import { Djs } from "../runtime/Djs.js";
import { ArtifactLiveStore } from "../storage/ArtifactLiveStore.js";

const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const TRANSFORM_MAX_FUEL = 500_000;
const TRANSFORM_MEMORY_LIMIT = 8 << 20;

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
  readonly error?: string
}

export const applyTriggerToArtifactBindings = Effect.fn("Artifacts.applyTrigger")(function* (
  deps: {
    readonly live: ArtifactLiveStore["Service"]
    readonly djs: Djs["Service"]
    readonly events: DomainEvents["Service"]
  },
  triggerKind: "routine" | "webhook",
  triggerRef: string,
  rawPayload: unknown,
  meta: TriggerMeta = {},
) {
  const { live, djs, events } = deps;

  const bindings = yield* live.listBindingsForTrigger(triggerKind, triggerRef);
  if (bindings.length === 0) return [];

  const outcomes: TriggerBindingOutcome[] = [];

  for (const binding of bindings) {
    const projectedInput =
      binding.selectedFields.length > 0
        ? projectDatasetValue(rawPayload, binding.selectedFields)
        : rawPayload;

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
        yield* live.recordBindingResult(binding.id, { ok: true });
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

    yield* live.recordBindingResult(binding.id, { ok: true });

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
