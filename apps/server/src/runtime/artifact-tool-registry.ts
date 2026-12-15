import type { UnaryTag } from "@kiko/protocol";
import {
  normalizeArtifactPath,
  type ArtifactActionReceipt,
  type ArtifactActionSpec,
  type ArtifactStreamEvent,
} from "@kiko/protocol/artifacts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import { bytesToHex } from "../lib/crypto.js";
import type { ArtifactLiveStore } from "../storage/ArtifactLiveStore.js";
import { extractServerExportedActions } from "../storage/artifact-esm-scan.js";
import type { Artifacts } from "../storage/Artifacts.js";
import type { Vault } from "../storage/Vault.js";
import { executeArtifactServerAction } from "./artifact-actions.js";
import type { Djs } from "./Djs.js";

export interface ArtifactToolEntry {
  readonly toolName: string;
  readonly artifactId: string;
  readonly artifactTitle: string;
  readonly slug: string;
  readonly action: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly readOnly: boolean;
  readonly requiresApproval: boolean;
  readonly revisionId: string;
}

export interface ListArtifactToolsOptions {
  readonly query?: string;
  readonly artifactId?: string;
  readonly slug?: string;
  readonly readOnlyOnly?: boolean;
}

export interface RunArtifactServerActionInput {
  readonly toolName?: string;
  readonly artifactId?: string;
  readonly slug?: string;
  readonly action?: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly requestId?: string;
  readonly requireReadOnly?: boolean;
}

export interface RunArtifactServerActionResult {
  readonly ok: boolean;
  readonly toolName?: string;
  readonly artifactId?: string;
  readonly slug?: string;
  readonly action?: string;
  readonly result?: unknown;
  readonly error?: string;
  readonly receipt?: ArtifactActionReceipt;
}

export interface ArtifactToolRegistryDeps {
  readonly artifacts: Artifacts["Service"];
  readonly artifactLive: ArtifactLiveStore["Service"];
  readonly djs: Djs["Service"];
  readonly vault: Vault["Service"];
  readonly emitEvent?: (event: ArtifactStreamEvent) => Effect.Effect<void>;
  readonly callBackendRpc?: (
    tag: UnaryTag,
    payload: Record<string, unknown>,
  ) => Effect.Effect<unknown>;
  readonly getAppOrigin?: () => string;
}

const DEFAULT_INPUT_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  properties: {},
};

const ARTIFACT_TOOL_NAME_RE = /^app\.([a-z0-9][a-z0-9_-]{0,63})\.([a-zA-Z_$][a-zA-Z0-9_$-]{0,63})$/;

export function slugifyArtifactName(raw: string, fallbackId: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  if (cleaned) return cleaned;
  const fallback = fallbackId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return fallback || "app";
}

export function parseArtifactToolName(
  toolName: string,
): { readonly slug: string; readonly action: string } | null {
  const m = ARTIFACT_TOOL_NAME_RE.exec(toolName.trim());
  if (!m || !m[1] || !m[2]) return null;
  return { slug: m[1], action: m[2] };
}

interface CatalogArtifactEntry {
  readonly artifactId: string;
  readonly artifactTitle: string;
  readonly slug: string;
  readonly revisionId: string;
  readonly serverSource: string;
  readonly hasDefaultHandler: boolean;
  readonly actionSpecs: ReadonlyMap<string, ArtifactActionSpec>;
  readonly tools: readonly ArtifactToolEntry[];
}

