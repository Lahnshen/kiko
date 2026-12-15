import {
  normalizeArtifactPath,
  type ArtifactDbQueryOptions,
  type ArtifactEventPayload,
  type ArtifactManifest,
  type ArtifactStateScope,
  type ArtifactStreamEvent,
} from "@kiko/protocol/artifacts";
import * as Effect from "effect/Effect";
import type { Mcp } from "../mcp/Mcp.js";
import type { DomainEvents } from "../platform/DomainEvents.js";
import type { ArtifactLiveStore } from "../storage/ArtifactLiveStore.js";
import type { Artifacts } from "../storage/Artifacts.js";
import { checkArtifactMcpGrant } from "../storage/artifact-mcp-grants.js";
import { ensureArtifactTablesOnce } from "../storage/artifact-schema.js";
import {
  artifactCacheDelete,
  artifactCacheGet,
  artifactCacheSet,
  execArtifactSql,
  runArtifactMigrations,
} from "../storage/ArtifactSql.js";

const VALID_SCOPES = new Set<string>(["personal", "shared", "draft"]);
const MAX_BLOB_BYTES = 5 * 1024 * 1024;
const utf8 = new TextEncoder();

function resolveScope(raw: unknown): ArtifactStateScope {
  return typeof raw === "string" && VALID_SCOPES.has(raw) ? (raw as ArtifactStateScope) : "personal";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export interface ArtifactLockManager {
  readonly acquire: (key: string, timeoutMs?: number) => Promise<string>;
  readonly release: (token: string) => void;
  readonly releaseAllForRun: (tokens: ReadonlySet<string>) => void;
}

/** Per-DO async mutex manager so concurrent `server.js` runs never race across `await kiko.fetch/callMcp`. */
export function createArtifactLockManager(): ArtifactLockManager {
  let seq = 0;
  const active = new Map<string, { readonly token: string; readonly release: () => void }>();
  const queues = new Map<string, Array<() => void>>();
  const tokenToKey = new Map<string, string>();

  const release = (token: string): void => {
    const key = tokenToKey.get(token);
    if (!key) return;
    tokenToKey.delete(token);
    const current = active.get(key);
    if (current?.token === token) {
      active.delete(key);
      const next = queues.get(key)?.shift();
      if (next) {
        next();
      } else {
        queues.delete(key);
      }
    }
  };

  const acquire = (key: string, timeoutMs = 20_000): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      const clampedTimeout = Math.max(500, Math.min(30_000, Math.floor(timeoutMs)));
      const grant = () => {
        const token = `lk_${++seq}`;
        tokenToKey.set(token, key);
        active.set(key, { token, release: () => release(token) });
        resolve(token);
      };
      if (!active.has(key)) {
        grant();
        return;
      }
      let settled = false;
      const waiter = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        grant();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const list = queues.get(key);
        if (list) {
          const idx = list.indexOf(waiter);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) queues.delete(key);
        }
        reject(new Error(`lock_timeout:${key}`));
      }, clampedTimeout);
      const list = queues.get(key) ?? [];
      list.push(waiter);
      queues.set(key, list);
    });

  return {
    acquire,
    release,
    releaseAllForRun: (tokens) => {
      for (const token of tokens) release(token);
    },
  };
}

/**
 * Host functions exposed on `kiko.*` inside `Djs` (available to `server.js` actions,
 * `codemode` scripts, and living artifact transforms).
 */
