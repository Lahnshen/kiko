import type { UnaryTag } from "@kiko/protocol";
import type { ArtifactManifest } from "@kiko/protocol/artifacts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { artifactTablePrefix } from "../storage/ArtifactSql.js";
import type { Vault } from "../storage/Vault.js";
import type { Djs } from "./Djs.js";

/**
 * Wraps an artifact's ES-module `server.js` into a QuickJS-runnable script that exposes
 * ergonomic `kiko.artifact.{state,dataset,db,sql,migrate,cache,blobs,withLock,tablePrefix}`
 * helpers and dispatches `__artifact_action__`.
 */
export function buildServerActionWrapper(source: string, artifactId = ""): string {
  const exported = new Set<string>();
  let hasDefault = false;

  let transformed = source
    .replace(/(?:^|\n)([ \t]*)export\s+default\s+/g, (_m, indent: string) => {
      hasDefault = true;
      return `\n${indent}const __artifact_default__ = `;
    })
    .replace(
      /(?:^|\n)([ \t]*)export\s+(async\s+)?function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/g,
      (_m, indent: string, asyncKw: string | undefined, name: string) => {
        exported.add(name);
        return `\n${indent}${asyncKw ?? ""}function ${name}`;
      },
    )
    .replace(
      /(?:^|\n)([ \t]*)export\s+(const|let|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/g,
      (_m, indent: string, decl: string, name: string) => {
        exported.add(name);
        return `\n${indent}${decl} ${name}`;
      },
    )
    .replace(/(?:^|\n)[ \t]*export\s*\{([^}]+)\}\s*;?/g, (_m, list: string) => {
      const assigns: string[] = [];
      for (const part of list.split(",")) {
        const segs = part.trim().split(/\s+as\s+/i);
        const local = segs[0]?.trim();
        const alias = (segs[1] ?? segs[0])?.trim();
        if (local && alias && alias !== "default") {
          assigns.push(`__artifact_exports__[${JSON.stringify(alias)}] = ${local};`);
        } else if (local && alias === "default") {
          hasDefault = true;
          assigns.push(`__artifact_exports__.default = ${local};`);
        }
      }
      return `\n${assigns.join("\n")}`;
    });

  // Remove any stray `import ... from ...` lines if an agent accidentally wrote one.
  transformed = transformed.replace(/(?:^|\n)[ \t]*import\s+[\s\S]*?from\s+["'][^"']+["']\s*;?/g, "\n");

  const collectLines = [...exported].map(
    (name) => `if (typeof ${name} !== "undefined") __artifact_exports__[${JSON.stringify(name)}] = ${name};`,
  );
  if (hasDefault) {
    collectLines.push(
      `if (typeof __artifact_default__ !== "undefined") __artifact_exports__.default = __artifact_default__;`,
    );
  }
  const tablePrefix = artifactId ? artifactTablePrefix(artifactId) : "";

  return `
const __kiko_ext__ = Object.assign(Object.create(kiko), {
  artifact: {
    tablePrefix: ${JSON.stringify(tablePrefix)},
    state: {
      get: (scope) => kiko.artifactStateGet(scope),
      patch: (scope, value, expectedVersion) => kiko.artifactStatePatch(scope, value, expectedVersion),
    },
    dataset: {
      read: (slot) => kiko.artifactDatasetRead(slot),
      update: (slot, snapshot) => kiko.artifactDatasetUpdate(slot, snapshot),
    },
    db: {
      query: (collection, opts) => kiko.artifactDbQuery(collection, opts),
      get: (collection, id) => kiko.artifactDbGet(collection, id),
      put: (collection, record) => kiko.artifactDbPut(collection, record),
      patch: (collection, id, patch, opts) => kiko.artifactDbPatch(collection, id, patch, opts),
      delete: (collection, id) => kiko.artifactDbDelete(collection, id),
    },
    sql: (query, bindings) => kiko.artifactSql(query, bindings),
    migrate: (migrations) => kiko.artifactMigrate(migrations),
    cache: {
      get: (key) => kiko.artifactCacheGet(key),
      set: (key, value, ttlSeconds) => kiko.artifactCacheSet(key, value, ttlSeconds),
      delete: (key) => kiko.artifactCacheDelete(key),
      getOrSet: async (key, ttlSeconds, fetcher) => {
        const hit = await kiko.artifactCacheGet(key);
        if (hit && hit.hit) return hit.value;
        const fresh = await fetcher();
        await kiko.artifactCacheSet(key, fresh, ttlSeconds);
        return fresh;
      },
    },
    blobs: {
      put: (key, content, contentType) => kiko.artifactBlobPut(key, content, contentType),
      get: (key) => kiko.artifactBlobGet(key),
      list: (prefix) => kiko.artifactBlobList(prefix),
      delete: (key) => kiko.artifactBlobDelete(key),
    },
    mcp: {
      call: (server, tool, args) => kiko.artifactMcpCall(server, tool, args),
    },
    withLock: async (name, fn, timeoutMs) => {
      const token = await kiko.artifactLockAcquire(name, timeoutMs);
      try {
        return await fn();
      } finally {
        await kiko.artifactLockRelease(token);
      }
    },
  },
});
return await (async (kiko) => {
const __artifact_exports__ = Object.create(null);
${transformed}
${collectLines.join("\n")}
const __action_name__ = String(__artifact_action__ || "");
const __action_args__ = __artifact_args__ && typeof __artifact_args__ === "object" ? __artifact_args__ : {};
const __action_ctx__ = __artifact_ctx__ && typeof __artifact_ctx__ === "object" ? __artifact_ctx__ : {};
const __fn__ =
  typeof __artifact_exports__[__action_name__] === "function"
    ? __artifact_exports__[__action_name__]
    : __artifact_exports__.default && typeof __artifact_exports__.default[__action_name__] === "function"
      ? __artifact_exports__.default[__action_name__]
      : null;
if (__fn__) {
  return await __fn__(__action_args__, __action_ctx__);
}
if (typeof __artifact_exports__.default === "function") {
  return await __artifact_exports__.default(__action_name__, __action_args__, __action_ctx__);
}
throw new Error("action_handler_not_found:" + __action_name__);
})(__kiko_ext__);
`;
}

