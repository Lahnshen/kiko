import { ARTIFACT_RUNTIME_CATALOG } from "@kiko/artifact-runtime/catalog";
import type {
  ArtifactBindingTrigger,
  ArtifactDatasetProjection,
  ArtifactFileMap,
  ArtifactLayoutHint,
  ArtifactLifecycle,
  ArtifactManifest,
  ArtifactPatchOp,
  ArtifactPublicationMode,
  ArtifactRefreshMode,
  ArtifactStateScope,
} from "@kiko/protocol/artifacts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type { ArtifactDoCommand } from "../do/artifact-ops.js";
import {
  isInvalidArtifactBundleError,
  MAX_ARTIFACT_BUNDLE_ARCHIVE_BYTES,
} from "../files/artifact-bundle-limits.js";
import { base64ToBytes } from "../lib/crypto.js";
import { attachmentDisposition, readCappedOr413 } from "../lib/http.js";
import { attempt } from "./boundary.js";

export { handlePublicArtifactRequest } from "./artifacts-public.js";

const decodeSegment = Option.liftThrowable(decodeURIComponent);
const decodeBase64 = Option.liftThrowable(base64ToBytes);

type TockStub = DurableObjectStub<import("../do/index.js").TockDO>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseScope(raw: string): ArtifactStateScope | null {
  return raw === "personal" || raw === "shared" || raw === "draft" ? raw : null;
}

