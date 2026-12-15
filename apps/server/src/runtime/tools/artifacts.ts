import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { ARTIFACT_RUNTIME_CATALOG, TOCK_ICON_NAMES } from "@kiko/artifact-runtime/catalog";
import {
  ARTIFACT_RUNTIME_VERSION,
  normalizeArtifactPath,
  type ArtifactDatasetProjection,
  type ArtifactLifecycle,
  type ArtifactPatchOp,
  type ArtifactPublicationMode,
  type ArtifactRefreshMode,
  type ArtifactStateScope,
} from "@kiko/protocol/artifacts";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { bytesToHex } from "../../lib/crypto.js";
import { reconcileArtifactTriggers } from "../../automation/artifact-triggers.js";
import { executeArtifactServerAction } from "../artifact-actions.js";
import {
  createCallArtifactToolTool,
  createListArtifactToolsTool,
  handleArtifactToolsAndBundleAction,
} from "./artifacts-bundle.js";
import { handleArtifactDbOrLogsAction, handleMcpGrantApproveAction } from "./artifacts-db.js";
import { ArtifactToolParams, emitRevisionEvent, formatArtifactUrl, inlineWsSnapshot } from "./artifacts-schema.js";
import { errText, okJson, runEffect, type KikoToolsDeps } from "./helpers.js";