export function buildArtifactHostFunctions(deps: {
  readonly artifacts: Artifacts["Service"];
  readonly live: ArtifactLiveStore["Service"];
  readonly events: DomainEvents["Service"];
  readonly mcp?: Mcp["Service"];
  readonly sql: SqlStorage;
  readonly blobsBucket?: R2Bucket;
  readonly locks: ArtifactLockManager;
  readonly heldLocks: Set<string>;
  readonly defaultArtifactId?: string | null;
  readonly artifactManifest?: ArtifactManifest;
  readonly trusted?: boolean;
  readonly readOnly?: boolean;
  readonly run: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A>;
}): Record<string, (...args: unknown[]) => Promise<unknown>> {
  const requireId = (explicit?: unknown): string => {
    const id = typeof explicit === "string" && explicit.trim() ? explicit.trim() : (deps.defaultArtifactId ?? "");
    if (!id) throw new Error("artifact_id_required");
    return id;
  };
  const requireWritable = (op: string): void => {
    if (deps.readOnly) throw new Error(`read_only:${op}`);
  };
  const requireBlobKey = (artifactId: string, rawKey: unknown): { readonly key: string; readonly r2Key: string } => {
    const normalized = normalizeArtifactPath(String(rawKey ?? ""));
    if (!normalized) throw new Error("invalid_blob_key");
    return { key: normalized, r2Key: `artifacts/data/${artifactId}/${normalized}` };
  };
  const announce = (artifactId: string, seq: number, payload: ArtifactEventPayload) =>
    deps.events.announce("artifact.event", {
      artifactId,
      seq,
      causeId: null,
      createdAt: Date.now(),
      payload,
    } satisfies ArtifactStreamEvent);

  return {
    "kiko.artifactStateGet": async (scope?: unknown, artifactId?: unknown) => {
      const id = requireId(artifactId);
      const s = resolveScope(scope);
      return deps.run(deps.artifacts.getState(id, s));
    },
    "kiko.artifactStatePatch": async (
      scope?: unknown,
      value?: unknown,
      expectedVersion?: unknown,
      artifactId?: unknown,
    ) => {
      requireWritable("artifactStatePatch");
      const id = requireId(artifactId);
      const s = resolveScope(scope);
      const ev = typeof expectedVersion === "number" ? expectedVersion : undefined;
      return deps.run(
        Effect.gen(function* () {
          const res = yield* deps.artifacts.patchState({
            artifactId: id,
            scope: s,
            value,
            expectedVersion: ev,
          });
          if (res.ok) {
            yield* announce(id, res.eventSeq ?? 0, {
              kind: "state",
              scope: s,
              principal: "owner",
              version: res.version,
              value: res.value,
            });
          }
          return res;
        }),
      );
    },
    "kiko.artifactDatasetRead": async (slot?: unknown, artifactId?: unknown) => {
      const id = requireId(artifactId);
      const name = String(slot ?? "").trim();
      if (!name) throw new Error("dataset_slot_required");
      return deps.run(deps.live.getDataset(id, name));
    },
    "kiko.artifactDatasetUpdate": async (slot?: unknown, snapshot?: unknown, artifactId?: unknown) => {
      requireWritable("artifactDatasetUpdate");
      const id = requireId(artifactId);
      const name = String(slot ?? "").trim();
      if (!name) throw new Error("dataset_slot_required");
      return deps.run(
        Effect.gen(function* () {
          const res = yield* deps.live.upsertDatasetSnapshot({ artifactId: id, slot: name, snapshot });
          if (res.ok && res.applied && res.eventSeq !== undefined) {
            yield* announce(id, res.eventSeq, {
              kind: "dataset",
              slot: name,
              datasetSequence: res.dataset.sequence,
              snapshot: res.dataset.snapshot,
              updatedAt: res.dataset.updatedAt,
            });
          }
          return res;
        }),
      );
    },
    "kiko.artifactDbQuery": async (collection?: unknown, opts?: unknown, artifactId?: unknown) => {
      const id = requireId(artifactId);
      const col = String(collection ?? "").trim();
      const rawOpts = asRecord(opts);
      const queryOpts: ArtifactDbQueryOptions | undefined = rawOpts
        ? {
            limit: typeof rawOpts.limit === "number" ? rawOpts.limit : undefined,
            offset: typeof rawOpts.offset === "number" ? rawOpts.offset : undefined,
            order: rawOpts.order === "asc" || rawOpts.order === "desc" ? rawOpts.order : undefined,
            prefix: typeof rawOpts.prefix === "string" ? rawOpts.prefix : undefined,
            filter: asRecord(rawOpts.filter),
          }
        : undefined;
      return deps.run(deps.live.dbQuery(id, col, queryOpts));
    },
    "kiko.artifactDbGet": async (collection?: unknown, recordId?: unknown, artifactId?: unknown) => {
      const id = requireId(artifactId);
      return deps.run(deps.live.dbGet(id, String(collection ?? "").trim(), String(recordId ?? "").trim()));
    },
    "kiko.artifactDbPut": async (collection?: unknown, input?: unknown, artifactId?: unknown) => {
      requireWritable("artifactDbPut");
      const id = requireId(artifactId);
      const col = String(collection ?? "").trim();
      const rec = asRecord(input);
      const payload =
        rec && ("data" in rec || "id" in rec || "sortKey" in rec)
          ? {
              id: typeof rec.id === "string" ? rec.id : undefined,
              data: "data" in rec ? rec.data : rec,
              sortKey: typeof rec.sortKey === "string" ? rec.sortKey : undefined,
              expectedVersion: typeof rec.expectedVersion === "number" ? rec.expectedVersion : undefined,
            }
          : { data: input };
      return deps.run(
        Effect.gen(function* () {
          const res = yield* deps.live.dbPut(id, col, payload);
          if (res.ok) {
            yield* announce(id, res.eventSeq, {
              kind: "db",
              collection: col,
              op: "put",
              id: res.record.id,
              record: res.record,
            });
          }
          return res;
        }),
      );
    },
    "kiko.artifactDbPatch": async (
      collection?: unknown,
      recordId?: unknown,
      patch?: unknown,
      opts?: unknown,
      artifactId?: unknown,
    ) => {
      requireWritable("artifactDbPatch");
      const id = requireId(artifactId);
      const col = String(collection ?? "").trim();
      const rid = String(recordId ?? "").trim();
      const patchObj = asRecord(patch);
      if (!patchObj) throw new Error("patch_must_be_object");
      const o = asRecord(opts);
      return deps.run(
        Effect.gen(function* () {
          const res = yield* deps.live.dbPatch(id, col, rid, {
            patch: patchObj,
            sortKey: typeof o?.sortKey === "string" ? o.sortKey : undefined,
            expectedVersion: typeof o?.expectedVersion === "number" ? o.expectedVersion : undefined,
          });
          if (res.ok) {
            yield* announce(id, res.eventSeq, {
              kind: "db",
              collection: col,
              op: "patch",
              id: rid,
              record: res.record,
            });
          }
          return res;
        }),
      );
    },
    "kiko.artifactDbDelete": async (collection?: unknown, recordId?: unknown, artifactId?: unknown) => {
      requireWritable("artifactDbDelete");
      const id = requireId(artifactId);
      const col = String(collection ?? "").trim();
      const rid = String(recordId ?? "").trim();
      return deps.run(
        Effect.gen(function* () {
          const res = yield* deps.live.dbDelete(id, col, rid);
          if (res.ok && res.deleted && res.eventSeq !== undefined) {
            yield* announce(id, res.eventSeq, { kind: "db", collection: col, op: "delete", id: rid });
          }
          return res;
        }),
      );
    },
    "kiko.artifactSql": async (query?: unknown, bindings?: unknown, artifactId?: unknown) => {
      const id = requireId(artifactId);
      const q = String(query ?? "");
      if (deps.readOnly && !/^\s*(?:SELECT|WITH)\b/i.test(q)) {
        throw new Error("read_only:artifactSql_write");
      }
      const params = Array.isArray(bindings) ? bindings : [];
      return execArtifactSql(deps.sql, id, q, params);
    },
    "kiko.artifactMigrate": async (migrations?: unknown, artifactId?: unknown) => {
      requireWritable("artifactMigrate");
      const id = requireId(artifactId);
      if (!Array.isArray(migrations)) throw new Error("migrations_array_required");
      return runArtifactMigrations(deps.sql, id, migrations.map(String));
    },
    "kiko.artifactCacheGet": async (key?: unknown, artifactId?: unknown) => {
      const id = requireId(artifactId);
      return artifactCacheGet(deps.sql, id, String(key ?? ""));
    },
    "kiko.artifactCacheSet": async (key?: unknown, value?: unknown, ttlSeconds?: unknown, artifactId?: unknown) => {
      requireWritable("artifactCacheSet");
      const id = requireId(artifactId);
      const ttl = typeof ttlSeconds === "number" && Number.isFinite(ttlSeconds) ? ttlSeconds : 300;
      return artifactCacheSet(deps.sql, id, String(key ?? ""), value, ttl);
    },
    "kiko.artifactCacheDelete": async (key?: unknown, artifactId?: unknown) => {
      requireWritable("artifactCacheDelete");
      const id = requireId(artifactId);
      return { deleted: artifactCacheDelete(deps.sql, id, String(key ?? "")) };
    },
    "kiko.artifactBlobPut": async (key?: unknown, content?: unknown, contentType?: unknown, artifactId?: unknown) => {
      requireWritable("artifactBlobPut");
      const id = requireId(artifactId);
      const { key: cleanKey, r2Key } = requireBlobKey(id, key);
      const text = typeof content === "string" ? content : JSON.stringify(content ?? null);
      const bytes = utf8.encode(text);
      if (bytes.byteLength > MAX_BLOB_BYTES) throw new Error("blob_too_large");
      const mime = typeof contentType === "string" && contentType.trim() ? contentType.trim() : "text/plain;charset=utf-8";
      if (deps.blobsBucket) {
        await deps.blobsBucket.put(r2Key, bytes, { httpMetadata: { contentType: mime } });
      } else {
        ensureArtifactTablesOnce(deps.sql);
        deps.sql.exec(
          `INSERT INTO tock_artifact_data_blobs (artifact_id, key, content, content_type, bytes, uploaded_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(artifact_id, key) DO UPDATE SET
             content = excluded.content, content_type = excluded.content_type,
             bytes = excluded.bytes, uploaded_at = excluded.uploaded_at`,
          id,
          cleanKey,
          text,
          mime,
          bytes.byteLength,
          Date.now(),
        );
      }
      return { ok: true, key: cleanKey, bytes: bytes.byteLength, contentType: mime };
    },
    "kiko.artifactBlobGet": async (key?: unknown, artifactId?: unknown) => {
      const id = requireId(artifactId);
      const { key: cleanKey, r2Key } = requireBlobKey(id, key);
      if (deps.blobsBucket) {
        const obj = await deps.blobsBucket.get(r2Key);
        if (!obj) return null;
        return {
          key: cleanKey,
          content: await obj.text(),
          bytes: obj.size,
          contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
          uploadedAt: obj.uploaded.getTime(),
        };
      }
      ensureArtifactTablesOnce(deps.sql);
      const row = deps.sql
        .exec<{ content: string; content_type: string; bytes: number; uploaded_at: number }>(
          `SELECT content, content_type, bytes, uploaded_at FROM tock_artifact_data_blobs WHERE artifact_id = ? AND key = ?`,
          id,
          cleanKey,
        )
        .toArray()[0];
      if (!row) return null;
      return {
        key: cleanKey,
        content: String(row.content),
        bytes: Number(row.bytes),
        contentType: String(row.content_type),
        uploadedAt: Number(row.uploaded_at),
      };
    },
    "kiko.artifactBlobList": async (prefix?: unknown, artifactId?: unknown) => {
      const id = requireId(artifactId);
      const rawPrefix = typeof prefix === "string" && prefix.trim() ? normalizeArtifactPath(prefix.trim()) : "";
      if (deps.blobsBucket) {
        const base = `artifacts/data/${id}/`;
        const fullPrefix = rawPrefix ? `${base}${rawPrefix}` : base;
        const listed = await deps.blobsBucket.list({ prefix: fullPrefix, limit: 200 });
        return listed.objects.map((o) => ({
          key: o.key.slice(base.length),
          bytes: o.size,
          uploadedAt: o.uploaded.getTime(),
        }));
      }
      ensureArtifactTablesOnce(deps.sql);
      const rows = rawPrefix
        ? deps.sql
            .exec<{ key: string; bytes: number; uploaded_at: number }>(
              `SELECT key, bytes, uploaded_at FROM tock_artifact_data_blobs WHERE artifact_id = ? AND key LIKE ? ORDER BY key ASC LIMIT 200`,
              id,
              `${rawPrefix}%`,
            )
            .toArray()
        : deps.sql
            .exec<{ key: string; bytes: number; uploaded_at: number }>(
              `SELECT key, bytes, uploaded_at FROM tock_artifact_data_blobs WHERE artifact_id = ? ORDER BY key ASC LIMIT 200`,
              id,
            )
            .toArray();
      return rows.map((r) => ({ key: String(r.key), bytes: Number(r.bytes), uploadedAt: Number(r.uploaded_at) }));
    },
    "kiko.artifactBlobDelete": async (key?: unknown, artifactId?: unknown) => {
      requireWritable("artifactBlobDelete");
      const id = requireId(artifactId);
      const { key: cleanKey, r2Key } = requireBlobKey(id, key);
      if (deps.blobsBucket) {
        await deps.blobsBucket.delete(r2Key);
      } else {
        ensureArtifactTablesOnce(deps.sql);
        deps.sql.exec(`DELETE FROM tock_artifact_data_blobs WHERE artifact_id = ? AND key = ?`, id, cleanKey);
      }
      return { ok: true, key: cleanKey };
    },
    "kiko.artifactLockAcquire": async (name?: unknown, timeoutMs?: unknown, artifactId?: unknown) => {
      const id = requireId(artifactId);
      const lockName = String(name ?? "").trim();
      if (!lockName) throw new Error("lock_name_required");
      const t = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? timeoutMs : 20_000;
      const token = await deps.locks.acquire(`${id}:${lockName}`, t);
      deps.heldLocks.add(token);
      return token;
    },
    "kiko.artifactLockRelease": async (token?: unknown) => {
      const tk = String(token ?? "");
      deps.heldLocks.delete(tk);
      deps.locks.release(tk);
      return true;
    },
    "kiko.artifactMcpCall": async (server?: unknown, tool?: unknown, args?: unknown, artifactId?: unknown) => {
      const id = requireId(artifactId);
      const serverName = String(server ?? "").trim();
      const toolName = String(tool ?? "").trim();
      const trusted = deps.trusted === true && !deps.readOnly;
      const manifest =
        deps.artifactManifest ?? (await deps.run(deps.artifacts.getRevision(id)))?.manifest;
      const grantCheck = checkArtifactMcpGrant(deps.sql, id, manifest, serverName, toolName, trusted);
      if (!grantCheck.allowed) {
        throw new Error(grantCheck.reason);
      }
      if (!deps.mcp) {
        throw new Error("mcp_service_unavailable");
      }
      const toolArgs = asRecord(args) ?? {};
      return deps.run(deps.mcp.callTool(serverName, toolName, toolArgs));
    },
  };
}
