import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Atom from "effect/reactivity/Atom"
import { runtime, serviceRefAtom } from "~/lib/runtime"
import { AuthSession } from "./AuthSession"
import { BackendConfig } from "./BackendConfig"
import { BackendSync } from "./BackendSync"

export const authStateAtom = serviceRefAtom(Effect.map(AuthSession, (auth) => auth.state))
export const clerkRequestedAtom = serviceRefAtom(Effect.map(AuthSession, (auth) => auth.clerkRequested))
export const backendConfigAtom = serviceRefAtom(Effect.map(BackendConfig, (config) => config.current))
export const backendSyncingAtom = serviceRefAtom(Effect.map(BackendSync, (sync) => sync.syncing))
export const latestWebBuildIdAtom = serviceRefAtom(Effect.map(BackendSync, (sync) => sync.latestWebBuildId))

/** The user of the browser's last Clerk session (from its cookie), fixed for the life of the page. */
export const sessionHintAtom = Atom.readable(() => Option.getOrNull(runtime.runSync(Effect.map(AuthSession, (auth) => auth.hintUserId))))
