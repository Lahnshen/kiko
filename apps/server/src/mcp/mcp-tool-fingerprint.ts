import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { decodeJsonOr } from "../platform/Json.js";
import type { SecretRefused } from "../storage/Vault.js";
import type { McpServerRecord } from "../types.js";
import type { McpFailure } from "./mcp-errors.js";
import {
  isToolAllowed,
  type McpToolDef,
  type McpToolPolicy,
  type McpToolSummary,
} from "./policy.js";
import { makeToolIndex, type McpToolIndex } from "./tool-index.js";

const decodeToolSchema = decodeJsonOr(Schema.Record(Schema.String, Schema.Unknown), {});

/** JSON with object keys sorted recursively, so semantically identical tool schemas fingerprint the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

/** Deterministic, order-independent fingerprint of the normalized tool catalog. */
export function toolCatalogFingerprint(
  tools: ReadonlyArray<Pick<McpToolDef, "name" | "description" | "inputSchema" | "readOnly">>,
): string {
  const entries = tools
    .map((tool) =>
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        schema: canonicalJson(tool.inputSchema),
        readOnly: tool.readOnly,
      }),
    )
    .sort();
  return hashString(`[${entries.join(",")}]`);
}

/** cyrb53-style 64-bit string hash (two 32-bit lanes), deterministic across isolates. */
export function hashString(text: string): string {
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}`;
}

export interface McpToolingContract {
  readonly indexTools: (
    serverName: string,
    rawTools: readonly McpToolDef[],
  ) => Effect.Effect<McpToolDef[], McpFailure>;
  readonly countIndexedTools: (serverName?: string) => Effect.Effect<number>;
  readonly listIndexedTools: (serverName: string) => Effect.Effect<McpToolDef[]>;
  readonly searchTools: (
    query: string,
    opts?: { serverName?: string; limit?: number },
  ) => Effect.Effect<{ matches: McpToolSummary[]; tools: McpToolDef[] }>;
  readonly indexMcpTools: (
    serverName: string,
    tools: ReadonlyArray<{
      name: string;
      description: string;
      inputSchemaJson: string;
      readOnly: boolean;
    }>,
  ) => Effect.Effect<{ indexed: string[] }, McpFailure>;
  readonly searchMcpTools: (
    query: string,
    opts?: { serverName?: string; limit?: number },
  ) => Effect.Effect<{
    matches: McpToolSummary[];
    tools: Array<{
      serverName: string;
      name: string;
      description: string;
      inputSchemaJson: string;
      readOnly: boolean;
    }>;
  }>;
  readonly discoverTools: (
    serverName: string,
    force?: boolean,
  ) => Effect.Effect<McpToolDef[], McpFailure>;
  readonly isToolReadOnly: (
    serverName: string,
    toolName: string,
  ) => Effect.Effect<boolean, McpFailure>;
  readonly callTool: (
    serverName: string,
    toolName: string,
    args?: Record<string, unknown>,
    opts?: { silent?: boolean },
  ) => Effect.Effect<unknown, Exclude<McpFailure, SecretRefused>>;
  readonly listConnectedComposioToolkits: () => Effect.Effect<string[]>;
  readonly manageComposioToolkit: (
    slug: string,
    action?: "status" | "connect" | "reconnect" | "disconnect",
  ) => Effect.Effect<
    {
      hubConnected: boolean;
      connected: boolean;
      status: string;
      redirectUrl?: string;
      accountId?: string;
      accounts?: Array<{ id: string; label?: string; status?: string }>;
      manageUrl?: string;
      message?: string;
    },
    McpFailure
  >;
  readonly syncComposioConnectedToolkits: (
    candidateSlugs: readonly string[],
  ) => Effect.Effect<string[], McpFailure>;
}

/**
 * Tool index wrapper: skips the DELETE + 2×INSERTs per tool when the normalized catalog is
 * unchanged. `lastIndexedHashByServer` makes same-instance reindexing free; a cold instance
 * compares against the stored rows once before deciding to rewrite.
 */
export function makeToolCatalogIndex(sql: SqlStorage): {
  readonly index: McpToolIndex;
  readonly catalogUnchanged: (serverName: string, hash: string) => boolean;
  readonly rememberCatalogHash: (serverName: string, hash: string) => void;
} {
  const rawIndex = makeToolIndex(sql);
  const lastIndexedHashByServer = new Map<string, string>();

  function storedToolCatalogHash(serverName: string): string {
    const rows = sql
      .exec<{
        tool_name: string;
        description: string;
        input_schema_json: string;
        read_only: number;
      }>(
        `SELECT tool_name, description, input_schema_json, read_only
         FROM tock_mcp_tools
         WHERE server_name = ?`,
        serverName,
      )
      .toArray();
    return toolCatalogFingerprint(
      rows.map((row) => ({
        name: String(row.tool_name),
        description: String(row.description ?? ""),
        inputSchema: decodeToolSchema(row.input_schema_json),
        readOnly: Number(row.read_only) === 1,
      })),
    );
  }

  function catalogUnchanged(serverName: string, hash: string): boolean {
    const known = lastIndexedHashByServer.get(serverName);
    return known === hash || (known === undefined && storedToolCatalogHash(serverName) === hash);
  }

  function rememberCatalogHash(serverName: string, hash: string): void {
    lastIndexedHashByServer.set(serverName, hash);
  }

  const index: McpToolIndex = {
    ...rawIndex,
    clear(serverName: string): void {
      rawIndex.clear(serverName);
      lastIndexedHashByServer.delete(serverName);
    },
    pruneDisallowed(serverName: string, policy: McpToolPolicy): number | null {
      const kept = rawIndex.pruneDisallowed(serverName, policy);
      lastIndexedHashByServer.delete(serverName);
      return kept;
    },
    replace(
      serverName: string,
      policy: McpToolPolicy,
      rawTools: readonly McpToolDef[],
      now: number,
    ): McpToolDef[] {
      const filtered = rawTools
        .filter((t) => isToolAllowed(t.name, policy))
        .map((t) => ({ ...t, serverName }));
      const hash = toolCatalogFingerprint(filtered);
      if (catalogUnchanged(serverName, hash)) {
        rememberCatalogHash(serverName, hash);
        return filtered;
      }
      const written = rawIndex.replace(serverName, policy, rawTools, now);
      rememberCatalogHash(serverName, hash);
      return written;
    },
  };

  return { index, catalogUnchanged, rememberCatalogHash };
}

export function makeIndexMcpTools({
  getServer,
  toolCache,
  rawIndexMcpTools,
  catalogUnchanged,
  rememberCatalogHash,
}: {
  readonly getServer: (name: string) => McpServerRecord | undefined;
  readonly toolCache: Map<string, McpToolDef[]>;
  readonly rawIndexMcpTools: (
    serverName: string,
    tools: ReadonlyArray<{
      name: string;
      description: string;
      inputSchemaJson: string;
      readOnly: boolean;
    }>,
  ) => Effect.Effect<{ indexed: string[] }, McpFailure>;
  readonly catalogUnchanged: (serverName: string, hash: string) => boolean;
  readonly rememberCatalogHash: (serverName: string, hash: string) => void;
}) {
  return Effect.fn("Mcp.indexMcpTools")(function* (
    serverName: string,
    tools: ReadonlyArray<{
      name: string;
      description: string;
      inputSchemaJson: string;
      readOnly: boolean;
    }>,
  ) {
    const server = getServer(serverName);
    if (server) {
      const defs: McpToolDef[] = tools.map((t) => ({
        serverName,
        name: t.name,
        description: t.description,
        inputSchema: decodeToolSchema(t.inputSchemaJson || "{}"),
        readOnly: t.readOnly,
      }));
      const filtered = defs
        .filter((t) => isToolAllowed(t.name, server))
        .map((t) => ({ ...t, serverName }));
      const hash = toolCatalogFingerprint(filtered);
      if (catalogUnchanged(serverName, hash)) {
        rememberCatalogHash(serverName, hash);
        toolCache.set(serverName, filtered);
        return { indexed: filtered.map((t) => t.name) };
      }
    }
    return yield* rawIndexMcpTools(serverName, tools);
  });
}
