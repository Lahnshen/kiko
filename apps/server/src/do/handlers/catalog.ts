import { BUILTIN_RPC_HANDLER_TO_PACKAGE } from "@kiko/protocol/packages/builtins";
import * as Effect from "effect/Effect";
import { Catalog } from "../../mcp/Catalog.js";
import { Plugins } from "../../mcp/Plugins.js";
import { asRpcFailure } from "./failure.js";
import { requireInBoxEnabled } from "./inbox-gate.js";
import type { Payload } from "./types.js";

const CATALOG_PACKAGE = BUILTIN_RPC_HANDLER_TO_PACKAGE.catalog ?? "@tock/mcp";

export const catalogHandlers = {
  "catalog.sources.list": Effect.fn("Rpc.catalog.sources.list")(function* (
    _payload: Payload<"catalog.sources.list">,
  ) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const catalog = yield* Catalog;
    return yield* catalog.listSources();
  }),
  "catalog.sources.add": Effect.fn("Rpc.catalog.sources.add")(function* (
    payload: Payload<"catalog.sources.add">,
  ) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const catalog = yield* Catalog;
    return yield* catalog
      .addSource({ kind: payload.kind, label: payload.label, url: payload.url })
      .pipe(asRpcFailure);
  }),
  "catalog.sources.toggle": Effect.fn("Rpc.catalog.sources.toggle")(function* (
    payload: Payload<"catalog.sources.toggle">,
  ) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const catalog = yield* Catalog;
    return yield* catalog
      .toggleSource(payload.id, { enabled: payload.enabled, autoSync: payload.autoSync })
      .pipe(asRpcFailure);
  }),
  "catalog.sources.remove": Effect.fn("Rpc.catalog.sources.remove")(function* (
    payload: Payload<"catalog.sources.remove">,
  ) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const catalog = yield* Catalog;
    const deleted = yield* catalog.removeSource(payload.id, payload.uninstallPlugins !== false);
    return { deleted };
  }),
  "catalog.explore": Effect.fn("Rpc.catalog.explore")(function* (
    payload: Payload<"catalog.explore">,
  ) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const catalog = yield* Catalog;
    return yield* catalog
      .explore({
        query: payload.query,
        kind: payload.kind,
        category: payload.category,
        forceRefresh: payload.forceRefresh,
      })
      .pipe(asRpcFailure);
  }),
  "catalog.refresh": Effect.fn("Rpc.catalog.refresh")(function* (
    payload: Payload<"catalog.refresh">,
  ) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const catalog = yield* Catalog;
    return yield* catalog.refresh(payload.sourceId).pipe(asRpcFailure);
  }),
  "catalog.tools": Effect.fn("Rpc.catalog.tools")(function* (payload: Payload<"catalog.tools">) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const catalog = yield* Catalog;
    return {
      tools: yield* catalog.fetchItemTools(payload.itemId).pipe(asRpcFailure),
    };
  }),
  "catalog.inspectPlugin": Effect.fn("Rpc.catalog.inspectPlugin")(function* (
    payload: Payload<"catalog.inspectPlugin">,
  ) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const plugins = yield* Plugins;
    return yield* plugins
      .inspectRemote({ slug: payload.slug, repoUrl: payload.repoUrl })
      .pipe(asRpcFailure);
  }),
  "catalog.readRepoFile": Effect.fn("Rpc.catalog.readRepoFile")(function* (
    payload: Payload<"catalog.readRepoFile">,
  ) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const plugins = yield* Plugins;
    return yield* plugins
      .readRemoteFile(payload.repoUrl, payload.path)
      .pipe(asRpcFailure);
  }),
};

export const pluginHandlers = {
  "plugin.list": Effect.fn("Rpc.plugin.list")(function* (_payload: Payload<"plugin.list">) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const plugins = yield* Plugins;
    return yield* plugins.list();
  }),
  "plugin.install": Effect.fn("Rpc.plugin.install")(function* (payload: Payload<"plugin.install">) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const plugins = yield* Plugins;
    return yield* plugins
      .install({ slug: payload.slug, repoUrl: payload.repoUrl, sourceId: payload.sourceId })
      .pipe(asRpcFailure);
  }),
  "plugin.toggle": Effect.fn("Rpc.plugin.toggle")(function* (payload: Payload<"plugin.toggle">) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const plugins = yield* Plugins;
    return yield* plugins.toggle(payload.slug, payload.enabled).pipe(asRpcFailure);
  }),
  "plugin.uninstall": Effect.fn("Rpc.plugin.uninstall")(function* (
    payload: Payload<"plugin.uninstall">,
  ) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const plugins = yield* Plugins;
    return { deleted: yield* plugins.uninstall(payload.slug) };
  }),
  "plugin.refresh": Effect.fn("Rpc.plugin.refresh")(function* (payload: Payload<"plugin.refresh">) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const plugins = yield* Plugins;
    return yield* plugins.refresh(payload.slug).pipe(asRpcFailure);
  }),
  "plugin.readFile": Effect.fn("Rpc.plugin.readFile")(function* (
    payload: Payload<"plugin.readFile">,
  ) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const plugins = yield* Plugins;
    return yield* plugins.readFile(payload.slug, payload.path).pipe(asRpcFailure);
  }),
  "plugin.upload": Effect.fn("Rpc.plugin.upload")(function* (payload: Payload<"plugin.upload">) {
    yield* requireInBoxEnabled(CATALOG_PACKAGE);
    const plugins = yield* Plugins;
    return yield* plugins
      .uploadArchive(payload.filename, payload.contentBase64)
      .pipe(asRpcFailure);
  }),
};
