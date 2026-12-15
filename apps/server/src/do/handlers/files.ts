import { MAIN_THREAD_ID, type WorkspaceSearchHit } from "@kiko/protocol";
import type { PackageScope } from "@kiko/protocol/packages";
import { BUILTIN_RPC_HANDLER_TO_PACKAGE } from "@kiko/protocol/packages/builtins";
import { ROOT_SESSION } from "agents/harness/pi";
import * as Effect from "effect/Effect";
import { isThreadId, Threads } from "../../channels/Threads.js";
import { Files } from "../../files/Files.js";
import { Workspace } from "../../files/Workspace.js";
import {
  channelIdFromWorkspacePath,
  folderFromWorkspacePath,
  normalizeWorkspacePath,
} from "../../files/workspace-tree.js";
import { DomainEvents } from "../../platform/DomainEvents.js";
import { asRpcFailure, toRpcFailure } from "./failure.js";
import { requireInBoxEnabled, scopeFromChannel, scopeFromSession } from "./inbox-gate.js";
import type { Payload } from "./types.js";

const FILES_PACKAGE = BUILTIN_RPC_HANDLER_TO_PACKAGE.files ?? "@tock/files";

const workspaceScope = (raw?: string): PackageScope => {
  if (!raw) return "global";
  try {
    return scopeFromChannel(channelIdFromWorkspacePath(normalizeWorkspacePath(raw)));
  } catch {
    return "global";
  }
};

const normalized = (path: string) =>
  Effect.try({ try: () => normalizeWorkspacePath(path), catch: toRpcFailure });

/** Tells every client which workspace path changed, so open file views refresh. */
const announceUpdated = Effect.fn("Rpc.workspace.announce")(function* (
  path: string,
  action: "write" | "move" | "delete",
  extra?: { readonly toPath: string },
) {
  const events = yield* DomainEvents;
  const channelId =
    channelIdFromWorkspacePath(extra?.toPath ?? path) ?? channelIdFromWorkspacePath(path);
  yield* events.announce("workspace.updated", { path, ...extra, action, channelId });
});

/** A stored file's session as the thread the client knows it by. */
const threadOf = Effect.fn("Rpc.file.threadOf")(function* (sessionId: string | null | undefined) {
  if (!sessionId) return null;
  if (isThreadId(sessionId)) return sessionId;
  const threads = yield* Threads;
  return (
    (yield* threads.threadOfSession(sessionId)) ??
    (sessionId === ROOT_SESSION ? MAIN_THREAD_ID : sessionId)
  );
});

export const fileHandlers = {
  "file.list": Effect.fn("Rpc.file.list")(function* (payload: Payload<"file.list">) {
    yield* requireInBoxEnabled(FILES_PACKAGE, yield* scopeFromSession(payload.sessionId));
    const files = yield* Files;
    const threads = yield* Threads;
    const requested = payload.sessionId;
    const sessionId =
      requested !== undefined && isThreadId(requested)
        ? yield* threads.session(requested)
        : requested;
    // A thread the server has not bound yet (the client minted its id) holds no files.
    if (requested !== undefined && sessionId === undefined) return [];
    const listed = yield* files.list(sessionId);
    return yield* Effect.forEach(listed, (file) =>
      Effect.map(threadOf(file.sessionId), (thread) => ({ ...file, sessionId: thread })),
    );
  }),
  "file.delete": Effect.fn("Rpc.file.delete")(function* (payload: Payload<"file.delete">) {
    yield* requireInBoxEnabled(FILES_PACKAGE);
    const files = yield* Files;
    const events = yield* DomainEvents;
    const deleted = yield* files.delete(payload.fileId);
    if (deleted) yield* events.announce("domain.changed", { domain: "files", action: "delete", id: payload.fileId });
    return { deleted };
  }),
};

