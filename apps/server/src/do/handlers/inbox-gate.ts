import { MAIN_THREAD_ID, RpcFailure } from "@kiko/protocol";
import type { PackageId, PackageScope } from "@kiko/protocol/packages";
import { ROOT_SESSION } from "agents/harness/pi";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { isThreadId, Threads } from "../../channels/Threads.js";
import { PackageRegistry } from "../../packages/Registry.js";
import { DoInstance } from "../DoInstance.js";
import { hasSafeModeSocket } from "../session-package-loop.js";

/** Maps a channel/thread ID to its package scope (`channel:<id>` when non-empty, else `"global"`). */
export function scopeFromChannel(channelId?: string | null): PackageScope {
  const trimmed = channelId?.trim();
  return trimmed ? `channel:${trimmed}` : "global";
}

/** Resolves a `sessionId` (thread ID, Pi session ID, or raw channel ID) to its package scope. */
export const scopeFromSession = Effect.fnUntraced(function* (
  sessionId?: string | null,
): Effect.fn.Return<PackageScope> {
  const trimmed = sessionId?.trim();
  if (!trimmed) return "global";
  if (isThreadId(trimmed)) return scopeFromChannel(trimmed);
  const threads = yield* Effect.serviceOption(Threads);
  const threadId =
    Option.isSome(threads) && typeof threads.value.threadOfSession === "function"
      ? yield* threads.value.threadOfSession(trimmed)
      : undefined;
  return scopeFromChannel(threadId ?? (trimmed === ROOT_SESSION ? MAIN_THREAD_ID : trimmed));
});

/**
 * O(1) In-Box capability gate for non-kernel DO RPC handlers.
 * Allows calls automatically when Safe Mode is active or the owning package is enabled in `scope`,
 * and fails cleanly with `RpcFailure` (`package_disabled:<packageId>`) when disabled.
 */
export const requireInBoxEnabled = Effect.fnUntraced(function* (
  packageId: PackageId,
  scope: PackageScope = "global",
): Effect.fn.Return<void, RpcFailure> {
  const doInstance = yield* Effect.serviceOption(DoInstance);
  if (Option.isSome(doInstance) && doInstance.value.ctx && hasSafeModeSocket(doInstance.value.ctx)) {
    return;
  }
  const registry = yield* Effect.serviceOption(PackageRegistry);
  if (Option.isNone(registry)) return;
  if (!(yield* registry.value.isEnabled(packageId, scope))) {
    return yield* new RpcFailure({
      code: "package_disabled",
      message: `package_disabled:${packageId}`,
    });
  }
});