const inspectActiveServerArtifacts = Effect.fn("ArtifactToolRegistry.inspect")(function* (
  artifacts: Artifacts["Service"],
) {
  const active = yield* artifacts.list({ lifecycle: "active", limit: 200 });
  const ordered = [...active].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const usedSlugs = new Set<string>();
  const catalog: CatalogArtifactEntry[] = [];

  for (const artifact of ordered) {
    const rev = yield* artifacts.getRevision(artifact.id);
    if (!rev) continue;
    const serverEntry = normalizeArtifactPath(rev.manifest.serverEntry ?? "server.js");
    const serverSource = serverEntry ? rev.files[serverEntry] : undefined;
    if (!serverSource) continue;

    const baseSlug = slugifyArtifactName(rev.manifest.slug || artifact.title, artifact.id);
    let slug = baseSlug;
    if (usedSlugs.has(slug)) {
      const suffix = artifact.id.replace(/^art_/, "").slice(0, 6).toLowerCase() || "2";
      slug = `${baseSlug.slice(0, 40)}-${suffix}`;
      let counter = 2;
      while (usedSlugs.has(slug)) {
        slug = `${baseSlug.slice(0, 38)}-${suffix}-${counter}`;
        counter += 1;
      }
    }
    usedSlugs.add(slug);

    const extracted = extractServerExportedActions(serverSource);
    const specMap = new Map<string, ArtifactActionSpec>();
    for (const spec of rev.manifest.actions ?? []) {
      if (spec?.name?.trim()) specMap.set(spec.name.trim(), spec);
    }

    const actionNames: string[] = [];
    const seenActions = new Set<string>();
    for (const name of extracted.names) {
      if (!seenActions.has(name)) {
        seenActions.add(name);
        actionNames.push(name);
      }
    }
    if (extracted.hasDefaultHandler) {
      for (const name of specMap.keys()) {
        if (!seenActions.has(name)) {
          seenActions.add(name);
          actionNames.push(name);
        }
      }
    }

    const tools: ArtifactToolEntry[] = actionNames.map((action) => {
      const spec = specMap.get(action);
      const schema =
        spec?.inputSchema &&
        typeof spec.inputSchema === "object" &&
        !Array.isArray(spec.inputSchema)
          ? spec.inputSchema
          : DEFAULT_INPUT_SCHEMA;
      return {
        toolName: `app.${slug}.${action}`,
        artifactId: artifact.id,
        artifactTitle: artifact.title,
        slug,
        action,
        description:
          spec?.description?.trim() || `Invoke "${action}" on Mini-App "${artifact.title}".`,
        inputSchema: schema,
        readOnly: spec?.readOnly === true,
        requiresApproval: spec?.requiresApproval === true,
        revisionId: rev.id,
      };
    });

    catalog.push({
      artifactId: artifact.id,
      artifactTitle: artifact.title,
      slug,
      revisionId: rev.id,
      serverSource,
      hasDefaultHandler: extracted.hasDefaultHandler,
      actionSpecs: specMap,
      tools,
    });
  }

  return catalog;
});

/** Builds the live catalog of callable `app.<slug>.<action>` tools from active server-backed artifacts. */
export const buildArtifactToolCatalog = Effect.fn("ArtifactToolRegistry.list")(function* (
  deps: { readonly artifacts: Artifacts["Service"] },
  opts?: ListArtifactToolsOptions,
) {
  const inspected = yield* inspectActiveServerArtifacts(deps.artifacts);
  let tools = inspected.flatMap((entry) => entry.tools);

  if (opts?.artifactId?.trim()) {
    const id = opts.artifactId.trim();
    tools = tools.filter((t) => t.artifactId === id);
  }
  if (opts?.slug?.trim()) {
    const slug = opts.slug.trim().toLowerCase();
    tools = tools.filter((t) => t.slug === slug);
  }
  if (opts?.readOnlyOnly) {
    tools = tools.filter((t) => t.readOnly);
  }
  if (opts?.query?.trim()) {
    const q = opts.query.trim().toLowerCase();
    tools = tools.filter(
      (t) =>
        t.toolName.toLowerCase().includes(q) ||
        t.artifactTitle.toLowerCase().includes(q) ||
        t.slug.toLowerCase().includes(q) ||
        t.action.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q),
    );
  }

  return tools as readonly ArtifactToolEntry[];
});