export interface ExecuteServerActionResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
  readonly durationMs: number;
  readonly logs: readonly string[];
}

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** Executes an artifact's `server.js` action inside the QuickJS WASM (`Djs`) sandbox with full `kiko.*` access. */
export const executeArtifactServerAction = Effect.fn("Artifact.executeServerAction")(function* (input: {
  readonly djs: Djs["Service"];
  readonly vault: Vault["Service"];
  readonly artifactId: string;
  readonly revisionId: string;
  readonly manifest?: ArtifactManifest;
  readonly trusted?: boolean;
  readonly readOnly?: boolean;
  readonly serverSource: string;
  readonly actionName: string;
  readonly args?: Record<string, unknown>;
  readonly callBackendRpc?: (tag: UnaryTag, payload: Record<string, unknown>) => Effect.Effect<unknown>;
  readonly getAppOrigin?: () => string;
}): Effect.fn.Return<ExecuteServerActionResult> {
  const startedAt = yield* Clock.currentTimeMillis;
  const wrapped = buildServerActionWrapper(input.serverSource, input.artifactId);
  const runResult = yield* input.djs.runCode(
    wrapped,
    {
      __artifact_action__: input.actionName,
      __artifact_args__: input.args ?? {},
      __artifact_ctx__: { artifactId: input.artifactId, revisionId: input.revisionId },
    },
    {
      artifactId: input.artifactId,
      artifactManifest: input.manifest,
      artifactTrusted: input.trusted ?? true,
      ...(input.readOnly ? { readOnly: true } : {}),
      maxFuel: 4_000_000,
      memoryLimit: 32 << 20,
      maxFetches: 15,
      callBackendRpc: input.callBackendRpc,
      getAppOrigin: input.getAppOrigin,
    },
  );
  const finishedAt = yield* Clock.currentTimeMillis;
  const durationMs = Math.max(0, finishedAt - startedAt);
  const logs = runResult.logs.slice(0, 50);

  if (!runResult.ok) {
    const rawErr = runResult.error ?? "server_action_failed";
    const safeErr = yield* input.vault.redact(rawErr).pipe(Effect.orElseSucceed(() => rawErr));
    return { ok: false, error: safeErr, durationMs, logs };
  }
  const rawJson = runResult.valueJson ?? "null";
  const safeJson = yield* input.vault.redact(rawJson).pipe(Effect.orElseSucceed(() => rawJson));
  const decoded = decodeUnknownJson(safeJson);
  return { ok: true, result: Option.isSome(decoded) ? decoded.value : safeJson, durationMs, logs };
});
