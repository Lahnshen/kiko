import { BUILTIN_RPC_HANDLER_TO_PACKAGE } from "@kiko/protocol/packages/builtins";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Catalog } from "../../mcp/Catalog.js";
import { Mcp } from "../../mcp/Mcp.js";
import { McpServerError } from "../../mcp/mcp-errors.js";
import { mcpServerView } from "../../mcp/policy.js";
import { DomainEvents } from "../../platform/DomainEvents.js";
import { decodeJsonOr } from "../../platform/Json.js";
import { asRpcFailure } from "./failure.js";
import { requireInBoxEnabled } from "./inbox-gate.js";
import type { Payload } from "./types.js";

const MCP_PACKAGE = BUILTIN_RPC_HANDLER_TO_PACKAGE.mcp ?? "@tock/mcp";

export const mcpHandlers = {
  "mcp.list": Effect.fn("Rpc.mcp.list")(function* (_payload: Payload<"mcp.list">) {
    yield* requireInBoxEnabled(MCP_PACKAGE);
    const mcp = yield* Mcp;
    return yield* mcp.listServerViews();
  }),
  "mcp.test": Effect.fn("Rpc.mcp.test")(function* (payload: Payload<"mcp.test">) {
    yield* requireInBoxEnabled(MCP_PACKAGE);
    const mcp = yield* Mcp;
    const events = yield* DomainEvents;
    const view = mcpServerView(
      yield* mcp.checkServer(payload.idOrName).pipe(asRpcFailure),
    );
    yield* events.announce("domain.changed", { domain: "mcp", action: "refresh", id: view.name });
    return view;
  }),
  "mcp.enable": Effect.fn("Rpc.mcp.enable")(function* (payload: Payload<"mcp.enable">) {
    yield* requireInBoxEnabled(MCP_PACKAGE);
    const mcp = yield* Mcp;
    const events = yield* DomainEvents;
    const view = mcpServerView(
      yield* mcp.setEnabled(payload.idOrName, payload.enabled).pipe(asRpcFailure),
    );
    yield* events.announce("domain.changed", { domain: "mcp", action: "upsert", id: view.name });
    return view;
  }),
  "mcp.delete": Effect.fn("Rpc.mcp.delete")(function* (payload: Payload<"mcp.delete">) {
    yield* requireInBoxEnabled(MCP_PACKAGE);
    const mcp = yield* Mcp;
    const events = yield* DomainEvents;
    const deleted = yield* mcp.deleteServer(payload.idOrName);
    if (deleted)
      yield* events.announce("domain.changed", {
        domain: "mcp",
        action: "delete",
        id: payload.idOrName,
      });
    return { deleted };
  }),
  "mcp.upsert": Effect.fn("Rpc.mcp.upsert")(function* (payload: Payload<"mcp.upsert">) {
    yield* requireInBoxEnabled(MCP_PACKAGE);
    const mcp = yield* Mcp;
    const events = yield* DomainEvents;
    const previous = payload.verify
      ? (yield* mcp.listServers()).find((s) => s.name === payload.name)
      : undefined;
    const saved = yield* mcp
      .upsertServer(payload.name, payload.url, payload.headers, payload.authMode, {
        allowTools: payload.allowTools,
        denyTools: payload.denyTools,
      })
      .pipe(asRpcFailure);
    if (payload.verify) {
      const rollback = () =>
        previous
          ? mcp
              .upsertServer(
                previous.name,
                previous.url,
                decodeJsonOr(Schema.Record(Schema.String, Schema.String), {})(previous.headersJson),
                previous.authMode,
                {
                  allowTools: previous.allowTools,
                  denyTools: previous.denyTools,
                },
              )
              .pipe(Effect.ignore)
          : mcp.deleteServer(saved.id).pipe(Effect.ignore);
      const checked = yield* mcp.checkServer(saved.id).pipe(
        Effect.tapError(rollback),
        asRpcFailure,
      );
      if (checked.lastError) {
        yield* rollback();
        const cleanedDetail = checked.lastError
          .replace(/^mcp_[^:]+:\s*/i, "")
          .trim();
        return yield* Effect.fail(
          new McpServerError({
            code: "connect_failed",
            server: saved.name,
            detail: cleanedDetail || checked.lastError,
          }),
        ).pipe(asRpcFailure);
      }
      const view = mcpServerView(checked, { state: "connected" });
      yield* events.announce("domain.changed", { domain: "mcp", action: "upsert", id: view.name });
      return view;
    }
    const view = mcpServerView(saved);
    yield* events.announce("domain.changed", { domain: "mcp", action: "upsert", id: view.name });
    return view;
  }),
  "mcp.connectOAuth": Effect.fn("Rpc.mcp.connectOAuth")(function* (
    payload: Payload<"mcp.connectOAuth">,
  ) {
    yield* requireInBoxEnabled(MCP_PACKAGE);
    const mcp = yield* Mcp;
    const events = yield* DomainEvents;
    const res = yield* mcp
      .connectOAuth(payload.name, payload.url, payload.callbackHost)
      .pipe(asRpcFailure);
    yield* events.announce("domain.changed", { domain: "mcp", action: "upsert", id: payload.name });
    return res;
  }),
  "mcp.freshSignIn": Effect.fn("Rpc.mcp.freshSignIn")(function* (
    payload: Payload<"mcp.freshSignIn">,
  ) {
    yield* requireInBoxEnabled(MCP_PACKAGE);
    const mcp = yield* Mcp;
    const events = yield* DomainEvents;
    const res = yield* mcp
      .freshSignIn(payload.idOrName, payload.callbackHost)
      .pipe(asRpcFailure);
    yield* events.announce("domain.changed", {
      domain: "mcp",
      action: "refresh",
      id: payload.idOrName,
    });
    return res;
  }),
  "mcp.reconnect": Effect.fn("Rpc.mcp.reconnect")(function* (payload: Payload<"mcp.reconnect">) {
    yield* requireInBoxEnabled(MCP_PACKAGE);
    const mcp = yield* Mcp;
    const events = yield* DomainEvents;
    const res = yield* mcp
      .reconnect(payload.idOrName, payload.callbackHost)
      .pipe(asRpcFailure);
    yield* events.announce("domain.changed", {
      domain: "mcp",
      action: "refresh",
      id: payload.idOrName,
    });
    return res;
  }),
  "mcp.tools": Effect.fn("Rpc.mcp.tools")(function* (payload: Payload<"mcp.tools">) {
    yield* requireInBoxEnabled(MCP_PACKAGE);
    const mcp = yield* Mcp;
    return {
      tools: yield* mcp
        .discoverTools(payload.serverName, payload.force ?? false)
        .pipe(asRpcFailure),
    };
  }),
  "mcp.composioToolkit": Effect.fn("Rpc.mcp.composioToolkit")(function* (
    payload: Payload<"mcp.composioToolkit">,
  ) {
    yield* requireInBoxEnabled(MCP_PACKAGE);
    const mcp = yield* Mcp;
    const events = yield* DomainEvents;
    const res = yield* mcp
      .manageComposioToolkit(payload.slug, payload.action ?? "connect")
      .pipe(asRpcFailure);
    yield* events.announce("domain.changed", { domain: "catalog", action: "refresh" });
    return res;
  }),
  "mcp.registrySearch": Effect.fn("Rpc.mcp.registrySearch")(function* (
    payload: Payload<"mcp.registrySearch">,
  ) {
    yield* requireInBoxEnabled(MCP_PACKAGE);
    const catalog = yield* Catalog;
    return yield* catalog
      .searchRegistry(payload.query, payload.cursor)
      .pipe(asRpcFailure);
  }),
};