export const handleAuthenticatedArtifactRequest = Effect.fn("Http.artifacts.api")(function* (
  request: Request,
  url: URL,
  stub: TockStub,
) {
  if (!url.pathname.startsWith("/api/artifacts")) return null;

  const run = (cmd: ArtifactDoCommand) => Effect.promise(() => stub.artifactCommand(cmd));

  if (url.pathname === "/api/artifacts/catalog" && request.method === "GET") {
    return Response.json(ARTIFACT_RUNTIME_CATALOG, { headers: { "cache-control": "private, max-age=300" } });
  }

  if (url.pathname === "/api/artifacts/tools" && request.method === "GET") {
    const query = url.searchParams.get("q") ?? undefined;
    const artifactIdParam = url.searchParams.get("artifactId") ?? undefined;
    const slug = url.searchParams.get("slug") ?? undefined;
    const readOnlyOnly = url.searchParams.get("readOnlyOnly") === "true" || url.searchParams.get("readOnlyOnly") === "1";
    const data = yield* run({ op: "listTools", query, artifactId: artifactIdParam, slug, readOnlyOnly });
    return Response.json(data, { headers: { "cache-control": "no-store" } });
  }

  if (url.pathname === "/api/artifacts/import" && request.method === "POST") {
    const ct = (request.headers.get("content-type") ?? "").toLowerCase();
    let zipBytes: Uint8Array;
    let title = url.searchParams.get("title") ?? undefined;
    let description = url.searchParams.get("description") ?? undefined;
    let activateTriggers =
      url.searchParams.get("activateTriggers") === "true" || url.searchParams.get("activateTriggers") === "1";
    let forkFromId = url.searchParams.get("forkFrom") ?? undefined;

    if (ct.includes("application/json")) {
      const body = yield* Effect.promise(() => readJsonBody(request));
      if (!body || typeof body.contentBase64 !== "string" || !body.contentBase64.trim()) {
        return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
      }
      if (body.contentBase64.length > Math.ceil((MAX_ARTIFACT_BUNDLE_ARCHIVE_BYTES * 4) / 3) + 64) {
        return Response.json({ ok: false, error: "payload_too_large" }, { status: 413 });
      }
      const decoded = decodeBase64(body.contentBase64);
      if (Option.isNone(decoded)) {
        return Response.json({ ok: false, error: "invalid_base64" }, { status: 400 });
      }
      zipBytes = decoded.value;
      if (typeof body.title === "string") title = body.title;
      if (typeof body.description === "string") description = body.description;
      if (typeof body.activateTriggers === "boolean") activateTriggers = body.activateTriggers;
      if (typeof body.forkFrom === "string") forkFromId = body.forkFrom;
    } else {
      const capped = yield* readCappedOr413(request, MAX_ARTIFACT_BUNDLE_ARCHIVE_BYTES);
      if (!capped.ok) return capped.response;
      zipBytes = capped.bytes;
    }

    if (zipBytes.byteLength === 0) {
      return Response.json({ ok: false, error: "empty_bundle" }, { status: 400 });
    }

    const imported = yield* Effect.result(
      attempt(() =>
        stub.importArtifactZip(zipBytes, {
          title,
          description,
          activateTriggers,
          forkFromId,
          author: "owner",
        }),
      ),
    );
    if (Result.isSuccess(imported)) {
      const payload = imported.success as Record<string, unknown>;
      return Response.json(
        { ok: true, ...payload },
        { status: 201, headers: { "cache-control": "no-store" } },
      );
    }
    const refused = imported.failure.cause;
    if (isInvalidArtifactBundleError(refused)) {
      return Response.json({ ok: false, error: refused.message }, { status: 400 });
    }
    return yield* Effect.die(refused);
  }

  if (url.pathname === "/api/artifacts" && request.method === "GET") {
    const rawLife = url.searchParams.get("lifecycle");
    const lifecycle: ArtifactLifecycle | "all" =
      rawLife === "active" || rawLife === "archived" || rawLife === "deleted" || rawLife === "all" ? rawLife : "active";
    const query = url.searchParams.get("q") ?? undefined;
    const limitParam = Number(url.searchParams.get("limit") ?? 50);
    const data = yield* run({ op: "list", lifecycle, query, limit: Number.isFinite(limitParam) ? limitParam : 50 });
    return Response.json(data, { headers: { "cache-control": "no-store" } });
  }

  if (url.pathname === "/api/artifacts" && request.method === "POST") {
    const body = yield* Effect.promise(() => readJsonBody(request));
    if (
      !body ||
      typeof body.title !== "string" ||
      !isRecord(body.files) ||
      !Object.values(body.files).every((v) => typeof v === "string")
    ) {
      return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
    }
    const res = yield* run({
      op: "create",
      id: typeof body.id === "string" ? body.id : undefined,
      title: body.title,
      description: typeof body.description === "string" ? body.description : undefined,
      sourceThreadId: typeof body.sourceThreadId === "string" ? body.sourceThreadId : null,
      entry: typeof body.entry === "string" ? body.entry : undefined,
      layout: (body.layout as ArtifactLayoutHint | undefined) ?? "auto",
      manifest: isRecord(body.manifest) ? (body.manifest as Partial<ArtifactManifest>) : undefined,
      files: body.files as ArtifactFileMap,
      author: typeof body.author === "string" ? body.author : "owner",
      reason: typeof body.reason === "string" ? body.reason : "create",
    });
    const ok = isRecord(res) && res.ok === true;
    return Response.json(res, { status: ok ? 201 : 422, headers: { "cache-control": "no-store" } });
  }

  const sub = url.pathname.slice("/api/artifacts/".length);
  const parts = sub.split("/").map((p) => Option.getOrElse(decodeSegment(p), () => ""));
  const artifactId = parts[0];
  if (!artifactId) return Response.json({ ok: false, error: "invalid_artifact_id" }, { status: 400 });

  // GET / PATCH / DELETE /api/artifacts/:id
  if (parts.length === 1) {
    if (request.method === "GET") {
      const revisionId = url.searchParams.get("revisionId") ?? undefined;
      const result = yield* run({ op: "get", artifactId, revisionId });
      if (!result) return Response.json({ ok: false, error: "not_found" }, { status: 404 });
      return Response.json(result, { headers: { "cache-control": "no-store" } });
    }
    if (request.method === "PATCH") {
      const body = yield* Effect.promise(() => readJsonBody(request));
      if (!body || !Array.isArray(body.ops)) {
        return Response.json({ ok: false, error: "invalid_patch_body" }, { status: 400 });
      }
      const res = yield* run({
        op: "patch",
        artifactId,
        expectedRevisionNumber: typeof body.expectedRevisionNumber === "number" ? body.expectedRevisionNumber : undefined,
        ops: body.ops as readonly ArtifactPatchOp[],
        manifestPatch: isRecord(body.manifestPatch) ? (body.manifestPatch as Partial<ArtifactManifest>) : undefined,
        author: typeof body.author === "string" ? body.author : "owner",
        reason: typeof body.reason === "string" ? body.reason : "patch",
      });
      const status =
        isRecord(res) && res.ok === true
          ? 200
          : isRecord(res) && res.error === "not_found"
            ? 404
            : isRecord(res) && res.error === "conflict"
              ? 409
              : 422;
      return Response.json(res, { status, headers: { "cache-control": "no-store" } });
    }
    if (request.method === "DELETE") {
      const res = yield* run({ op: "setLifecycle", artifactId, lifecycle: "deleted" });
      return Response.json(res, { headers: { "cache-control": "no-store" } });
    }
  }

  // Lifecycle actions
  if (parts.length === 2 && parts[1] === "archive" && request.method === "POST") {
    return Response.json(yield* run({ op: "setLifecycle", artifactId, lifecycle: "archived" }));
  }
  if (parts.length === 2 && parts[1] === "recover" && request.method === "POST") {
    return Response.json(yield* run({ op: "setLifecycle", artifactId, lifecycle: "active" }));
  }

  // Revisions
  if (parts[1] === "revisions") {
    if (parts.length === 2 && request.method === "GET") {
      return Response.json(yield* run({ op: "listRevisions", artifactId }));
    }
    if (parts.length === 3 && parts[2] && request.method === "GET") {
      return Response.json(yield* run({ op: "getRevision", artifactId, revisionId: parts[2] }));
    }
    if (parts.length === 4 && parts[2] && parts[3] === "restore" && request.method === "POST") {
      const res = yield* run({ op: "restoreRevision", artifactId, targetRevisionId: parts[2] });
      const status =
        isRecord(res) && res.ok === true
          ? 200
          : isRecord(res) && res.error === "not_found"
            ? 404
            : isRecord(res) && res.error === "conflict"
              ? 409
              : 422;
      return Response.json(res, { status });
    }
  }

  // State
  if (parts[1] === "state" && parts.length === 3 && parts[2]) {
    const scope = parseScope(parts[2]);
    if (!scope) return Response.json({ ok: false, error: "invalid_scope" }, { status: 400 });
    if (request.method === "GET") {
      const res = yield* run({ op: "getState", artifactId, scope });
      const status = isRecord(res) && res.ok === false && res.error === "artifact_not_found" ? 404 : 200;
      return Response.json(res, { status });
    }
    if (request.method === "PATCH") {
      const body = yield* Effect.promise(() => readJsonBody(request));
      if (!body) return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
      const res = yield* run({
        op: "patchState",
        artifactId,
        scope,
        value: body.value,
        expectedVersion: typeof body.expectedVersion === "number" ? body.expectedVersion : undefined,
      });
      const status =
        isRecord(res) && res.ok === false && res.error === "artifact_not_found"
          ? 404
          : isRecord(res) && res.ok === false && res.error === "scope_not_permitted"
            ? 403
            : isRecord(res) && res.ok === false && res.error === "state_value_too_large"
              ? 413
              : isRecord(res) && res.ok === false && res.conflict === true
                ? 409
                : 200;
      return Response.json(res, { status });
    }
  }

  // Scoped SQLite collections (bridge.db)
  if (parts[1] === "db") {
    if (parts.length === 2 && request.method === "GET") {
      const res = yield* run({ op: "dbListCollections", artifactId });
      const status = isRecord(res) && res.ok === false && res.error === "artifact_not_found" ? 404 : 200;
      return Response.json(res, { status, headers: { "cache-control": "no-store" } });
    }
    const collection = parts[2];
    if (!collection) return Response.json({ ok: false, error: "invalid_collection" }, { status: 400 });
    if (parts.length === 3 && request.method === "GET") {
      const limitParam = url.searchParams.get("limit");
      const offsetParam = url.searchParams.get("offset");
      const orderParam = url.searchParams.get("order");
      const prefixParam = url.searchParams.get("prefix");
      const res = yield* run({
        op: "dbQuery",
        artifactId,
        collection,
        opts: {
          ...(limitParam !== null && Number.isFinite(Number(limitParam)) ? { limit: Number(limitParam) } : {}),
          ...(offsetParam !== null && Number.isFinite(Number(offsetParam)) ? { offset: Number(offsetParam) } : {}),
          ...(orderParam === "asc" || orderParam === "desc" ? { order: orderParam } : {}),
          ...(prefixParam ? { prefix: prefixParam } : {}),
        },
      });
      const status = isRecord(res) && res.ok === false && res.error === "artifact_not_found" ? 404 : 200;
      return Response.json(res, { status, headers: { "cache-control": "no-store" } });
    }
    if (parts.length === 4 && parts[3] === "query" && request.method === "POST") {
      const body = yield* Effect.promise(() => readJsonBody(request));
      const res = yield* run({
        op: "dbQuery",
        artifactId,
        collection,
        opts: body
          ? {
              ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
              ...(typeof body.offset === "number" ? { offset: body.offset } : {}),
              ...(body.order === "asc" || body.order === "desc" ? { order: body.order } : {}),
              ...(typeof body.prefix === "string" ? { prefix: body.prefix } : {}),
              ...(isRecord(body.filter) ? { filter: body.filter } : {}),
            }
          : undefined,
      });
      const status = isRecord(res) && res.ok === false && res.error === "artifact_not_found" ? 404 : 200;
      return Response.json(res, { status, headers: { "cache-control": "no-store" } });
    }
    if (parts.length === 3 && request.method === "PUT") {
      const body = yield* Effect.promise(() => readJsonBody(request));
      if (!body || !("data" in body)) {
        return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
      }
      const res = yield* run({
        op: "dbPut",
        artifactId,
        collection,
        id: typeof body.id === "string" ? body.id : undefined,
        data: body.data,
        sortKey: typeof body.sortKey === "string" ? body.sortKey : undefined,
        expectedVersion: typeof body.expectedVersion === "number" ? body.expectedVersion : undefined,
      });
      const status =
        isRecord(res) && res.ok === true
          ? 200
          : isRecord(res) && res.error === "artifact_not_found"
            ? 404
            : isRecord(res) && res.error === "record_too_large"
              ? 413
              : isRecord(res) && res.conflict === true
                ? 409
                : 400;
      return Response.json(res, { status, headers: { "cache-control": "no-store" } });
    }
    if (parts.length === 4 && parts[3]) {
      const recordId = parts[3];
      if (request.method === "GET") {
        const res = yield* run({ op: "dbGet", artifactId, collection, id: recordId });
        const status = isRecord(res) && res.ok === false && res.error === "artifact_not_found" ? 404 : 200;
        return Response.json(res, { status, headers: { "cache-control": "no-store" } });
      }
      if (request.method === "PATCH") {
        const body = yield* Effect.promise(() => readJsonBody(request));
        if (!body || !isRecord(body.patch)) {
          return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
        }
        const res = yield* run({
          op: "dbPatch",
          artifactId,
          collection,
          id: recordId,
          patch: body.patch,
          sortKey: typeof body.sortKey === "string" ? body.sortKey : undefined,
          expectedVersion: typeof body.expectedVersion === "number" ? body.expectedVersion : undefined,
        });
        const status =
          isRecord(res) && res.ok === true
            ? 200
            : isRecord(res) && (res.error === "not_found" || res.error === "artifact_not_found")
              ? 404
              : isRecord(res) && res.error === "record_too_large"
                ? 413
                : isRecord(res) && res.conflict === true
                  ? 409
                  : 400;
        return Response.json(res, { status, headers: { "cache-control": "no-store" } });
      }
      if (request.method === "DELETE") {
        const res = yield* run({ op: "dbDelete", artifactId, collection, id: recordId });
        const status = isRecord(res) && res.ok === false && res.error === "artifact_not_found" ? 404 : 200;
        return Response.json(res, { status, headers: { "cache-control": "no-store" } });
      }
    }
  }

  // Datasets
  if (parts[1] === "datasets") {
    if (parts.length === 2 && request.method === "GET") {
      return Response.json(yield* run({ op: "listDatasets", artifactId }));
    }
    if (parts.length === 3 && parts[2] && request.method === "POST") {
      const body = yield* Effect.promise(() => readJsonBody(request));
      if (!body) return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
      const res = yield* run({
        op: "upsertDataset",
        artifactId,
        slot: parts[2],
        snapshot: body.snapshot,
        cursor: typeof body.cursor === "string" ? body.cursor : null,
        sourceEventId: typeof body.sourceEventId === "string" ? body.sourceEventId : null,
        sourceTimestamp: typeof body.sourceTimestamp === "number" ? body.sourceTimestamp : null,
        freshnessMs: typeof body.freshnessMs === "number" ? body.freshnessMs : null,
      });
      const status = isRecord(res) && res.ok === false && res.error === "dataset_snapshot_too_large" ? 413 : 200;
      return Response.json(res, { status });
    }
  }

  // Bindings
  if (parts[1] === "bindings") {
    if (parts.length === 2 && request.method === "GET") {
      return Response.json(yield* run({ op: "listBindings", artifactId }));
    }
    if (parts.length === 2 && request.method === "POST") {
      const body = yield* Effect.promise(() => readJsonBody(request));
      if (!body || typeof body.datasetSlot !== "string" || !isRecord(body.trigger)) {
        return Response.json({ ok: false, error: "invalid_binding" }, { status: 400 });
      }
      const res = yield* run({
        op: "upsertBinding",
        id: typeof body.id === "string" ? body.id : undefined,
        artifactId,
        datasetSlot: body.datasetSlot,
        trigger: body.trigger as unknown as ArtifactBindingTrigger,
        selectedFields: Array.isArray(body.selectedFields) ? (body.selectedFields as readonly string[]) : [],
        transformScript: typeof body.transformScript === "string" ? body.transformScript : null,
        enabled: typeof body.enabled === "boolean" ? body.enabled : true,
      });
      return Response.json(res, { status: 201 });
    }
    if (parts.length === 3 && parts[2] && request.method === "PATCH") {
      const body = yield* Effect.promise(() => readJsonBody(request));
      if (!body || typeof body.enabled !== "boolean") {
        return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
      }
      const res = yield* run({
        op: "setBindingEnabled",
        artifactId,
        bindingId: parts[2],
        enabled: body.enabled,
        pausedReason: typeof body.pausedReason === "string" ? body.pausedReason : null,
      });
      const status = isRecord(res) && res.error === "not_found" ? 404 : 200;
      return Response.json(res, { status });
    }
  }

  // Publications
  if (parts[1] === "publications") {
    if (parts.length === 2 && request.method === "GET") {
      return Response.json(yield* run({ op: "listPublications", artifactId }));
    }
    if (parts.length === 2 && request.method === "POST") {
      const body = yield* Effect.promise(() => readJsonBody(request));
      if (!body) return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
      const res = yield* run({
        op: "createPublication",
        artifactId,
        revisionId: typeof body.revisionId === "string" ? body.revisionId : undefined,
        title: typeof body.title === "string" ? body.title : undefined,
        refreshMode: (body.refreshMode as ArtifactRefreshMode | undefined) ?? "frozen",
        mode: (body.mode === "submit" ? "submit" : "view") as ArtifactPublicationMode,
        submitCollections: Array.isArray(body.submitCollections) ? body.submitCollections.map(String) : undefined,
        readCollections: Array.isArray(body.readCollections) ? body.readCollections.map(String) : undefined,
        wakeAgent: body.wakeAgent === true,
        projections: Array.isArray(body.projections) ? (body.projections as readonly ArtifactDatasetProjection[]) : [],
        allowRemix: body.allowRemix === true,
        allowDownload: body.allowDownload === true,
        expiresAt: typeof body.expiresAt === "number" ? body.expiresAt : null,
      });
      return Response.json(res, { status: isRecord(res) && res.ok === true ? 201 : 400 });
    }
    if (parts.length === 4 && parts[2] && parts[3] === "rotate" && request.method === "POST") {
      const res = yield* run({ op: "rotatePublication", artifactId, publicationId: parts[2] });
      const status = isRecord(res) && res.error === "not_found" ? 404 : 200;
      return Response.json(res, { status });
    }
    if (parts.length === 3 && parts[2] && request.method === "DELETE") {
      const res = yield* run({ op: "revokePublication", artifactId, publicationId: parts[2] });
      const status = isRecord(res) && res.error === "not_found" ? 404 : 200;
      return Response.json(res, { status });
    }
  }

  // Named scoped actions
  if (parts[1] === "actions" && parts.length === 3 && parts[2] && request.method === "POST") {
    const body = yield* Effect.promise(() => readJsonBody(request));
    if (!body || typeof body.requestId !== "string") {
      return Response.json({ ok: false, error: "requestId_required" }, { status: 400 });
    }
    const res = yield* run({
      op: "invokeAction",
      artifactId,
      actionName: parts[2],
      requestId: body.requestId,
      args: isRecord(body.args) ? body.args : undefined,
    });
    const status =
      isRecord(res) && res.ok === true
        ? 200
        : isRecord(res) && res.error === "artifact_not_found"
          ? 404
          : isRecord(res) && res.error === "approval_required"
            ? 202
            : isRecord(res) && res.error === "action_not_permitted"
              ? 403
              : 500;
    return Response.json(res, { status });
  }

  // Library pin & opened
  if (parts.length === 2 && parts[1] === "pin" && request.method === "POST") {
    const body = yield* Effect.promise(() => readJsonBody(request));
    return Response.json(
      yield* run({
        op: "setPin",
        artifactId,
        pinned: body?.pinned !== false,
        pinOrder: typeof body?.pinOrder === "number" ? body.pinOrder : null,
      }),
    );
  }
  if (parts.length === 2 && parts[1] === "opened" && request.method === "POST") {
    const body = yield* Effect.promise(() => readJsonBody(request));
    return Response.json(
      yield* run({
        op: "markOpened",
        artifactId,
        lastView: typeof body?.lastView === "string" ? body.lastView : null,
      }),
    );
  }

  // Autonomous self-healing error reporting & inspection
  if (parts.length === 2 && parts[1] === "_error" && request.method === "POST") {
    const body = yield* Effect.promise(() => readJsonBody(request));
    if (!body || typeof body.message !== "string" || !body.message.trim()) {
      return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
    }
    const phase =
      body.phase === "load" || body.phase === "render" || body.phase === "runtime" ? body.phase : "runtime";
    const res = yield* run({
      op: "reportError",
      artifactId,
      revisionId: typeof body.revisionId === "string" ? body.revisionId : undefined,
      revisionNumber: typeof body.revisionNumber === "number" ? body.revisionNumber : undefined,
      message: body.message,
      stack: typeof body.stack === "string" ? body.stack : null,
      phase,
      source: typeof body.source === "string" ? body.source : "runtime",
    });
    const status = isRecord(res) && res.ok === false && res.error === "artifact_not_found" ? 404 : 200;
    return Response.json(res, { status, headers: { "cache-control": "no-store" } });
  }
  if (parts.length === 2 && parts[1] === "errors" && request.method === "GET") {
    const revisionId = url.searchParams.get("revisionId") ?? undefined;
    const rawLimit = Number(url.searchParams.get("limit") ?? 30);
    const res = yield* run({ op: "listErrors", artifactId, revisionId, limit: Number.isFinite(rawLimit) ? rawLimit : 30 });
    const status = isRecord(res) && res.ok === false && res.error === "artifact_not_found" ? 404 : 200;
    return Response.json(res, { status, headers: { "cache-control": "no-store" } });
  }

  // Scoped MCP capability grants for server.js
  if (parts[1] === "mcp-grants") {
    if (parts.length === 2 && request.method === "GET") {
      const res = yield* run({ op: "listMcpGrants", artifactId });
      const status = isRecord(res) && res.ok === false && res.error === "artifact_not_found" ? 404 : 200;
      return Response.json(res, { status, headers: { "cache-control": "no-store" } });
    }
    if (parts.length === 2 && request.method === "POST") {
      const body = yield* Effect.promise(() => readJsonBody(request));
      if (!body || typeof body.server !== "string" || !body.server.trim()) {
        return Response.json({ ok: false, error: "invalid_body" }, { status: 400 });
      }
      const tools =
        body.tools === null
          ? null
          : Array.isArray(body.tools)
            ? body.tools.map(String)
            : undefined;
      const res = yield* run({
        op: "approveMcpGrant",
        artifactId,
        server: body.server,
        tools,
        grantedBy: "owner",
      });
      const status = isRecord(res) && res.ok === true ? 200 : 400;
      return Response.json(res, { status, headers: { "cache-control": "no-store" } });
    }
    if (parts.length === 3 && parts[2] && request.method === "DELETE") {
      const tool = url.searchParams.get("tool") ?? undefined;
      const res = yield* run({ op: "revokeMcpGrant", artifactId, server: parts[2], tool });
      return Response.json(res, { status: 200, headers: { "cache-control": "no-store" } });
    }
  }

  // Execution traces / action logs
  if (parts.length === 2 && parts[1] === "logs" && request.method === "GET") {
    const rawLimit = Number(url.searchParams.get("limit") ?? 50);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 50;
    const res = yield* run({ op: "listActionReceipts", artifactId, limit });
    const status = isRecord(res) && res.ok === false && res.error === "artifact_not_found" ? 404 : 200;
    return Response.json(res, { status, headers: { "cache-control": "no-store" } });
  }

  // Event replay
  if (parts.length === 2 && parts[1] === "events" && request.method === "GET") {
    const rawAfter = Number(url.searchParams.get("afterSeq") ?? 0);
    const afterSeq = Number.isFinite(rawAfter) ? Math.max(0, Math.floor(rawAfter)) : 0;
    return Response.json(yield* run({ op: "listEventsAfter", artifactId, afterSeq }));
  }

  // Portable .tockapp.zip export (zero secrets / private user data)
  if (parts.length === 2 && parts[1] === "export.tockapp.zip" && request.method === "GET") {
    const revisionId = url.searchParams.get("revisionId") ?? undefined;
    const includeSchemaMigrations =
      url.searchParams.get("includeSchemaMigrations") === "true" ||
      url.searchParams.get("includeSchemaMigrations") === "1";
    const exported = yield* Effect.promise(() =>
      stub.exportArtifactZip(artifactId, { revisionId, includeSchemaMigrations }),
    );
    if (!exported) return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    return new Response(exported.bytes, {
      status: 200,
      headers: {
        "content-type": "application/zip",
        "content-length": String(exported.bytes.byteLength),
        "content-disposition": attachmentDisposition(exported.filename),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }

  // Portable source export (zero credentials / publications)
  if (parts.length === 2 && parts[1] === "export" && request.method === "GET") {
    const revisionId = url.searchParams.get("revisionId") ?? undefined;
    const bundle = yield* run({ op: "exportBundle", artifactId, revisionId });
    if (!bundle) return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    const safeName = artifactId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return Response.json(bundle, {
      headers: {
        "cache-control": "no-store",
        "content-disposition": `attachment; filename="${safeName}.tock-artifact.json"`,
      },
    });
  }

  // Fork / remix (copies source & manifest only; never owner bindings or publications)
  if (parts.length === 2 && parts[1] === "fork" && request.method === "POST") {
    const body = yield* Effect.promise(() => readJsonBody(request));
    const res = yield* run({
      op: "fork",
      artifactId,
      revisionId: typeof body?.revisionId === "string" ? body.revisionId : undefined,
      title: typeof body?.title === "string" ? body.title : undefined,
      description: typeof body?.description === "string" ? body.description : undefined,
      author: "owner",
    });
    const ok = isRecord(res) && res.ok === true;
    return Response.json(res, { status: ok ? 201 : 404, headers: { "cache-control": "no-store" } });
  }

  return Response.json({ ok: false, error: "not_found" }, { status: 404 });
});
