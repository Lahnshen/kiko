import type { ArtifactLifecycle } from "@kiko/protocol/artifacts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import { bytesToHex } from "../lib/crypto.js";
import { ArtifactLiveStore } from "../storage/ArtifactLiveStore.js";
import { Artifacts } from "../storage/Artifacts.js";
import { Settings } from "../storage/Settings.js";
import { Vault } from "../storage/Vault.js";
import {
  encodeManagedCronPrompt,
  encodeManagedWebhookFilter,
  isManagedBindingForArtifact,
  isManagedCronRoutineForArtifact,
  isManagedWebhookForArtifact,
  managedCronBindingId,
  managedCronDescription,
  managedCronRoutineId,
  managedWebhookBindingId,
  managedWebhookId,
  managedWebhookName,
} from "./artifact-trigger-tags.js";
import { Routines } from "./Routines.js";
import { Webhooks } from "./Webhooks.js";

export interface ReconcileArtifactTriggersOptions {
  /** Force all managed triggers for this artifact to be reconciled in a paused (`enabled: false`) state. */
  readonly pauseAll?: boolean;
}

export interface ReconciledCronSummary {
  readonly key: string;
  readonly routineId: string;
  readonly bindingId: string;
  readonly action: string;
  readonly schedule: string;
  readonly enabled: boolean;
}

export interface ReconciledWebhookSummary {
  readonly key: string;
  readonly webhookId: string;
  readonly bindingId: string;
  readonly action: string;
  readonly secretName: string;
  readonly enabled: boolean;
}

export interface ReconcileArtifactTriggersResult {
  readonly artifactId: string;
  readonly lifecycle: ArtifactLifecycle | "missing";
  readonly crons: readonly ReconciledCronSummary[];
  readonly webhooks: readonly ReconciledWebhookSummary[];
  readonly removedRoutines: readonly string[];
  readonly removedWebhooks: readonly string[];
  readonly removedBindings: readonly string[];
  readonly errors: readonly {
    readonly kind: "cron" | "webhook";
    readonly key: string;
    readonly error: string;
  }[];
}

/**
 * Idempotently reconciles an artifact's declared `manifest.triggers` (`crons` & `webhooks`)
 * into Tock's managed routines, webhooks, and `@action:<name>` artifact bindings.
 *
 * - Active artifacts add/update declared triggers and remove orphaned ones.
 * - Archived artifacts disable managed routines (canceling alarms), webhooks, and bindings.
 * - Deleted or missing artifacts delete all managed routines, webhooks, and bindings.
 */
