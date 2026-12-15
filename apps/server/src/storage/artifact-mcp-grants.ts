import type { ArtifactManifest, ArtifactMcpGrantRecord } from "@kiko/protocol/artifacts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { encodeJson } from "../platform/Json.js";
import type { Artifacts } from "./Artifacts.js";
import { parseJsonSafe } from "./artifact-mappers.js";
import { ensureArtifactTablesOnce } from "./artifact-schema.js";

function mapGrantRow(row: Record<string, SqlStorageValue>): ArtifactMcpGrantRecord {
  const tools = row.tools_json === null || row.tools_json === undefined
    ? null
    : parseJsonSafe<readonly string[]>(row.tools_json, []);
  return {
    id: String(row.id),
    artifactId: String(row.artifact_id),
    server: String(row.server),
    tools,
    grantedBy: String(row.granted_by ?? "owner"),
    grantedAt: Number(row.granted_at),
    revokedAt: row.revoked_at !== null && row.revoked_at !== undefined ? Number(row.revoked_at) : null,
  };
}

export function isMcpDeclaredInManifest(
  manifest: ArtifactManifest | undefined,
  server: string,
  tool: string,
): boolean {
  const allowed = manifest?.allowedMcp;
  if (!allowed || allowed.length === 0) return false;
  for (const spec of allowed) {
    if (spec.server !== server) continue;
    if (spec.tools === undefined) return true;
    if (spec.tools.includes("*") || spec.tools.includes(tool)) return true;
  }
  return false;
}

export type McpGrantCheckResult =
  | { readonly allowed: true; readonly grant: ArtifactMcpGrantRecord }
  | { readonly allowed: false; readonly reason: string };

/**
 * Strictly enforces BOTH manifest declaration (`manifest.allowedMcp`) AND explicit active owner approval
 * in `tock_artifact_mcp_grants`. Public/untrusted invocations are unconditionally rejected.
 */
export function checkArtifactMcpGrant(
  sql: SqlStorage,
  artifactId: string,
  manifest: ArtifactManifest | undefined,
  server: string,
  tool: string,
  trusted: boolean,
): McpGrantCheckResult {
  if (!trusted) {
    return { allowed: false, reason: `mcp_grant_denied:untrusted_invocation:${server}/${tool}` };
  }
  const serverName = server.trim();
  const toolName = tool.trim();
  if (!serverName || !toolName) {
    return { allowed: false, reason: "mcp_grant_denied:invalid_server_or_tool" };
  }
  if (!isMcpDeclaredInManifest(manifest, serverName, toolName)) {
    return { allowed: false, reason: `mcp_not_declared_in_manifest:${serverName}/${toolName}` };
  }
  ensureArtifactTablesOnce(sql);
  const row = sql
    .exec(
      `SELECT * FROM tock_artifact_mcp_grants WHERE artifact_id = ? AND server = ? AND revoked_at IS NULL`,
      artifactId,
      serverName,
    )
    .toArray()[0];
  if (!row) {
    return { allowed: false, reason: `mcp_grant_required:${serverName}/${toolName}` };
  }
  const grant = mapGrantRow(row);
  if (grant.tools !== null && !grant.tools.includes("*") && !grant.tools.includes(toolName)) {
    return { allowed: false, reason: `mcp_grant_required:${serverName}/${toolName}` };
  }
  return { allowed: true, grant };
}

