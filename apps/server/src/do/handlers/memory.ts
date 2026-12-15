import { RpcFailure } from "@kiko/protocol";
import { BUILTIN_RPC_HANDLER_TO_PACKAGE } from "@kiko/protocol/packages/builtins";
import * as Effect from "effect/Effect";
import { Mcp } from "../../mcp/Mcp.js";
import { Memory } from "../../memory/Memory.js";
import { Notes } from "../../memory/Notes.js";
import { DomainEvents } from "../../platform/DomainEvents.js";
import { Vault } from "../../storage/Vault.js";
import { asRpcFailure } from "./failure.js";
import { requireInBoxEnabled, scopeFromChannel } from "./inbox-gate.js";
import type { Payload } from "./types.js";

const MEMORY_PACKAGE = BUILTIN_RPC_HANDLER_TO_PACKAGE.memory ?? "@tock/memory";

export const memoryHandlers = {
  "memory.topics": Effect.fn("Rpc.memory.topics")(function* (payload: Payload<"memory.topics">) {
    yield* requireInBoxEnabled(MEMORY_PACKAGE, scopeFromChannel(payload.channelId));
    const memory = yield* Memory;
    return { topics: yield* memory.listTopics(payload.channelId) };
  }),
  "memory.deleteTopic": Effect.fn("Rpc.memory.deleteTopic")(function* (
    payload: Payload<"memory.deleteTopic">,
  ) {
    yield* requireInBoxEnabled(MEMORY_PACKAGE, scopeFromChannel(payload.channelId));
    const memory = yield* Memory;
    const events = yield* DomainEvents;
    const deleted = yield* memory.deleteTopic(payload.topic, payload.channelId);
    if (deleted) yield* events.announce("domain.changed", { domain: "memory", action: "delete", id: payload.topic });
    return { deleted };
  }),
  "memory.reset": Effect.fn("Rpc.memory.reset")(function* (payload: Payload<"memory.reset">) {
    yield* requireInBoxEnabled(MEMORY_PACKAGE, scopeFromChannel(payload.channelId));
    const memory = yield* Memory;
    const events = yield* DomainEvents;
    const res = yield* memory.reset(payload.channelId ?? null);
    yield* events.announce("domain.changed", { domain: "memory", action: "reset" });
    return res;
  }),
  "memory.get": Effect.fn("Rpc.memory.get")(function* (payload: Payload<"memory.get">) {
    yield* requireInBoxEnabled(MEMORY_PACKAGE, scopeFromChannel(payload.channelId));
    const memory = yield* Memory;
    return {
      core: yield* memory.getCore(),
      ...(payload.channelId ? { channel: yield* memory.getChannelMemory(payload.channelId) } : {}),
      recent: yield* memory.recent(10, payload.channelId),
    };
  }),
  "memory.search": Effect.fn("Rpc.memory.search")(function* (payload: Payload<"memory.search">) {
    yield* requireInBoxEnabled(MEMORY_PACKAGE, scopeFromChannel(payload.channelId));
    const memory = yield* Memory;
    return yield* memory
      .searchHybrid(payload.query, payload.limit ?? 8, payload.channelId)
      .pipe(asRpcFailure);
  }),
};

export const notesHandlers = {
  "notes.list": Effect.fn("Rpc.notes.list")(function* (_payload: Payload<"notes.list">) {
    yield* requireInBoxEnabled(MEMORY_PACKAGE);
    const notes = yield* Notes;
    return yield* notes.list();
  }),
  "notes.put": Effect.fn("Rpc.notes.put")(function* (payload: Payload<"notes.put">) {
    yield* requireInBoxEnabled(MEMORY_PACKAGE);
    const notes = yield* Notes;
    const events = yield* DomainEvents;
    const changed = yield* notes.put(payload.notes);
    if (changed.length) yield* events.announce("notes.sync", { put: changed });
    return { changed: changed.length };
  }),
  "notes.read": Effect.fn("Rpc.notes.read")(function* (payload: Payload<"notes.read">) {
    yield* requireInBoxEnabled(MEMORY_PACKAGE, scopeFromChannel(payload.chat));
    const notes = yield* Notes;
    const events = yield* DomainEvents;
    yield* notes.read(payload);
    yield* events.announce("notes.sync", {
      read: { chat: payload.chat ?? null, all: payload.all === true },
    });
    return { ok: true };
  }),
  "notes.drop": Effect.fn("Rpc.notes.drop")(function* (payload: Payload<"notes.drop">) {
    yield* requireInBoxEnabled(MEMORY_PACKAGE);
    const notes = yield* Notes;
    const events = yield* DomainEvents;
    yield* notes.drop(payload.ids);
    yield* events.announce("notes.sync", { drop: payload.ids });
    return { ok: true };
  }),
};