export const workspaceHandlers = {
  "workspace.list": Effect.fn("Rpc.workspace.list")(function* (payload: Payload<"workspace.list">) {
    yield* requireInBoxEnabled(FILES_PACKAGE, workspaceScope(payload.prefix));
    const workspace = yield* Workspace;
    const opts =
      payload.includeScratch !== undefined ? { includeScratch: payload.includeScratch } : undefined;
    return {
      files: yield* workspace.list(payload.prefix, opts).pipe(asRpcFailure),
      folders: yield* workspace
        .listFolders(payload.prefix, opts)
        .pipe(asRpcFailure),
    };
  }),
  "workspace.read": Effect.fn("Rpc.workspace.read")(function* (payload: Payload<"workspace.read">) {
    yield* requireInBoxEnabled(FILES_PACKAGE, workspaceScope(payload.path));
    const workspace = yield* Workspace;
    const norm = yield* normalized(payload.path);
    const entry = yield* workspace.readEntry(norm).pipe(asRpcFailure);
    if (!entry) {
      return {
        path: norm,
        content: null,
        size: 0,
        updatedAt: 0,
        ...(payload.includeHistory ? { revisions: [] } : {}),
      };
    }
    return {
      ...entry,
      ...(payload.includeHistory
        ? { revisions: yield* workspace.history(entry.path).pipe(asRpcFailure) }
        : {}),
    };
  }),
  "workspace.write": Effect.fn("Rpc.workspace.write")(function* (
    payload: Payload<"workspace.write">,
  ) {
    yield* requireInBoxEnabled(FILES_PACKAGE, workspaceScope(payload.path));
    const workspace = yield* Workspace;
    const written = yield* workspace
      .write(payload.path, payload.content)
      .pipe(asRpcFailure);
    yield* announceUpdated(written.path, "write");
    return written;
  }),
  "workspace.move": Effect.fn("Rpc.workspace.move")(function* (payload: Payload<"workspace.move">) {
    const fromScope = workspaceScope(payload.fromPath);
    const toScope = workspaceScope(payload.toPath);
    yield* requireInBoxEnabled(FILES_PACKAGE, fromScope);
    if (toScope !== fromScope) yield* requireInBoxEnabled(FILES_PACKAGE, toScope);
    const workspace = yield* Workspace;
    const moved = yield* workspace
      .move(payload.fromPath, payload.toPath)
      .pipe(asRpcFailure);
    yield* announceUpdated(moved.from, "move", { toPath: moved.to });
    return moved;
  }),
  "workspace.mkdir": Effect.fn("Rpc.workspace.mkdir")(function* (
    payload: Payload<"workspace.mkdir">,
  ) {
    yield* requireInBoxEnabled(FILES_PACKAGE, workspaceScope(payload.path));
    const workspace = yield* Workspace;
    const created = yield* workspace.mkdir(payload.path).pipe(asRpcFailure);
    yield* announceUpdated(created.path, "write");
    return created;
  }),
  "workspace.delete": Effect.fn("Rpc.workspace.delete")(function* (
    payload: Payload<"workspace.delete">,
  ) {
    yield* requireInBoxEnabled(FILES_PACKAGE, workspaceScope(payload.path));
    const workspace = yield* Workspace;
    const norm = yield* normalized(payload.path);
    const { deleted, deletedCount } = yield* workspace
      .deleteDetailed(norm, { recursive: payload.recursive })
      .pipe(asRpcFailure);
    if (deleted) yield* announceUpdated(norm, "delete");
    return { deleted, deletedCount };
  }),
  "workspace.rollback": Effect.fn("Rpc.workspace.rollback")(function* (
    payload: Payload<"workspace.rollback">,
  ) {
    yield* requireInBoxEnabled(FILES_PACKAGE, workspaceScope(payload.path));
    const workspace = yield* Workspace;
    const entry = yield* workspace
      .rollback(payload.path, payload.revisionId)
      .pipe(asRpcFailure);
    const content = (yield* workspace.read(entry.path).pipe(asRpcFailure)) ?? "";
    yield* announceUpdated(entry.path, "write");
    return { path: entry.path, content, size: entry.size, updatedAt: entry.updatedAt };
  }),
  /** Workspace files first, then stored files not already shown under the same name in the same channel. */
  "workspace.search": Effect.fn("Rpc.workspace.search")(function* (
    payload: Payload<"workspace.search">,
  ) {
    yield* requireInBoxEnabled(FILES_PACKAGE);
    const workspace = yield* Workspace;
    const files = yield* Files;
    const limit = payload.limit ?? 20;
    const seen = new Set<string>();
    const hits: WorkspaceSearchHit[] = [];
    for (const hit of yield* workspace.search(payload.query, limit)) {
      const name = hit.path.slice(hit.path.lastIndexOf("/") + 1);
      const channelId = channelIdFromWorkspacePath(hit.path);
      seen.add(`${channelId ?? "__shared__"}:${name.toLowerCase()}`);
      hits.push({
        source: "workspace",
        id: hit.path,
        name,
        folder: folderFromWorkspacePath(hit.path),
        channelId,
        size: hit.size,
        updatedAt: hit.updatedAt,
        ...(hit.snippet ? { snippet: hit.snippet } : {}),
      });
    }
    for (const item of yield* files.searchStored(payload.query, limit)) {
      if (hits.length >= limit) break;
      const channelId = yield* threadOf(item.sessionId);
      const key = `${channelId ?? "__shared__"}:${item.name.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({
        source: "file",
        id: item.id,
        name: item.name,
        folder: channelId
          ? `channels/${channelId === MAIN_THREAD_ID ? "main" : channelId}`
          : "shared",
        channelId,
        size: item.size,
        updatedAt: item.createdAt,
        mime: item.mime,
        ...(item.snippet ? { snippet: item.snippet } : {}),
      });
    }
    return { hits: hits.slice(0, limit) };
  }),
};
