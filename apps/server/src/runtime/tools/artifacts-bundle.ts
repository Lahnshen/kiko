import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { bool, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { reconcileArtifactTriggers } from "../../automation/artifact-triggers.js";
import { exportArtifactBundle, importArtifactBundle } from "../../files/artifact-bundle.js";
import { base64ToBytes, bytesToBase64 } from "../../lib/crypto.js";
import { buildArtifactToolCatalog, runArtifactServerAction } from "../artifact-tool-registry.js";
import { formatArtifactUrl } from "./artifacts-schema.js";
import { errText, okJson, runEffect, type KikoToolsDeps } from "./helpers.js";

const decodeBase64 = Option.liftThrowable(base64ToBytes);

export interface ArtifactBundleActionArgs {
  readonly action: string;
  readonly artifactId?: string;
  readonly id?: string;
  readonly revisionId?: string;
  readonly query?: string;
  readonly slug?: string;
  readonly toolName?: string;
  readonly actionName?: string;
  readonly actionArgs?: Record<string, unknown>;
  readonly requestId?: string;
  readonly readOnlyOnly?: boolean;
  readonly contentBase64?: string;
  readonly title?: string;
  readonly description?: string;
  readonly activateTriggers?: boolean;
  readonly includeSchemaMigrations?: boolean;
  readonly forkFrom?: string;
  readonly pauseAll?: boolean;
  readonly reason?: string;
}

export const handleArtifactToolsAndBundleAction = Effect.fn("Tools.artifact.bundle")(function* (
  deps: KikoToolsDeps,
  args: ArtifactBundleActionArgs,
  channelId: string | null,
) {
  const targetId = args.artifactId ?? args.id;

  switch (args.action) {
    case "list_tools": {
      const tools = yield* buildArtifactToolCatalog(
        { artifacts: deps.artifacts },
        {
          query: args.query,
          artifactId: targetId,
          slug: args.slug,
          readOnlyOnly: args.readOnlyOnly,
        },
      );
      return okJson({ ok: true, tools });
    }

    case "call_tool": {
      const res = yield* runArtifactServerAction(
        {
          artifacts: deps.artifacts,
          artifactLive: deps.artifactLive,
          djs: deps.djs,
          vault: deps.vault,
          emitEvent: (event) => deps.onArtifactEvent(event),
          callBackendRpc: deps.callBackendRpc,
          getAppOrigin: deps.getAppOrigin,
        },
        {
          toolName: args.toolName,
          artifactId: targetId,
          slug: args.slug,
          action: args.actionName,
          args: args.actionArgs,
          requestId: args.requestId,
        },
      );
      return okJson(res);
    }

    case "reconcile_triggers": {
      if (!targetId) return errText('action "reconcile_triggers" requires artifactId.');
      const res = yield* reconcileArtifactTriggers(targetId, { pauseAll: args.pauseAll });
      return okJson({ ok: true, triggers: res });
    }

    case "export_bundle": {
      if (!targetId) return errText('action "export_bundle" requires artifactId.');
      const exported = yield* exportArtifactBundle(targetId, {
        revisionId: args.revisionId,
        includeSchemaMigrations: args.includeSchemaMigrations,
      });
      if (!exported) return errText(`Artifact not found: ${targetId}`);
      return okJson({
        ok: true,
        artifactId: targetId,
        filename: exported.filename,
        sizeBytes: exported.bytes.byteLength,
        downloadUrl: formatArtifactUrl(
          deps,
          `/api/artifacts/${encodeURIComponent(targetId)}/export.tockapp.zip`,
        ),
        contentBase64: bytesToBase64(exported.bytes),
        manifest: exported.manifest,
      });
    }

    case "import_bundle": {
      if (!args.contentBase64?.trim()) {
        return errText(
          'action "import_bundle" requires contentBase64 (base64-encoded .tockapp.zip archive).',
        );
      }
      const decoded = decodeBase64(args.contentBase64);
      if (Option.isNone(decoded)) {
        return errText("Invalid base64 archive in contentBase64.");
      }
      const bytes = decoded.value;
      const imported = yield* importArtifactBundle(bytes, {
        title: args.title,
        description: args.description,
        activateTriggers: args.activateTriggers,
        sourceThreadId: channelId,
        author: "agent",
        reason: args.reason,
        forkFromId: args.forkFrom,
      }).pipe(
        Effect.map((res) => ({ ok: true as const, res })),
        Effect.catch((err) => Effect.succeed({ ok: false as const, error: err.message })),
      );
      if (!imported.ok) {
        return okJson({ ok: false, error: imported.error });
      }
      return okJson({
        ok: true,
        artifactId: imported.res.artifact.id,
        title: imported.res.artifact.title,
        revisionId: imported.res.revision.id,
        revisionNumber: imported.res.revision.revisionNumber,
        url: formatArtifactUrl(deps, `/a/${imported.res.artifact.id}`),
        triggers: imported.res.triggers,
        missingRequirements: imported.res.missingRequirements,
      });
    }

    default:
      return null;
  }
});

/** Dedicated discoverable catalog tool for all active Mini-App `server.js` actions (`app.<slug>.<action>`). */
export function createListArtifactToolsTool(deps: KikoToolsDeps): ToolRegistration {
  return defineTool({
    name: "list_artifact_tools",
    description:
      "Discover all active Tock Mini-App server.js actions (app.<slug>.<action>) with their descriptions, inputSchemas, and readOnly flags.",
    parameters: obj({
      query: opt(str()),
      artifactId: opt(str()),
      slug: opt(str()),
      readOnlyOnly: opt(bool()),
    }),
    execute: (args) =>
      runEffect(
        deps,
        Effect.gen(function* () {
          const tools = yield* buildArtifactToolCatalog({ artifacts: deps.artifacts }, args);
          return okJson({ ok: true, tools });
        }),
      ),
  });
}

/** Dedicated invocation tool to execute any active Mini-App `server.js` action directly. */
export function createCallArtifactToolTool(deps: KikoToolsDeps): ToolRegistration {
  return defineTool({
    name: "call_artifact_tool",
    description:
      "Invoke an active Tock Mini-App server.js action directly by toolName (app.<slug>.<action>) or artifactId/slug + action.",
    parameters: obj({
      toolName: opt(str()),
      artifactId: opt(str()),
      slug: opt(str()),
      action: opt(str()),
      args: opt(map(unknown())),
      requestId: opt(str()),
    }),
    execute: (args) =>
      runEffect(
        deps,
        Effect.gen(function* () {
          const res = yield* runArtifactServerAction(
            {
              artifacts: deps.artifacts,
              artifactLive: deps.artifactLive,
              djs: deps.djs,
              vault: deps.vault,
              emitEvent: (event) => deps.onArtifactEvent(event),
              callBackendRpc: deps.callBackendRpc,
              getAppOrigin: deps.getAppOrigin,
            },
            args,
          );
          return okJson(res);
        }),
      ),
  });
}
