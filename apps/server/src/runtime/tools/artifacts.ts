import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, bool, lit, map, num, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import { ARTIFACT_RUNTIME_CATALOG } from "@kiko/artifact-runtime/catalog";
import {
  ARTIFACT_RUNTIME_VERSION,
  type ArtifactDatasetProjection,
  type ArtifactLifecycle,
  type ArtifactPatchOp,
  type ArtifactRefreshMode,
  type ArtifactStateScope,
} from "@kiko/protocol/artifacts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { errText, okJson, runEffect, strEnum, type KikoToolsDeps } from "./helpers.js";

const PatchOpSchema = union([
  obj({ kind: lit("create"), path: str({ minLength: 1 }), content: str() }),
  obj({ kind: lit("replace"), path: str({ minLength: 1 }), content: str() }),
  obj({
    kind: lit("patch"),
    path: str({ minLength: 1 }),
    find: str({ minLength: 1 }),
    replace: str(),
    all: opt(bool()),
  }),
  obj({ kind: lit("delete"), path: str({ minLength: 1 }) }),
  obj({ kind: lit("rename"), from: str({ minLength: 1 }), to: str({ minLength: 1 }) }),
]);

const ProjectionSchema = obj({
  slot: str({ minLength: 1 }),
  allowedFields: arr(str()),
});

const ArtifactToolParams = obj({
  action: strEnum([
    "discover", "create", "read", "patch", "restore", "list", "list_revisions",
    "set_lifecycle", "pin", "state_get", "state_patch", "dataset_read", "dataset_update",
    "bind_dataset", "list_bindings", "set_binding_enabled", "publish", "list_publications",
    "rotate_publication", "revoke_publication", "invoke_action", "fork", "promote",
  ]),
  artifactId: opt(str({ minLength: 1 })),
  id: opt(str()),
  title: opt(str({ minLength: 1 })),
  description: opt(str()),
  entry: opt(str()),
  layout: opt(union([lit("inline"), lit("split"), lit("full"), lit("auto")])),
  files: opt(map(str())),
  datasets: opt(arr(str())),
  actions: opt(arr(str())),
  stateScopes: opt(arr(union([lit("personal"), lit("shared"), lit("draft")]))),
  revisionId: opt(str()),
  targetRevisionId: opt(str()),
  expectedRevisionNumber: opt(num()),
  ops: opt(arr(PatchOpSchema)),
  file: opt(str()),
  startLine: opt(num()),
  endLine: opt(num()),
  filter: opt(str()),
  query: opt(str()),
  lifecycle: opt(union([lit("active"), lit("archived"), lit("deleted"), lit("all")])),
  limit: opt(num()),
  reason: opt(str()),
  pinned: opt(bool()),
  pinOrder: opt(num()),
  scope: opt(union([lit("personal"), lit("shared"), lit("draft")])),
  value: opt(unknown()),
  expectedVersion: opt(num()),
  slot: opt(str()),
  datasetSlot: opt(str()),
  snapshot: opt(unknown()),
  cursor: opt(str()),
  sourceEventId: opt(str()),
  freshnessMs: opt(num()),
  bindingId: opt(str()),
  pausedReason: opt(str()),
  triggerKind: opt(union([lit("routine"), lit("webhook"), lit("manual")])),
  triggerRef: opt(str()),
  selectedFields: opt(arr(str())),
  transformScript: opt(str()),
  enabled: opt(bool()),
  publicationId: opt(str()),
  refreshMode: opt(union([lit("frozen"), lit("live"), lit("follow_releases")])),
  projections: opt(arr(ProjectionSchema)),
  allowRemix: opt(bool()),
  allowDownload: opt(bool()),
  expiresAt: opt(num()),
  actionName: opt(str()),
  requestId: opt(str()),
  actionArgs: opt(map(unknown())),
  workspacePaths: opt(arr(str())),
});

const formatArtifactUrl = (deps: KikoToolsDeps, path: string): string => {
  const origin = deps.getAppOrigin?.().trim().replace(/\/$/, "");
  return origin ? `${origin}${path}` : path;
};

