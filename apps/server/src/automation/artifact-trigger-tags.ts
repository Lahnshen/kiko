import type { ArtifactCronTriggerSpec } from "@kiko/protocol/artifacts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { NotificationUrgency } from "../types.js";

export const MANAGED_CRON_ID_PREFIX = "artcron:";
export const MANAGED_WEBHOOK_ID_PREFIX = "artwh_";
export const MANAGED_CRON_BINDING_PREFIX = "artbnd:cron:";
export const MANAGED_WEBHOOK_BINDING_PREFIX = "artbnd:webhook:";
export const MANAGED_CRON_PROMPT_PREFIX = "[artifact-trigger:";
export const MANAGED_WEBHOOK_FILTER_PREFIX = "artifact-filter:\n";

export interface ManagedCronPayload {
  readonly artifactId: string;
  readonly key: string;
  readonly action: string;
  readonly timezone?: string;
  readonly input: Readonly<Record<string, unknown>>;
}

const ManagedCronPayloadSchema = Schema.Struct({
  artifactId: Schema.String,
  key: Schema.String,
  action: Schema.String,
  timezone: Schema.optional(Schema.String),
  input: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});

const decodeManagedCronJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(ManagedCronPayloadSchema),
);

export const managedTriggerTag = (artifactId: string, key: string): string =>
  `${artifactId}:${key}`;

export const managedCronRoutineId = (artifactId: string, key: string): string =>
  `${MANAGED_CRON_ID_PREFIX}${artifactId}:${key}`;

export const managedCronDescription = (artifactId: string, key: string): string =>
  `artifact:${artifactId}:${key}`;

export const managedCronBindingId = (artifactId: string, key: string): string =>
  `${MANAGED_CRON_BINDING_PREFIX}${artifactId}:${key}`;

export const managedWebhookId = (artifactId: string, key: string): string =>
  `${MANAGED_WEBHOOK_ID_PREFIX}${artifactId}_${key}`;

export const managedWebhookBindingId = (artifactId: string, key: string): string =>
  `${MANAGED_WEBHOOK_BINDING_PREFIX}${artifactId}:${key}`;

export const managedWebhookName = (
  artifactId: string,
  key: string,
  description?: string,
): string => {
  const tag = `[artifact:${artifactId}:${key}]`;
  const desc = description?.trim();
  return desc ? `${tag} ${desc.slice(0, 120)}` : tag;
};

export const isManagedArtifactWebhookId = (hookId: string): boolean =>
  hookId.startsWith(MANAGED_WEBHOOK_ID_PREFIX);

export const isManagedCronRoutineForArtifact = (
  routine: { readonly id: string; readonly description?: string | null },
  artifactId: string,
): boolean =>
  routine.id.startsWith(`${MANAGED_CRON_ID_PREFIX}${artifactId}:`) ||
  (routine.description ?? "").startsWith(`artifact:${artifactId}:`);

export const isManagedWebhookForArtifact = (
  hook: { readonly id: string; readonly name: string },
  artifactId: string,
): boolean =>
  hook.id.startsWith(`${MANAGED_WEBHOOK_ID_PREFIX}${artifactId}_`) ||
  hook.name.startsWith(`[artifact:${artifactId}:`);

export const isManagedBindingForArtifact = (
  binding: { readonly id: string },
  artifactId: string,
): boolean =>
  binding.id.startsWith(`${MANAGED_CRON_BINDING_PREFIX}${artifactId}:`) ||
  binding.id.startsWith(`${MANAGED_WEBHOOK_BINDING_PREFIX}${artifactId}:`);

export function encodeManagedCronPrompt(artifactId: string, spec: ArtifactCronTriggerSpec): string {
  const key = spec.key.trim();
  const payload = {
    artifactId,
    key,
    action: spec.action.trim(),
    ...(spec.timezone?.trim() ? { timezone: spec.timezone.trim() } : {}),
    input: spec.input ?? {},
  };
  return `${MANAGED_CRON_PROMPT_PREFIX}${artifactId}:${key}] ${JSON.stringify(payload)}`;
}

export function parseManagedCronPrompt(prompt: string): ManagedCronPayload | null {
  if (!prompt.startsWith(MANAGED_CRON_PROMPT_PREFIX)) return null;
  const closeIdx = prompt.indexOf("]");
  if (closeIdx < 0) return null;
  const rawJson = prompt.slice(closeIdx + 1).trim();
  const parsed = decodeManagedCronJson(rawJson);
  if (Option.isNone(parsed)) return null;
  return {
    artifactId: parsed.value.artifactId,
    key: parsed.value.key,
    action: parsed.value.action,
    ...(parsed.value.timezone ? { timezone: parsed.value.timezone } : {}),
    input: parsed.value.input ?? {},
  };
}

export function encodeManagedWebhookFilter(filterScript?: string): string {
  const trimmed = filterScript?.trim();
  return trimmed ? `${MANAGED_WEBHOOK_FILTER_PREFIX}${trimmed}` : "artifact-only";
}

export type DecodedWebhookFilter =
  | { readonly kind: "none" }
  | { readonly kind: "artifact-only" }
  | { readonly kind: "artifact-filter"; readonly script: string }
  | { readonly kind: "custom"; readonly script: string };

export function decodeManagedWebhookFilter(raw?: string | null): DecodedWebhookFilter {
  if (!raw || !raw.trim()) return { kind: "none" };
  if (raw === "artifact-only") return { kind: "artifact-only" };
  if (raw.startsWith(MANAGED_WEBHOOK_FILTER_PREFIX)) {
    return { kind: "artifact-filter", script: raw.slice(MANAGED_WEBHOOK_FILTER_PREFIX.length) };
  }
  return { kind: "custom", script: raw };
}

export interface ActionEmitSignals {
  readonly notifications: readonly {
    readonly title: string;
    readonly body: string;
    readonly urgency: NotificationUrgency;
  }[];
  readonly wakeMessages: readonly string[];
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/**
 * Extracts explicit notification or LLM-wake directives returned by a trigger-invoked `server.js` action.
 * By default, managed triggers stay strictly 0-token unless an action explicitly emits `{ notify }` or `{ wake: true, message }`.
 */
export function extractActionSignals(results: readonly unknown[]): ActionEmitSignals {
  const notifications: Array<{
    readonly title: string;
    readonly body: string;
    readonly urgency: NotificationUrgency;
  }> = [];
  const wakeMessages: string[] = [];

  for (const res of results) {
    const rec = asRecord(res);
    if (!rec) continue;
    const notify = asRecord(rec.notify);
    if (notify && typeof notify.title === "string" && typeof notify.body === "string") {
      const urgency: NotificationUrgency =
        notify.urgency === "low" || notify.urgency === "urgent" ? notify.urgency : "normal";
      notifications.push({ title: notify.title, body: notify.body, urgency });
    }
    if (rec.wake === true && typeof rec.message === "string" && rec.message.trim()) {
      wakeMessages.push(rec.message.trim());
    }
  }

  return { notifications, wakeMessages };
}