export const reconcileArtifactTriggers = Effect.fn("Artifacts.reconcileTriggers")(function* (
  artifactId: string,
  opts?: ReconcileArtifactTriggersOptions,
) {
  const artifacts = yield* Artifacts;
  const live = yield* ArtifactLiveStore;
  const routines = yield* Routines;
  const webhooks = yield* Webhooks;
  const settings = yield* Settings;
  const vault = yield* Vault;
  const random = yield* SecureRandom.SecureRandom;

  const artifact = yield* artifacts.get(artifactId);
  const rev = artifact ? yield* artifacts.getRevision(artifactId) : undefined;
  const cfg = yield* settings.get();

  const [allRoutines, allHooks, allBindings] = yield* Effect.all([
    routines.list(),
    webhooks.listHooks(),
    live.listBindings(artifactId),
  ]);

  const existingRoutines = new Map(
    allRoutines.filter((r) => isManagedCronRoutineForArtifact(r, artifactId)).map((r) => [r.id, r]),
  );
  const existingHooks = new Map(
    allHooks.filter((w) => isManagedWebhookForArtifact(w, artifactId)).map((w) => [w.id, w]),
  );
  const existingBindings = new Map(
    allBindings.filter((b) => isManagedBindingForArtifact(b, artifactId)).map((b) => [b.id, b]),
  );

  const removedRoutines: string[] = [];
  const removedWebhooks: string[] = [];
  const removedBindings: string[] = [];
  const errors: Array<{
    readonly kind: "cron" | "webhook";
    readonly key: string;
    readonly error: string;
  }> = [];

  if (!artifact || artifact.lifecycle === "deleted" || !rev) {
    for (const r of existingRoutines.values()) {
      if (yield* routines.delete(r.id)) removedRoutines.push(r.id);
    }
    for (const w of existingHooks.values()) {
      if (yield* webhooks.deleteHook(w.id)) {
        removedWebhooks.push(w.id);
        yield* vault.delete(w.secretName);
      }
    }
    for (const b of existingBindings.values()) {
      if (yield* live.deleteBinding(b.id)) removedBindings.push(b.id);
    }
    return {
      artifactId,
      lifecycle: artifact?.lifecycle ?? "missing",
      crons: [],
      webhooks: [],
      removedRoutines,
      removedWebhooks,
      removedBindings,
      errors,
    };
  }

  if (artifact.lifecycle === "archived") {
    for (const r of existingRoutines.values()) {
      if (r.enabled || r.schedulerJobId) {
        yield* routines
          .upsert(
            {
              id: r.id,
              name: r.name,
              description: r.description,
              triggerKind: r.triggerKind ?? "schedule",
              schedule: r.schedule,
              scheduleType: r.scheduleType,
              prompt: r.prompt,
              checkScript: r.checkScript,
              quietIfUnchanged: r.quietIfUnchanged,
              enabled: false,
              channelId: r.channelId,
            },
            cfg.timezone,
          )
          .pipe(
            Effect.catch((err) =>
              Effect.sync(() => {
                errors.push({ kind: "cron", key: r.id, error: err.message });
              }),
            ),
          );
      }
    }
    for (const w of existingHooks.values()) {
      if (w.enabled) {
        yield* webhooks.upsertHook({ id: w.id, enabled: false });
      }
    }
    for (const b of existingBindings.values()) {
      if (b.enabled || b.pausedReason !== "artifact_archived") {
        yield* live.setBindingEnabled(b.id, false, "artifact_archived");
      }
    }
    return {
      artifactId,
      lifecycle: "archived",
      crons: [],
      webhooks: [],
      removedRoutines,
      removedWebhooks,
      removedBindings,
      errors,
    };
  }

  const desiredCrons = rev.manifest.triggers?.crons ?? [];
  const desiredWebhooks = rev.manifest.triggers?.webhooks ?? [];
  const desiredRoutineIds = new Set<string>();
  const desiredWebhookIds = new Set<string>();
  const desiredBindingIds = new Set<string>();
  const crons: ReconciledCronSummary[] = [];
  const reconciledWebhooks: ReconciledWebhookSummary[] = [];

  for (const spec of desiredCrons) {
    const key = spec.key.trim();
    const action = spec.action.trim();
    const schedule = spec.schedule.trim();
    if (!key || !action || !schedule) continue;

    const routineId = managedCronRoutineId(artifactId, key);
    const bindingId = managedCronBindingId(artifactId, key);
    const enabled = opts?.pauseAll ? false : spec.enabled !== false;
    const name = `[${artifact.title}] ${key}`.slice(0, 120);
    const description = managedCronDescription(artifactId, key);
    const prompt = encodeManagedCronPrompt(artifactId, spec);
    const timezone = spec.timezone?.trim() || cfg.timezone;

    const prevRoutine = existingRoutines.get(routineId);
    const routineMatches =
      prevRoutine !== undefined &&
      prevRoutine.name === name &&
      prevRoutine.description === description &&
      prevRoutine.schedule === schedule &&
      prevRoutine.scheduleType === "cron" &&
      prevRoutine.prompt === prompt &&
      prevRoutine.checkScript === null &&
      prevRoutine.quietIfUnchanged === false &&
      prevRoutine.enabled === enabled &&
      (!enabled || prevRoutine.schedulerJobId !== null);

    let routineOk = true;
    if (!routineMatches) {
      const saved = yield* routines
        .upsert(
          {
            id: routineId,
            name,
            description,
            triggerKind: "schedule",
            schedule,
            scheduleType: "cron",
            prompt,
            checkScript: null,
            quietIfUnchanged: false,
            enabled,
          },
          timezone,
        )
        .pipe(
          Effect.as(true),
          Effect.catch((err) => {
            errors.push({ kind: "cron", key, error: err.message });
            return Effect.succeed(false);
          }),
        );
      routineOk = saved;
    }

    if (!routineOk) continue;

    desiredRoutineIds.add(routineId);
    desiredBindingIds.add(bindingId);

    const datasetSlot = `@action:${action}`;
    const prevBinding = existingBindings.get(bindingId);
    const bindingMatches =
      prevBinding !== undefined &&
      prevBinding.datasetSlot === datasetSlot &&
      prevBinding.trigger.kind === "routine" &&
      prevBinding.trigger.routineId === routineId &&
      prevBinding.enabled === enabled;

    if (!bindingMatches) {
      yield* live.upsertBinding({
        id: bindingId,
        artifactId,
        datasetSlot,
        trigger: { kind: "routine", routineId },
        enabled,
      });
    }

    crons.push({ key, routineId, bindingId, action, schedule, enabled });
  }

  for (const spec of desiredWebhooks) {
    const key = spec.key.trim();
    const action = spec.action.trim();
    if (!key || !action) continue;

    const webhookId = managedWebhookId(artifactId, key);
    const bindingId = managedWebhookBindingId(artifactId, key);
    const enabled = opts?.pauseAll ? false : spec.enabled !== false;
    const name = managedWebhookName(artifactId, key, spec.description);
    const filterScript = encodeManagedWebhookFilter(spec.filterScript);

    desiredWebhookIds.add(webhookId);
    desiredBindingIds.add(bindingId);

    const prevHook = existingHooks.get(webhookId);
    const hookMatches =
      prevHook !== undefined &&
      prevHook.name === name &&
      prevHook.filterScript === filterScript &&
      prevHook.enabled === enabled;

    const hook = hookMatches
      ? prevHook
      : yield* webhooks.upsertHook({
          id: webhookId,
          name,
          filterScript,
          enabled,
        });

    const existingSecret = yield* vault.resolve(hook.secretName);
    if (!existingSecret) {
      const token = `whsec_${bytesToHex(yield* random.randomBytes(24))}`;
      yield* vault
        .set(
          hook.secretName,
          token,
          `Managed webhook secret for artifact ${artifactId}:${key}`,
          "webhook",
          "",
        )
        .pipe(Effect.ignore);
    }

    const datasetSlot = `@action:${action}`;
    const prevBinding = existingBindings.get(bindingId);
    const bindingMatches =
      prevBinding !== undefined &&
      prevBinding.datasetSlot === datasetSlot &&
      prevBinding.trigger.kind === "webhook" &&
      prevBinding.trigger.webhookId === webhookId &&
      prevBinding.enabled === enabled;

    if (!bindingMatches) {
      yield* live.upsertBinding({
        id: bindingId,
        artifactId,
        datasetSlot,
        trigger: { kind: "webhook", webhookId },
        enabled,
      });
    }

    reconciledWebhooks.push({
      key,
      webhookId,
      bindingId,
      action,
      secretName: hook.secretName,
      enabled,
    });
  }

  for (const r of existingRoutines.values()) {
    if (!desiredRoutineIds.has(r.id)) {
      if (yield* routines.delete(r.id)) removedRoutines.push(r.id);
    }
  }
  for (const w of existingHooks.values()) {
    if (!desiredWebhookIds.has(w.id)) {
      if (yield* webhooks.deleteHook(w.id)) {
        removedWebhooks.push(w.id);
        yield* vault.delete(w.secretName);
      }
    }
  }
  for (const b of existingBindings.values()) {
    if (!desiredBindingIds.has(b.id)) {
      if (yield* live.deleteBinding(b.id)) removedBindings.push(b.id);
    }
  }

  return {
    artifactId,
    lifecycle: "active",
    crons,
    webhooks: reconciledWebhooks,
    removedRoutines,
    removedWebhooks,
    removedBindings,
    errors,
  };
});