/** Resolves a Mini-App action by `toolName` (`app.<slug>.<action>`) or `artifactId`/`slug` + `action`, and executes it in the DJS sandbox. */
export const runArtifactServerAction = Effect.fn("ArtifactToolRegistry.run")(function* (
  deps: ArtifactToolRegistryDeps,
  input: RunArtifactServerActionInput,
) {
  const inspected = yield* inspectActiveServerArtifacts(deps.artifacts);

  let targetApp: CatalogArtifactEntry | undefined;
  let targetTool: ArtifactToolEntry | undefined;
  let actionName = input.action?.trim() ?? "";

  if (input.toolName?.trim()) {
    const parsed = parseArtifactToolName(input.toolName);
    if (!parsed) {
      return { ok: false, error: `invalid_tool_name:${input.toolName}` };
    }
    targetApp = inspected.find((a) => a.slug === parsed.slug);
    actionName = parsed.action;
    targetTool = targetApp?.tools.find((t) => t.action === actionName);
  } else {
    if (input.artifactId?.trim()) {
      const id = input.artifactId.trim();
      targetApp = inspected.find((a) => a.artifactId === id);
    } else if (input.slug?.trim()) {
      const slug = input.slug.trim().toLowerCase();
      targetApp = inspected.find((a) => a.slug === slug);
    }
    if (targetApp && actionName) {
      targetTool = targetApp.tools.find((t) => t.action === actionName);
    }
  }

  if (!targetApp || !actionName) {
    return { ok: false, error: "artifact_tool_not_found" };
  }
  if (!targetTool && !targetApp.hasDefaultHandler) {
    return {
      ok: false,
      artifactId: targetApp.artifactId,
      slug: targetApp.slug,
      action: actionName,
      error: `action_not_found:${actionName}`,
    };
  }

  const spec = targetApp.actionSpecs.get(actionName);
  const readOnly = targetTool?.readOnly ?? spec?.readOnly === true;
  const requiresApproval = targetTool?.requiresApproval ?? spec?.requiresApproval === true;
  const toolName = targetTool?.toolName ?? `app.${targetApp.slug}.${actionName}`;

  if (input.requireReadOnly && !readOnly) {
    return {
      ok: false,
      toolName,
      artifactId: targetApp.artifactId,
      slug: targetApp.slug,
      action: actionName,
      error: "forbidden_write_action",
    };
  }

  const random = yield* SecureRandom.SecureRandom;
  const requestId = input.requestId?.trim() || `req_${bytesToHex(yield* random.randomBytes(8))}`;

  const existingReceipt = yield* deps.artifactLive.getActionReceipt(
    targetApp.artifactId,
    requestId,
  );
  if (existingReceipt) {
    return {
      ok: existingReceipt.status === "completed",
      toolName,
      artifactId: targetApp.artifactId,
      slug: targetApp.slug,
      action: actionName,
      ...(existingReceipt.result !== undefined ? { result: existingReceipt.result } : {}),
      ...(existingReceipt.error ? { error: existingReceipt.error } : {}),
      receipt: existingReceipt,
    };
  }

  const emitReceipt = Effect.fnUntraced(function* (receipt: ArtifactActionReceipt) {
    if (!deps.emitEvent) return;
    const tail = yield* deps.artifactLive.listEventsAfter(targetApp.artifactId, 0);
    yield* deps.emitEvent({
      artifactId: targetApp.artifactId,
      seq: tail.latestSeq,
      causeId: null,
      createdAt: receipt.createdAt,
      payload: { kind: "action_receipt", receipt },
    });
  });

  if (requiresApproval) {
    const receipt = yield* deps.artifactLive.recordActionReceipt({
      artifactId: targetApp.artifactId,
      actionName,
      requestId,
      status: "pending_approval",
      result: { args: input.args ?? {} },
      error: "approval_required",
    });
    yield* emitReceipt(receipt);
    return {
      ok: false,
      toolName,
      artifactId: targetApp.artifactId,
      slug: targetApp.slug,
      action: actionName,
      error: "approval_required",
      receipt,
    };
  }

  const exec = yield* executeArtifactServerAction({
    djs: deps.djs,
    vault: deps.vault,
    artifactId: targetApp.artifactId,
    revisionId: targetApp.revisionId,
    serverSource: targetApp.serverSource,
    actionName,
    args: input.args,
    readOnly: Boolean(input.requireReadOnly),
    callBackendRpc: deps.callBackendRpc,
    getAppOrigin: deps.getAppOrigin,
  });

  const receipt = yield* deps.artifactLive.recordActionReceipt({
    artifactId: targetApp.artifactId,
    actionName,
    requestId,
    status: exec.ok ? "completed" : "failed",
    result: exec.ok ? exec.result : undefined,
    error: exec.ok ? undefined : exec.error,
    durationMs: exec.durationMs,
    logs: exec.logs,
  });
  yield* emitReceipt(receipt);

  return {
    ok: exec.ok,
    toolName,
    artifactId: targetApp.artifactId,
    slug: targetApp.slug,
    action: actionName,
    ...(exec.ok ? { result: exec.result } : { error: exec.error }),
    receipt,
  };
});