export function createArtifactTool(deps: KikoToolsDeps): ToolRegistration {
  return defineTool({
    name: "artifact",
    description:
      "Create, edit, inspect, update, bind, fork, promote, and publish living full-stack Tock Artifacts. Browser UI executes plain ES2022 .js/.mjs (NO JSX, NO TypeScript — use html`...` from @tock/runtime, @tock/artifacts hooks/bridge, @tock/ui 84 shadcn/ui families incl. Sidebar & ResizablePanelGroup, @ui-sdk/web, @tock/charts, @tock/icons 157 Hugeicons, motion/mini, plus pinned libs: @tanstack/table-core, @tanstack/virtual-core, minisearch, sortablejs, marked, dompurify, katex, sugar-high, d3-dsv, @dagrejs/dagre, dayjs, rrule, three, jszip, qrcode, valibot). DESIGN RULE: build real full-bleed desktop app shells using @tock/ui (`SidebarProvider`/`Sidebar`/`SidebarInset`, `ResizablePanelGroup`, `.yk-topbar`, `.yk-split`/`.yk-pane`, `Tabs`, `InputGroup`, `ItemGroup`, `Button`, `Badge`, `Empty`, `<Icon />`) — never hand-roll raw HTML inputs/buttons or custom-color `<style>` card soup. IMPORTANT CSP RULE: NEVER call fetch(), XHR, WebSocket, or load external CDN CSS/JS in app.js (blocked by CSP connect-src 'none'; KaTeX & Yuki CSS are already pre-loaded; external https:// <img src> is allowed). FULL-STACK BACKEND: put SQL/API/MCP/RPC logic in `server.js` exporting async functions (`export async function load(args) { ... }`), and call them from app.js ONLY via `import { actions } from '@tock/artifacts'; await actions.invoke('load', args)` or `useAction('load')`. `server.js` runs on the owner's Durable Object with full `kiko.*` (`kiko.rpc`, `kiko.callMcp`, `kiko.fetch`, `kiko.fs*`, `kiko.memory*`) PLUS `kiko.artifact.{db,state,dataset,sql,migrate,cache,blobs,withLock}` (use `{{table}}` in SQL/FTS5 queries). SCHEDULED/WEBHOOK ACTIONS: use `bind_dataset` with `datasetSlot: \"@action:<name>\"`. LIVE REACTIVITY: `bridge.db` / `useCollection` + `bridge.onDomainChange` / `useDomainEvent`. Inspect `server.js` runs/errors with `action: \"logs\"`. Always share the returned standalone `url` as a clickable Markdown link. Call `discover` to inspect `uiSubExports`, `layoutHelpers`, and `sidebarAppShell` / `fullStackServerJs` recipes.",
    parameters: ArtifactToolParams,
    execute: (args, api, context) => {
      if (args.action === "mcp_grant_approve") {
        return handleMcpGrantApproveAction(deps, args, api, context);
      }
      return runEffect(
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
              const matchingIcons = q
                ? TOCK_ICON_NAMES.filter((name) => name.toLowerCase().includes(q))
                : ARTIFACT_RUNTIME_CATALOG.iconLibrary.sampleIcons;
              return okJson({
                ...ARTIFACT_RUNTIME_CATALOG,
                uiSdkElements: elements,
                uiComponents,
                chartComponents,
                iconLibrary: { ...ARTIFACT_RUNTIME_CATALOG.iconLibrary, sampleIcons: matchingIcons },
              });
            }

            case "create": {
              if (!args.title || !args.files) {
                return errText('action "create" requires title and files.');
              }
              const channelId = (yield* deps.getChannelForSession(String(api.conversationId)))?.threadId ?? null;
              const stateScopes: readonly ArtifactStateScope[] = args.stateScopes ?? ["personal"];
              const datasets = args.datasets ?? [];
              const actionSpecs = args.actionSpecs ?? (args.actions ?? []).map((name) => ({ name }));
              const actions = [...new Set([...(args.actions ?? []), ...actionSpecs.map((a) => a.name)])];
              const result = yield* deps.artifacts.create({
                id: targetId,
                title: args.title,
                description: args.description,
                sourceThreadId: channelId,
                entry: args.entry ?? "app.js",
                layout: args.layout ?? "auto",
                manifest: {
                  entry: args.entry ?? "app.js",
                  ...(args.slug ? { slug: args.slug } : {}),
                  runtimeVersion: ARTIFACT_RUNTIME_VERSION,
                  title: args.title,
                  description: args.description,
                  layout: args.layout ?? "auto",
                  datasets: datasets.map((slot) => ({ slot })),
                  actions: actionSpecs,
                  ...(args.triggers ? { triggers: args.triggers } : {}),
                  ...(args.requirements ? { requirements: args.requirements } : {}),
                  ...(args.allowedMcp ? { allowedMcp: args.allowedMcp } : {}),
                  permissions: { stateScopes, datasets, actions, export: true, navigate: true },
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
              yield* emitRevisionEvent(deps, result);
              const triggers = yield* reconcileArtifactTriggers(result.artifact.id);
              return okJson({
                ok: true,
                artifactId: result.artifact.id,
                title: result.artifact.title,
                revisionId: result.revision.id,
                revisionNumber: result.revision.revisionNumber,
                url: formatArtifactUrl(deps, `/a/${result.artifact.id}`),
                fileCount: result.revision.fileCount,
                totalBytes: result.revision.totalBytes,
                triggers,
              });
            }

            case "read": {
              if (!targetId) return errText('action "read" requires artifactId.');
              const artifact = yield* deps.artifacts.get(targetId);
              if (!artifact) return errText(`Artifact not found: ${targetId}`);
              const rev = yield* deps.artifacts.getRevision(targetId, args.revisionId);
              if (!rev) return errText(`Revision not found for artifact ${targetId}`);
              if (args.file) {
                const filePath = normalizeArtifactPath(args.file) ?? args.file;
                const content = rev.files[filePath];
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
                  file: filePath,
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
              const nextActionSpecs = args.actionSpecs ?? (args.actions ? args.actions.map((name) => ({ name })) : undefined);
              const nextActions = nextActionSpecs
                ? [...new Set([...(args.actions ?? []), ...nextActionSpecs.map((a) => a.name)])]
                : current.manifest.permissions.actions;
              const nextScopes = args.stateScopes ?? current.manifest.permissions.stateScopes;
              const result = yield* deps.artifacts.patch({
                artifactId: targetId,
                expectedRevisionNumber: args.expectedRevisionNumber,
                ops: args.ops as readonly ArtifactPatchOp[],
                manifestPatch: {
                  ...(args.title ? { title: args.title } : {}),
                  ...(args.slug ? { slug: args.slug } : {}),
                  ...(args.description !== undefined ? { description: args.description } : {}),
                  ...(args.entry ? { entry: args.entry } : {}),
                  ...(args.layout ? { layout: args.layout } : {}),
                  ...(args.datasets ? { datasets: args.datasets.map((slot) => ({ slot })) } : {}),
                  ...(nextActionSpecs ? { actions: nextActionSpecs } : {}),
                  ...(args.triggers !== undefined ? { triggers: args.triggers } : {}),
                  ...(args.requirements !== undefined ? { requirements: args.requirements } : {}),
                  ...(args.allowedMcp ? { allowedMcp: args.allowedMcp } : {}),
                  permissions: {
                    ...current.manifest.permissions,
                    stateScopes: nextScopes,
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
              yield* emitRevisionEvent(deps, result);
              yield* deps.artifactLive.broadcastReload(result.artifact.id, {
                revisionId: result.revision.id,
                revisionNumber: result.revision.revisionNumber,
                reason: result.revision.reason ?? "patch",
              });
              const triggers = yield* reconcileArtifactTriggers(result.artifact.id);
              return okJson({
                ok: true,
                artifactId: result.artifact.id,
                url: formatArtifactUrl(deps, `/a/${result.artifact.id}`),
                revisionId: result.revision.id,
                revisionNumber: result.revision.revisionNumber,
                fileCount: result.revision.fileCount,
                totalBytes: result.revision.totalBytes,
                triggers,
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
              yield* emitRevisionEvent(deps, result);
              yield* deps.artifactLive.broadcastReload(result.artifact.id, {
                revisionId: result.revision.id,
                revisionNumber: result.revision.revisionNumber,
                reason: result.revision.reason ?? "restore",
              });
              const triggers = yield* reconcileArtifactTriggers(result.artifact.id);
              return okJson({
                ok: true,
                artifactId: result.artifact.id,
                revisionId: result.revision.id,
                revisionNumber: result.revision.revisionNumber,
                triggers,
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
              const triggers = yield* reconcileArtifactTriggers(targetId);
              return okJson({ ok: true, artifact: updated, triggers });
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
                yield* deps.onArtifactEvent({
                  artifactId: targetId,
                  seq: res.eventSeq ?? 0,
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
                    snapshot: inlineWsSnapshot(result.dataset.snapshot),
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
              const projections = (args.projections as readonly ArtifactDatasetProjection[] | undefined) ?? [];
              const res = yield* deps.artifactLive.createPublication({
                artifactId: targetId,
                revisionId: args.revisionId,
                title: args.title,
                refreshMode: (args.refreshMode as ArtifactRefreshMode | undefined) ?? "frozen",
                mode: (args.mode as ArtifactPublicationMode | undefined) ?? "view",
                submitCollections: args.submitCollections,
                readCollections: args.readCollections,
                wakeAgent: args.wakeAgent,
                projections,
                allowRemix: args.allowRemix ?? false,
                allowDownload: args.allowDownload ?? false,
                expiresAt: args.expiresAt ?? null,
              });
              if (!res.ok) return okJson(res);
              const rev = yield* deps.artifacts.getRevision(targetId, args.revisionId);
              const declaredDatasets = rev?.manifest.permissions.datasets ?? [];
              const owner = deps.getOwner?.().trim() || "local";
              const shareUrl = formatArtifactUrl(deps, `/a/s/${encodeURIComponent(owner)}/${encodeURIComponent(res.publication.id)}#secret=${encodeURIComponent(res.secret)}`);
              return okJson({
                ...res,
                shareUrl,
                ...(declaredDatasets.length > 0 && projections.length === 0
                  ? { warning: `Artifact uses datasets [${declaredDatasets.join(", ")}] but projections was empty — pass projections to expose selected fields publicly.` }
                  : {}),
              });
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
              const requestId =
                args.requestId ?? `agent-${bytesToHex(yield* (yield* SecureRandom.SecureRandom).randomBytes(8))}`;
              const existingReceipt = yield* deps.artifactLive.getActionReceipt(targetId, requestId);
              if (existingReceipt) {
                return okJson({
                  ok: existingReceipt.status === "completed",
                  ...(existingReceipt.result !== undefined ? { result: existingReceipt.result } : {}),
                  ...(existingReceipt.error ? { error: existingReceipt.error } : {}),
                  receipt: existingReceipt,
                });
              }
              const serverEntry = rev.manifest.serverEntry ?? "server.js";
              const serverSource = rev.files[serverEntry];
              if (!rev.manifest.permissions.actions.includes(args.actionName) && !serverSource) {
                const receipt = yield* deps.artifactLive.recordActionReceipt({
                  artifactId: targetId,
                  actionName: args.actionName,
                  requestId,
                  status: "rejected",
                  error: "action_not_permitted",
                });
                return okJson({ ok: false, error: "action_not_permitted", receipt });
              }
              const actionSpec = rev.manifest.actions?.find((a) => a.name === args.actionName);
              if (actionSpec?.requiresApproval) {
                const receipt = yield* deps.artifactLive.recordActionReceipt({
                  artifactId: targetId,
                  actionName: args.actionName,
                  requestId,
                  status: "pending_approval",
                  result: { args: args.actionArgs ?? {} },
                  error: "approval_required",
                });
                return okJson({ ok: false, error: "approval_required", receipt });
              }
              if (serverSource) {
                const exec = yield* executeArtifactServerAction({
                  djs: deps.djs,
                  vault: deps.vault,
                  artifactId: targetId,
                  revisionId: rev.id,
                  manifest: rev.manifest,
                  trusted: !deps.isBackgroundSession(String(api.conversationId)),
                  serverSource,
                  actionName: args.actionName,
                  args: args.actionArgs,
                  callBackendRpc: deps.callBackendRpc,
                  getAppOrigin: deps.getAppOrigin,
                });
                const receipt = yield* deps.artifactLive.recordActionReceipt({
                  artifactId: targetId,
                  actionName: args.actionName,
                  requestId,
                  status: exec.ok ? "completed" : "failed",
                  result: exec.ok ? exec.result : undefined,
                  error: exec.ok ? undefined : exec.error,
                  durationMs: exec.durationMs,
                  logs: exec.logs,
                });
                const tail = yield* deps.artifactLive.listEventsAfter(targetId, 0);
                yield* deps.onArtifactEvent({
                  artifactId: targetId,
                  seq: tail.latestSeq,
                  causeId: null,
                  createdAt: receipt.createdAt,
                  payload: { kind: "action_receipt", receipt },
                });
                return okJson({
                  ok: exec.ok,
                  ...(exec.ok ? { result: exec.result } : { error: exec.error }),
                  receipt,
                });
              }
              const receipt = yield* deps.artifactLive.recordActionReceipt({
                artifactId: targetId,
                actionName: args.actionName,
                requestId,
                status: "completed",
                result: { accepted: true, args: args.actionArgs ?? {} },
              });
              return okJson({ ok: true, result: receipt.result, receipt });
            }

            case "logs":
            case "errors":
            case "mcp_grants_list":
            case "mcp_grant_revoke":
            case "db_list_collections":
            case "db_query":
            case "db_get":
            case "db_put":
            case "db_patch":
            case "db_delete": {
              const handled = yield* handleArtifactDbOrLogsAction(deps, args);
              return handled ?? errText(`Unsupported action: ${args.action}`);
            }

            case "list_tools":
            case "call_tool":
            case "reconcile_triggers":
            case "export_bundle":
            case "import_bundle": {
              const channelId = (yield* deps.getChannelForSession(String(api.conversationId)))?.threadId ?? null;
              const handled = yield* handleArtifactToolsAndBundleAction(deps, args, channelId);
              return handled ?? errText(`Unsupported action: ${args.action}`);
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
              yield* emitRevisionEvent(deps, created);
              const triggers = yield* reconcileArtifactTriggers(created.artifact.id, { pauseAll: true });
              return okJson({
                ok: true,
                artifactId: created.artifact.id,
                revisionId: created.revision.id,
                revisionNumber: created.revision.revisionNumber,
                url: formatArtifactUrl(deps, `/a/${created.artifact.id}`),
                forkedFrom: { artifactId: source.id, revisionId: rev.id },
                triggers,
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
                  datasets: (args.datasets ?? []).map((slot) => ({ slot })),
                  actions: (args.actions ?? []).map((name) => ({ name })),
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
              yield* emitRevisionEvent(deps, created);
              const triggers = yield* reconcileArtifactTriggers(created.artifact.id);
              return okJson({
                ok: true,
                artifactId: created.artifact.id,
                revisionId: created.revision.id,
                revisionNumber: created.revision.revisionNumber,
                url: formatArtifactUrl(deps, `/a/${created.artifact.id}`),
                promotedFrom: paths,
                triggers,
              });
            }

            default:
              return errText(`Unsupported artifact action: ${String(args.action)}`);
          }
        }),
      );
    },
  });
}

export function createArtifactsExtension(deps: KikoToolsDeps): Extension {
  return defineExtension({
    name: "kiko.artifacts",
    tools: [
      createArtifactTool(deps),
      createListArtifactToolsTool(deps),
      createCallArtifactToolTool(deps),
    ],
  });
}
