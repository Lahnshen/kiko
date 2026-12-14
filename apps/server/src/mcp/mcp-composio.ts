import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { decodeJsonOr } from "../platform/Json.js";
import type { McpServerRecord } from "../types.js";
import {
  isComposioEndpoint,
  parseComposioManageResult,
  parseComposioSearchConnectionStatuses,
} from "./composio-parse.js";

export const COMPOSIO_CONNECTED_TOOLKITS_META_KEY = "composio_connected_toolkits";
const COMPOSIO_LAST_SYNC_META_KEY = "composio_last_sync_at";
const COMPOSIO_SYNC_TTL_MS = 10 * 60_000;
const COMPOSIO_MANAGE_DASHBOARD_URL = "https://connect.composio.dev";

const decodeToolkitList = decodeJsonOr(Schema.Array(Schema.String), []);

/** Which Composio toolkits the owner connected, kept in tock_meta and refreshed through the Composio MCP server. */
export function makeComposioToolkits<E>({
  sql,
  servers,
  callTool,
}: {
  readonly sql: SqlStorage;
  readonly servers: () => Iterable<McpServerRecord>;
  readonly callTool: (
    serverName: string,
    toolName: string,
    args?: Record<string, unknown>,
    opts?: { silent?: boolean },
  ) => Effect.Effect<unknown, E>;
}) {
  function findComposioServer(): McpServerRecord | undefined {
    return [...servers()].find((s) => s.enabled && isComposioEndpoint(s.url));
  }

  function connectedComposioToolkits(): string[] {
    if (!findComposioServer()) return [];
    const row = sql
      .exec<{ value: string }>(
        `SELECT value FROM tock_meta WHERE key = ?`,
        COMPOSIO_CONNECTED_TOOLKITS_META_KEY,
      )
      .toArray()[0];
    return decodeToolkitList(row?.value)
      .filter((v) => v.trim().length > 0)
      .map((v) => v.toLowerCase());
  }

  const listConnectedComposioToolkits = Effect.fn("Mcp.listConnectedComposioToolkits")(() =>
    Effect.sync(connectedComposioToolkits),
  );

  function setComposioToolkitConnected(slug: string, connected: boolean): void {
    const normalized = slug.trim().toLowerCase();
    if (!normalized) return;
    const current = new Set(connectedComposioToolkits());
    if (connected) current.add(normalized);
    else current.delete(normalized);
    sql.exec(
      `INSERT INTO tock_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      COMPOSIO_CONNECTED_TOOLKITS_META_KEY,
      JSON.stringify([...current].sort()),
    );
  }

  const manageComposioToolkit = Effect.fn("Mcp.manageComposioToolkit")(function* (
    slug: string,
    action: "status" | "connect" | "reconnect" | "disconnect" = "connect",
  ) {
    const normalized = slug.trim().toLowerCase();
    const server = findComposioServer();
    if (action === "disconnect") {
      setComposioToolkitConnected(normalized, false);
      return {
        hubConnected: Boolean(server),
        connected: false,
        status: "DISCONNECTED",
        accounts: [],
        manageUrl: COMPOSIO_MANAGE_DASHBOARD_URL,
        message: "Disconnected in Kiko. To revoke upstream OAuth tokens, open Composio Connect.",
      };
    }
    if (!server) {
      return {
        hubConnected: false,
        connected: false,
        status: "hub_disconnected",
        manageUrl: COMPOSIO_MANAGE_DASHBOARD_URL,
        message: "Connect Composio first to authorize individual apps.",
      };
    }

    if (action === "status") {
      const checked = yield* checkComposioToolkitReadOnly(server.name, normalized);
      if (checked !== null) {
        setComposioToolkitConnected(normalized, checked);
        return {
          hubConnected: true,
          connected: checked,
          status: checked ? "ACTIVE" : "NOT_CONNECTED",
          manageUrl: COMPOSIO_MANAGE_DASHBOARD_URL,
        };
      }
      const alreadyKnown = (yield* listConnectedComposioToolkits()).includes(normalized);
      return {
        hubConnected: true,
        connected: alreadyKnown,
        status: alreadyKnown ? "ACTIVE" : "NOT_CONNECTED",
        manageUrl: COMPOSIO_MANAGE_DASHBOARD_URL,
      };
    }

    const raw = yield* callTool(server.name, "COMPOSIO_MANAGE_CONNECTIONS", {
      toolkits: [normalized],
      reinitiate_all: action === "reconnect",
    });

    const parsed = parseComposioManageResult(raw, normalized);
    const connected = action !== "reconnect" && parsed.connected;
    if (parsed.recognized && action !== "reconnect") {
      setComposioToolkitConnected(normalized, connected);
    }

    return {
      hubConnected: true,
      connected,
      status: parsed.status,
      manageUrl: COMPOSIO_MANAGE_DASHBOARD_URL,
      ...(parsed.redirectUrl ? { redirectUrl: parsed.redirectUrl } : {}),
      ...(parsed.accountId ? { accountId: parsed.accountId } : {}),
      ...(parsed.accounts.length > 0 ? { accounts: parsed.accounts } : {}),
      ...(parsed.message ? { message: parsed.message } : {}),
    };
  });

  const checkComposioToolkitReadOnly = Effect.fnUntraced(function* (
    serverName: string,
    slug: string,
  ) {
    return yield* Effect.gen(function* () {
      const raw = yield* callTool(
        serverName,
        "COMPOSIO_SEARCH_TOOLS",
        { queries: [{ use_case: `list actions in ${slug}` }] },
        { silent: true },
      );
      const statuses = parseComposioSearchConnectionStatuses(raw);
      for (const [k, active] of statuses.entries()) setComposioToolkitConnected(k, active);
      return statuses.get(slug) ?? null;
    }).pipe(Effect.catchCause(() => Effect.succeed(null)));
  });

  const syncComposioConnectedToolkits = Effect.fn("Mcp.syncComposioConnectedToolkits")(function* (
    candidateSlugs: readonly string[],
  ) {
    const server = findComposioServer();
    if (!server) return [];
    const lastSyncRow = sql
      .exec<{ value: string }>(
        `SELECT value FROM tock_meta WHERE key = ?`,
        COMPOSIO_LAST_SYNC_META_KEY,
      )
      .toArray()[0];
    const lastSync = lastSyncRow?.value ? Number(lastSyncRow.value) : 0;
    const now = yield* Clock.currentTimeMillis;
    if (Number.isFinite(lastSync) && now - lastSync < COMPOSIO_SYNC_TTL_MS) {
      return yield* listConnectedComposioToolkits();
    }
    const top = candidateSlugs
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s && s !== "composio")
      .slice(0, 12);
    if (top.length === 0) return yield* listConnectedComposioToolkits();
    yield* Effect.gen(function* () {
      const raw = yield* callTool(
        server.name,
        "COMPOSIO_SEARCH_TOOLS",
        { queries: top.map((slug) => ({ use_case: `use ${slug}` })) },
        { silent: true },
      );
      const statuses = parseComposioSearchConnectionStatuses(raw);
      for (const [k, active] of statuses.entries()) setComposioToolkitConnected(k, active);
      sql.exec(
        `INSERT INTO tock_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        COMPOSIO_LAST_SYNC_META_KEY,
        String(yield* Clock.currentTimeMillis),
      );
    }).pipe(
      // Non-fatal: keep the tracked set, and back off two minutes so a broken hub is not retried on every call.
      Effect.catchCause(() =>
        Effect.sync(() =>
          sql.exec(
            `INSERT INTO tock_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
            COMPOSIO_LAST_SYNC_META_KEY,
            String(now - COMPOSIO_SYNC_TTL_MS + 120_000),
          ),
        ),
      ),
    );
    return yield* listConnectedComposioToolkits();
  });

  return { listConnectedComposioToolkits, manageComposioToolkit, syncComposioConnectedToolkits };
}