/** Vault methods never show or touch provider keys (scope `llm`); a changed secret drops the MCP connections that used it. */
export const vaultHandlers = {
  "vault.list": Effect.fn("Rpc.vault.list")(function* (_payload: Payload<"vault.list">) {
    yield* requireInBoxEnabled(MEMORY_PACKAGE);
    const vault = yield* Vault;
    return (yield* vault.listMeta()).filter((meta) => meta.scopes !== "llm");
  }),
  "vault.set": Effect.fn("Rpc.vault.set")(function* (payload: Payload<"vault.set">) {
    yield* requireInBoxEnabled(MEMORY_PACKAGE);
    const vault = yield* Vault;
    const mcp = yield* Mcp;
    const events = yield* DomainEvents;
    if (payload.scopes === "llm") {
      return yield* new RpcFailure({
        code: "request_failed",
        message: "reserved_scope:llm",
      });
    }
    if (
      (yield* vault.listMeta()).some((meta) => meta.name === payload.name && meta.scopes === "llm")
    ) {
      return yield* new RpcFailure({
        code: "request_failed",
        message: `secret_exists:${payload.name}`,
      });
    }
    yield* vault
      .set(payload.name, payload.value, payload.description, payload.scopes, payload.origin)
      .pipe(asRpcFailure);
    yield* mcp.invalidateSecret(payload.name);
    yield* events.announce("domain.changed", { domain: "vault", action: "set", id: payload.name });
    return { name: payload.name, saved: true };
  }),
  "vault.update": Effect.fn("Rpc.vault.update")(function* (payload: Payload<"vault.update">) {
    yield* requireInBoxEnabled(MEMORY_PACKAGE);
    const vault = yield* Vault;
    const mcp = yield* Mcp;
    const events = yield* DomainEvents;
    const metas = yield* vault.listMeta();
    if (
      metas.some(
        (meta) =>
          meta.scopes === "llm" && (meta.name === payload.name || (payload.rename && meta.name === payload.rename)),
      )
    ) {
      return yield* new RpcFailure({
        code: "request_failed",
        message: `reserved_scope:llm:${payload.name}`,
      });
    }
    yield* vault
      .update(payload.name, {
        rename: payload.rename,
        value: payload.value,
        description: payload.description,
        origin: payload.origin,
      })
      .pipe(asRpcFailure);
    yield* mcp.invalidateSecret(payload.name);
    if (payload.rename)
      yield* mcp.invalidateSecret(payload.rename);
    yield* events.announce("domain.changed", {
      domain: "vault",
      action: "update",
      id: payload.rename ?? payload.name,
    });
    return { name: payload.rename ?? payload.name, saved: true };
  }),
  "vault.delete": Effect.fn("Rpc.vault.delete")(function* (payload: Payload<"vault.delete">) {
    yield* requireInBoxEnabled(MEMORY_PACKAGE);
    const vault = yield* Vault;
    const mcp = yield* Mcp;
    const events = yield* DomainEvents;
    if (
      (yield* vault.listMeta()).some((meta) => meta.name === payload.name && meta.scopes === "llm")
    ) {
      return yield* new RpcFailure({
        code: "request_failed",
        message: `reserved_scope:llm:${payload.name}`,
      });
    }
    const deleted = yield* vault.delete(payload.name);
    if (deleted) {
      yield* mcp.invalidateSecret(payload.name);
      yield* events.announce("domain.changed", { domain: "vault", action: "delete", id: payload.name });
    }
    return { deleted };
  }),
};