export function makeArtifactMcpGrantOps(deps: {
  readonly sql: SqlStorage
  readonly artifacts: Artifacts["Service"]
  readonly nextId: (prefix: string) => Effect.Effect<string>
}) {
  const { sql, artifacts, nextId } = deps;

  const approveMcpGrant = Effect.fn("ArtifactMcpGrants.approve")(function* (input: {
    readonly artifactId: string
    readonly server: string
    readonly tools?: readonly string[] | null
    readonly grantedBy?: string
  }) {
    ensureArtifactTablesOnce(sql);
    const server = input.server.trim();
    if (!server) return { ok: false as const, error: "invalid_server" };
    const artifact = yield* artifacts.get(input.artifactId);
    if (!artifact || artifact.lifecycle === "deleted") {
      return { ok: false as const, error: "artifact_not_found" };
    }
    const rev = yield* artifacts.getRevision(artifact.id);
    if (!rev) return { ok: false as const, error: "revision_not_found" };

    const manifestSpecs = (rev.manifest.allowedMcp ?? []).filter((s) => s.server === server);
    if (manifestSpecs.length === 0) {
      return { ok: false as const, error: `mcp_not_declared_in_manifest:${server}` };
    }

    const declaredTools = manifestSpecs.some((s) => s.tools === undefined || s.tools.includes("*"))
      ? null
      : Array.from(new Set(manifestSpecs.flatMap((s) => s.tools ?? [])));

    let effectiveTools: readonly string[] | null;
    if (input.tools === undefined) {
      effectiveTools = declaredTools;
    } else if (input.tools === null) {
      effectiveTools = declaredTools;
    } else {
      const cleaned = Array.from(new Set(input.tools.map((t) => t.trim()).filter(Boolean)));
      for (const tool of cleaned) {
        if (!isMcpDeclaredInManifest(rev.manifest, server, tool)) {
          return { ok: false as const, error: `mcp_not_declared_in_manifest:${server}/${tool}` };
        }
      }
      effectiveTools = cleaned;
    }

    const now = yield* Clock.currentTimeMillis;
    const id = yield* nextId("mcpg");
    const toolsJson = effectiveTools === null ? null : yield* encodeJson(effectiveTools);
    const grantedBy = input.grantedBy?.trim() || "owner";

    sql.exec(
      `INSERT INTO tock_artifact_mcp_grants (id, artifact_id, server, tools_json, granted_by, granted_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(artifact_id, server) DO UPDATE SET
         tools_json = excluded.tools_json,
         granted_by = excluded.granted_by,
         granted_at = excluded.granted_at,
         revoked_at = NULL`,
      id,
      artifact.id,
      server,
      toolsJson,
      grantedBy,
      now,
    );

    const row = sql
      .exec(`SELECT * FROM tock_artifact_mcp_grants WHERE artifact_id = ? AND server = ?`, artifact.id, server)
      .toArray()[0]!;
    return { ok: true as const, grant: mapGrantRow(row) };
  });

  const revokeMcpGrant = Effect.fn("ArtifactMcpGrants.revoke")(function* (input: {
    readonly artifactId: string
    readonly server: string
    readonly tool?: string
  }) {
    ensureArtifactTablesOnce(sql);
    const server = input.server.trim();
    const row = sql
      .exec(
        `SELECT * FROM tock_artifact_mcp_grants WHERE artifact_id = ? AND server = ? AND revoked_at IS NULL`,
        input.artifactId,
        server,
      )
      .toArray()[0];
    if (!row) return { ok: true as const, revoked: false };

    const now = yield* Clock.currentTimeMillis;
    const existing = mapGrantRow(row);
    const targetTool = input.tool?.trim();
    if (targetTool && existing.tools !== null && !existing.tools.includes("*")) {
      const remaining = existing.tools.filter((t) => t !== targetTool);
      if (remaining.length > 0) {
        const nextJson = yield* encodeJson(remaining);
        sql.exec(
          `UPDATE tock_artifact_mcp_grants SET tools_json = ? WHERE artifact_id = ? AND server = ?`,
          nextJson,
          input.artifactId,
          server,
        );
        return { ok: true as const, revoked: true, remainingTools: remaining };
      }
    }

    sql.exec(
      `UPDATE tock_artifact_mcp_grants SET revoked_at = ? WHERE artifact_id = ? AND server = ?`,
      now,
      input.artifactId,
      server,
    );
    return { ok: true as const, revoked: true };
  });

  const listMcpGrants = Effect.fn("ArtifactMcpGrants.list")(
    (artifactId: string, includeRevoked = true) =>
      Effect.sync((): readonly ArtifactMcpGrantRecord[] => {
        ensureArtifactTablesOnce(sql);
        const rows = includeRevoked
          ? sql
              .exec(`SELECT * FROM tock_artifact_mcp_grants WHERE artifact_id = ? ORDER BY granted_at DESC`, artifactId)
              .toArray()
          : sql
              .exec(
                `SELECT * FROM tock_artifact_mcp_grants WHERE artifact_id = ? AND revoked_at IS NULL ORDER BY granted_at DESC`,
                artifactId,
              )
              .toArray();
        return rows.map(mapGrantRow);
      }),
  );

  return {
    approveMcpGrant,
    revokeMcpGrant,
    listMcpGrants,
  };
}