export function createArtifactTool(deps: KikoToolsDeps): ToolRegistration {
  return defineTool({
    name: "artifact",
    description:
      "Full backend access to create, edit, inspect, update, bind, fork, promote, and publish living Tock Artifacts built with Preact, @preact/signals, htm, @tock/ui (full Yuki-themed UI library on @ui-sdk/web), raw @ui-sdk/web custom elements, @tock/charts (EvilCharts ECharts: AreaChart, LineChart, BarChart, ComposedChart, PieChart, RadialChart, RadarChart, SankeyChart, HeatmapChart), @tock/icons (Hugeicons), CSS transitions, and motion/mini. Fonts are Yuki defaults (Allo UI, Faculty Glyphic headings/titles, Paper Mono strictly for code/diffs). Always share the returned standalone `url` as a clickable Markdown link in your reply (opens full-page without the Tock sidebar — never inline artifact HTML/JS in chat). Actions: discover, create, read, patch, restore, list, list_revisions, set_lifecycle, pin, state_get, state_patch, dataset_read, dataset_update, bind_dataset, list_bindings, set_binding_enabled, publish, list_publications, rotate_publication, revoke_publication, invoke_action, fork, promote.",
    parameters: ArtifactToolParams,
    execute: (args, api) =>
      runEffect(
        deps,
        Effect.gen(function* () {
          const targetId = args.artifactId ?? args.id;

          switch (args.action) {
            case "discover": {
              const q = args.filter?.trim().toLowerCase();
              const elements = q
                ? ARTIFACT_RUNTIME_CATALOG.uiSdkElements.filter((el) => el.includes(q))
                : ARTIFACT_RUNTIME_CATALOG.uiSdkElements;
              const uiComponents = q
                ? ARTIFACT_RUNTIME_CATALOG.uiComponents.filter((name) => name.toLowerCase().includes(q))
                : ARTIFACT_RUNTIME_CATALOG.uiComponents;
              const chartComponents = q
                ? ARTIFACT_RUNTIME_CATALOG.chartComponents.filter((name) => name.toLowerCase().includes(q))
                : ARTIFACT_RUNTIME_CATALOG.chartComponents;
              return okJson({
                ...ARTIFACT_RUNTIME_CATALOG,
                uiSdkElements: elements,
                uiComponents,
                chartComponents,
              });
            }

            case "create": {
              if (!args.title || !args.files) {
                return errText('action "create" requires title and files.');
              }
              const channelId = (yield* deps.getChannelForSession(String(api.conversationId)))?.threadId ?? null;
              const stateScopes: readonly ArtifactStateScope[] = args.stateScopes ?? ["personal"];
              const datasets = args.datasets ?? [];
              const actions = args.actions ?? [];
              const result = yield* deps.artifacts.create({
                id: targetId,
                title: args.title,
                description: args.description,
                sourceThreadId: channelId,
                entry: args.entry ?? "app.js",
                layout: args.layout ?? "auto",
                manifest: {
                  entry: args.entry ?? "app.js",
                  runtimeVersion: ARTIFACT_RUNTIME_VERSION,
                  title: args.title,
                  description: args.description,
                  layout: args.layout ?? "auto",
                  datasets: datasets.map((slot) => ({ slot })),
                  actions: actions.map((name) => ({ name })),
                  permissions: { stateScopes, datasets, actions },
                },
                files: args.files,
                author: "agent",
                reason: args.reason ?? "create",
              });
              if (!result.ok) {
                return okJson({
                  ok: false,
                  error: result.error,
                  message: result.message,
                  issues: result.issues ?? [],
                });
              }
              yield* deps.onArtifactEvent({
                artifactId: result.artifact.id,
                seq: result.eventSeq,
                causeId: null,
                createdAt: result.revision.createdAt,
                payload: {
                  kind: "revision",
                  revisionId: result.revision.id,
                  revisionNumber: result.revision.revisionNumber,
                  title: result.artifact.title,
                  author: result.revision.author,
                  reason: result.revision.reason,
                },
              });
              return okJson({
                ok: true,
                artifactId: result.artifact.id,
                title: result.artifact.title,
                revisionId: result.revision.id,
                revisionNumber: result.revision.revisionNumber,
                url: formatArtifactUrl(deps, `/a/${result.artifact.id}`),
                fileCount: result.revision.fileCount,
                totalBytes: result.revision.totalBytes,
              });
            }

            case "read": {
              if (!targetId) return errText('action "read" requires artifactId.');
              const artifact = yield* deps.artifacts.get(targetId);
              if (!artifact) return errText(`Artifact not found: ${targetId}`);
              const rev = yield* deps.artifacts.getRevision(targetId, args.revisionId);
              if (!rev) return errText(`Revision not found for artifact ${targetId}`);
              if (args.file) {
                const content = rev.files[args.file];
                if (content === undefined) {
                  return errText(`File "${args.file}" not found. Available: ${Object.keys(rev.files).join(", ")}`);
                }
                const lines = content.split("\n");
                const start = Math.max(1, Math.floor(args.startLine ?? 1));
                const end = Math.min(lines.length, Math.floor(args.endLine ?? lines.length));
                return okJson({
                  artifactId: artifact.id,
                  revisionId: rev.id,
                  revisionNumber: rev.revisionNumber,
                  file: args.file,
                  totalLines: lines.length,
                  startLine: start,
                  endLine: end,
                  content: lines.slice(start - 1, end).join("\n"),
                });
              }
              const datasets = yield* deps.artifactLive.listDatasets(artifact.id);
              return okJson({
                artifact,
                url: formatArtifactUrl(deps, `/a/${artifact.id}`),
                revision: {
                  id: rev.id,
                  revisionNumber: rev.revisionNumber,
                  entry: rev.entry,
                  manifest: rev.manifest,
                  files: Object.entries(rev.files).map(([path, body]) => ({
                    path,
                    lines: body.split("\n").length,
                    bytes: new TextEncoder().encode(body).byteLength,
                  })),
                },
                datasets: datasets.map((d) => ({
                  slot: d.slot,
                  sequence: d.sequence,
                  lastSuccessAt: d.lastSuccessAt,
                  lastError: d.lastError,
                })),
              });
            }

            case "patch": {
              if (!targetId || !args.ops) return errText('action "patch" requires artifactId and ops.');
              const current = yield* deps.artifacts.getRevision(targetId);
              if (!current) return errText(`Artifact not found: ${targetId}`);
              const nextDatasets = args.datasets ?? current.manifest.permissions.datasets;
              const nextActions = args.actions ?? current.manifest.permissions.actions;
              const result = yield* deps.artifacts.patch({
                artifactId: targetId,
                expectedRevisionNumber: args.expectedRevisionNumber,
                ops: args.ops as readonly ArtifactPatchOp[],
                manifestPatch: {
                  ...(args.title ? { title: args.title } : {}),
                  ...(args.description !== undefined ? { description: args.description } : {}),
                  ...(args.datasets ? { datasets: args.datasets.map((slot) => ({ slot })) } : {}),
                  ...(args.actions ? { actions: args.actions.map((name) => ({ name })) } : {}),
                  permissions: {
                    ...current.manifest.permissions,
                    datasets: nextDatasets,
                    actions: nextActions,
                  },
                },
                author: "agent",
                reason: args.reason ?? "patch",
              });
              if (!result.ok) {
                return okJson({
                  ok: false,
                  error: result.error,
                  message: result.message,
                  issues: result.issues ?? [],
                  currentRevisionNumber: result.currentRevisionNumber,
                });
              }
              yield* deps.onArtifactEvent({
                artifactId: result.artifact.id,
                seq: result.eventSeq,
                causeId: null,
                createdAt: result.revision.createdAt,
                payload: {
                  kind: "revision",
                  revisionId: result.revision.id,
                  revisionNumber: result.revision.revisionNumber,
                  title: result.artifact.title,
                  author: result.revision.author,
                  reason: result.revision.reason,
                },
              });
              return okJson({
                ok: true,
                artifactId: result.artifact.id,
                url: `/a/${result.artifact.id}`,
                revisionId: result.revision.id,
                revisionNumber: result.revision.revisionNumber,
                fileCount: result.revision.fileCount,
                totalBytes: result.revision.totalBytes,
              });
            }

            case "restore": {
              const revId = args.targetRevisionId ?? args.revisionId;
              if (!targetId || !revId) return errText('action "restore" requires artifactId and targetRevisionId.');
              const result = yield* deps.artifacts.restoreRevision({
                artifactId: targetId,
                targetRevisionId: revId,
                author: "agent",
                reason: args.reason,
              });
              if (!result.ok) return errText(result.message);
              yield* deps.onArtifactEvent({
                artifactId: result.artifact.id,
                seq: result.eventSeq,
                causeId: null,
                createdAt: result.revision.createdAt,
                payload: {
                  kind: "revision",
                  revisionId: result.revision.id,
                  revisionNumber: result.revision.revisionNumber,
                  title: result.artifact.title,
                  author: result.revision.author,
                  reason: result.revision.reason,
                },
              });
              return okJson({
                ok: true,
                artifactId: result.artifact.id,
                revisionId: result.revision.id,
                revisionNumber: result.revision.revisionNumber,
              });
            }

            case "list": {
              const [items, library] = yield* Effect.all([
                deps.artifacts.list({
                  query: args.query,
                  lifecycle: args.lifecycle ?? "active",
                  limit: args.limit ?? 30,
                }),
                deps.artifacts.listLibrary(),
              ]);
              return okJson({ artifacts: items, library });
            }

            case "list_revisions": {
              if (!targetId) return errText('action "list_revisions" requires artifactId.');
              const revisions = yield* deps.artifacts.listRevisions(targetId, args.limit ?? 30);
              return okJson({ artifactId: targetId, revisions });
            }

            case "set_lifecycle": {
              if (!targetId || !args.lifecycle || args.lifecycle === "all") {
                return errText('action "set_lifecycle" requires artifactId and lifecycle ("active" | "archived" | "deleted").');
              }
              const updated = yield* deps.artifacts.setLifecycle(targetId, args.lifecycle as ArtifactLifecycle);
              if (!updated) return errText(`Artifact not found: ${targetId}`);
              return okJson({ ok: true, artifact: updated });
            }

            case "pin": {
              if (!targetId || args.pinned === undefined) {
                return errText('action "pin" requires artifactId and pinned (boolean).');
              }
              const library = yield* deps.artifacts.setPin(targetId, args.pinned, args.pinOrder ?? null);
              return okJson({ ok: true, library });
            }

            case "state_get": {
              if (!targetId) return errText('action "state_get" requires artifactId.');
              const scope: ArtifactStateScope = args.scope ?? "personal";
              const state = yield* deps.artifacts.getState(targetId, scope);
              return okJson({ ok: true, state });
            }

            case "state_patch": {
              if (!targetId) return errText('action "state_patch" requires artifactId.');
              const scope: ArtifactStateScope = args.scope ?? "personal";
              const res = yield* deps.artifacts.patchState({
                artifactId: targetId,
                scope,
                value: args.value,
                expectedVersion: args.expectedVersion,
              });
              if (res.ok) {
                const statePayload = {
                  kind: "state" as const,
                  scope,
                  principal: "owner",
                  version: res.version,
                  value: res.value,
                };
                const seq = yield* deps.artifactLive.appendEvent(targetId, "state", statePayload, null, res.updatedAt);
                yield* deps.onArtifactEvent({
                  artifactId: targetId,
                  seq,
                  causeId: null,
                  createdAt: res.updatedAt,
                  payload: statePayload,
                });
              }
              return okJson(res);
            }

            case "dataset_read": {
              if (!targetId) return errText('action "dataset_read" requires artifactId.');
              const datasets = yield* deps.artifactLive.listDatasets(targetId);
              const filtered = args.slot ? datasets.filter((d) => d.slot === args.slot) : datasets;
              return okJson({ artifactId: targetId, datasets: filtered });
            }

            case "dataset_update": {
              const slot = args.slot ?? args.datasetSlot;
              if (!targetId || !slot) return errText('action "dataset_update" requires artifactId and slot.');
              const result = yield* deps.artifactLive.upsertDatasetSnapshot({
                artifactId: targetId,
                slot,
                snapshot: args.snapshot,
                cursor: args.cursor ?? null,
                sourceEventId: args.sourceEventId ?? null,
                freshnessMs: args.freshnessMs ?? null,
              });
              if (!result.ok) return errText(result.error);
              if (result.applied && result.eventSeq !== undefined) {
                yield* deps.onArtifactEvent({
                  artifactId: targetId,
                  seq: result.eventSeq,
                  causeId: null,
                  createdAt: result.dataset.updatedAt,
                  payload: {
                    kind: "dataset",
                    slot,
                    datasetSequence: result.dataset.sequence,
                    snapshot: result.dataset.snapshot,
                    updatedAt: result.dataset.updatedAt,
                  },
                });
              }
              return okJson({ ok: true, applied: result.applied, slot, sequence: result.dataset.sequence });
            }

            case "bind_dataset": {
              const slot = args.datasetSlot ?? args.slot;
              const kind = args.triggerKind ?? "manual";
              if (!targetId || !slot) return errText('action "bind_dataset" requires artifactId and datasetSlot.');
              const trigger =
                kind === "routine"
                  ? ({ kind: "routine", routineId: args.triggerRef ?? "" } as const)
                  : kind === "webhook"
                    ? ({ kind: "webhook", webhookId: args.triggerRef ?? "" } as const)
                    : ({ kind: "manual" } as const);
              if ((trigger.kind === "routine" || trigger.kind === "webhook") && !args.triggerRef?.trim()) {
                return errText(`triggerRef is required for triggerKind "${trigger.kind}".`);
              }
              const binding = yield* deps.artifactLive.upsertBinding({
                id: args.bindingId,
                artifactId: targetId,
                datasetSlot: slot,
                trigger,
                selectedFields: args.selectedFields ?? [],
                transformScript: args.transformScript ?? null,
                enabled: args.enabled ?? true,
              });
              return okJson({ ok: true, binding });
            }

            case "list_bindings": {
              if (!targetId) return errText('action "list_bindings" requires artifactId.');
              const bindings = yield* deps.artifactLive.listBindings(targetId);
              return okJson({ artifactId: targetId, bindings });
            }

            case "set_binding_enabled": {
              if (!args.bindingId || args.enabled === undefined) {
                return errText('action "set_binding_enabled" requires bindingId and enabled (boolean).');
              }
              const binding = yield* deps.artifactLive.setBindingEnabled(
                args.bindingId,
                args.enabled,
                args.pausedReason ?? null,
              );
              if (!binding) return errText(`Binding not found: ${args.bindingId}`);
              return okJson({ ok: true, binding });
            }

            case "publish": {
              if (!targetId) return errText('action "publish" requires artifactId.');
              const res = yield* deps.artifactLive.createPublication({
                artifactId: targetId,
                revisionId: args.revisionId,
                title: args.title,
                refreshMode: (args.refreshMode as ArtifactRefreshMode | undefined) ?? "frozen",
                projections: (args.projections as readonly ArtifactDatasetProjection[] | undefined) ?? [],
                allowRemix: args.allowRemix ?? false,
                allowDownload: args.allowDownload ?? false,
                expiresAt: args.expiresAt ?? null,
              });
              if (!res.ok) return okJson(res);
              const owner = deps.getOwner?.().trim() || "local";
              const shareUrl = formatArtifactUrl(deps, `/a/s/${encodeURIComponent(owner)}/${encodeURIComponent(res.publication.id)}#secret=${encodeURIComponent(res.secret)}`);
              return okJson({ ...res, shareUrl });
            }

            case "list_publications": {
              if (!targetId) return errText('action "list_publications" requires artifactId.');
              const publications = yield* deps.artifactLive.listPublications(targetId);
              return okJson({ artifactId: targetId, publications });
            }

            case "rotate_publication": {
              if (!args.publicationId) return errText('action "rotate_publication" requires publicationId.');
              const res = yield* deps.artifactLive.rotatePublicationSecret(args.publicationId);
              if (!res.ok) return okJson(res);
              const owner = deps.getOwner?.().trim() || "local";
              const shareUrl = formatArtifactUrl(deps, `/a/s/${encodeURIComponent(owner)}/${encodeURIComponent(args.publicationId)}#secret=${encodeURIComponent(res.secret)}`);
              return okJson({ ...res, shareUrl });
            }

            case "revoke_publication": {
              if (!args.publicationId) return errText('action "revoke_publication" requires publicationId.');
              const revoked = yield* deps.artifactLive.revokePublication(args.publicationId);
              return okJson({ ok: true, revoked, publicationId: args.publicationId });
            }

            case "invoke_action": {
              if (!targetId || !args.actionName) {
                return errText('action "invoke_action" requires artifactId and actionName.');
              }
              const rev = yield* deps.artifacts.getRevision(targetId);
              if (!rev) return errText(`Artifact not found: ${targetId}`);
              const now = yield* Clock.currentTimeMillis;
              const requestId = args.requestId ?? `agent-${now}`;
              if (!rev.manifest.permissions.actions.includes(args.actionName)) {
                const receipt = yield* deps.artifactLive.recordActionReceipt({
                  artifactId: targetId,
                  actionName: args.actionName,
                  requestId,
                  status: "rejected",
                  error: "action_not_permitted",
                });
                return okJson({ ok: false, error: "action_not_permitted", receipt });
              }
              const receipt = yield* deps.artifactLive.recordActionReceipt({
                artifactId: targetId,
                actionName: args.actionName,
                requestId,
                status: "completed",
                result: { accepted: true, args: args.actionArgs ?? {} },
              });
              return okJson({ ok: true, receipt });
            }

            case "fork": {
              if (!targetId) return errText('action "fork" requires artifactId.');
              const source = yield* deps.artifacts.get(targetId);
              if (!source) return errText(`Artifact not found: ${targetId}`);
              const rev = yield* deps.artifacts.getRevision(source.id, args.revisionId);
              if (!rev) return errText(`Revision not found for artifact: ${targetId}`);
              const channelId = (yield* deps.getChannelForSession(String(api.conversationId)))?.threadId ?? null;
              const nextTitle = args.title?.trim() || `${source.title} (Fork)`;
              const created = yield* deps.artifacts.create({
                title: nextTitle,
                description: args.description ?? source.description,
                sourceThreadId: channelId,
                entry: rev.entry,
                layout: source.layout,
                manifest: {
                  ...rev.manifest,
                  title: nextTitle,
                  description: args.description ?? rev.manifest.description,
                },
                files: rev.files,
                author: "agent",
                reason: args.reason ?? `fork:${source.id}@${rev.id}`,
              });
              if (!created.ok) {
                return okJson({ ok: false, error: created.error, message: created.message, issues: created.issues });
              }
              yield* deps.onArtifactEvent({
                artifactId: created.artifact.id,
                seq: created.eventSeq,
                causeId: null,
                createdAt: created.revision.createdAt,
                payload: {
                  kind: "revision",
                  revisionId: created.revision.id,
                  revisionNumber: created.revision.revisionNumber,
                  title: created.artifact.title,
                  author: created.revision.author,
                  reason: created.revision.reason,
                },
              });
              return okJson({
                ok: true,
                artifactId: created.artifact.id,
                revisionId: created.revision.id,
                revisionNumber: created.revision.revisionNumber,
                url: formatArtifactUrl(deps, `/a/${created.artifact.id}`),
                forkedFrom: { artifactId: source.id, revisionId: rev.id },
              });
            }

            case "promote": {
              const paths = args.workspacePaths;
              if (!args.title || !paths || paths.length === 0) {
                return errText('action "promote" requires title and workspacePaths (non-empty array of workspace file paths).');
              }
              const files: Record<string, string> = {};
              for (const rawPath of paths) {
                const content = yield* deps.workspace.read(rawPath).pipe(Effect.orElseSucceed(() => null));
                if (content === null) {
                  return errText(`Workspace file not found or unreadable: ${rawPath}`);
                }
                const rel = rawPath.replace(/^\/+/, "");
                files[rel] = content;
              }
              const entry = args.entry ?? Object.keys(files).find((f) => /\.(?:m?js)$/.test(f)) ?? Object.keys(files)[0]!;
              const channelId = (yield* deps.getChannelForSession(String(api.conversationId)))?.threadId ?? null;
              const created = yield* deps.artifacts.create({
                id: targetId,
                title: args.title,
                description: args.description ?? `Promoted from workspace: ${paths.join(", ")}`,
                sourceThreadId: channelId,
                entry,
                layout: args.layout ?? "auto",
                manifest: {
                  entry,
                  runtimeVersion: ARTIFACT_RUNTIME_VERSION,
                  title: args.title,
                  description: args.description ?? `Promoted from workspace: ${paths.join(", ")}`,
                  layout: args.layout ?? "auto",
                  permissions: {
                    stateScopes: args.stateScopes ?? ["personal"],
                    datasets: args.datasets ?? [],
                    actions: args.actions ?? [],
                    filesPick: false,
                    export: true,
                    navigate: true,
                  },
                },
                files,
                author: "agent",
                reason: args.reason ?? `promote:${paths.join(",")}`,
              });
              if (!created.ok) {
                return okJson({ ok: false, error: created.error, message: created.message, issues: created.issues });
              }
              yield* deps.onArtifactEvent({
                artifactId: created.artifact.id,
                seq: created.eventSeq,
                causeId: null,
                createdAt: created.revision.createdAt,
                payload: {
                  kind: "revision",
                  revisionId: created.revision.id,
                  revisionNumber: created.revision.revisionNumber,
                  title: created.artifact.title,
                  author: created.revision.author,
                  reason: created.revision.reason,
                },
              });
              return okJson({
                ok: true,
                artifactId: created.artifact.id,
                revisionId: created.revision.id,
                revisionNumber: created.revision.revisionNumber,
                url: formatArtifactUrl(deps, `/a/${created.artifact.id}`),
                promotedFrom: paths,
              });
            }
          }
        }),
      ),
  });
}

export function createArtifactsExtension(deps: KikoToolsDeps): Extension {
  return defineExtension({
    name: "kiko.artifacts",
    tools: [createArtifactTool(deps)],
  });
}
