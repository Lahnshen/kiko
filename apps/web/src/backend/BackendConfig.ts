import { BackendKind } from "@kiko/protocol"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { withStorage } from "~/lib/web-storage"

/** The signed-in user's backend, as the control plane hands it over and localStorage keeps it. */
export const StoredBackend = Schema.Struct({
  backendOrigin: Schema.String,
  /** A Cloudflare deploy or the user's own server; configs stored before self-hosting have none and are Cloudflare. */
  kind: Schema.optionalKey(BackendKind),
  /** A server linked by the setup command: the computer it runs on. */
  serverName: Schema.optionalKey(Schema.String),
  /** A server linked by the setup command: its operating system, for the commands the app shows. */
  serverPlatform: Schema.optionalKey(Schema.Literals(["darwin", "linux", "win32"])),
  /** The Clerk user this backend belongs to. A config is only ever used for that user. */
  clerkUserId: Schema.String,
  cfAccountId: Schema.NullOr(Schema.String),
  cfSubdomain: Schema.NullOr(Schema.String),
  workerName: Schema.NullOr(Schema.String),
  r2Enabled: Schema.Boolean,
  maxFileBytes: Schema.Number,
  deployedVersion: Schema.NullOr(Schema.String),
  latestVersion: Schema.NullOr(Schema.String),
  updateAvailable: Schema.Boolean,
})
export type StoredBackend = typeof StoredBackend.Type

export const BACKEND_CONFIG_KEY = "kiko.backend.config.v1"

const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(StoredBackend))
const encodeStored = Schema.encodeSync(Schema.fromJsonString(StoredBackend))

/** Reads the stored config; a corrupt or foreign value is dropped, never thrown at boot. */
export function readStoredBackend(): Option.Option<StoredBackend> {
  const raw = withStorage("local", (store) => store.getItem(BACKEND_CONFIG_KEY)) ?? null
  if (raw === null) return Option.none()
  const decoded = decodeStored(raw)
  if (Option.isNone(decoded)) withStorage("local", (store) => store.removeItem(BACKEND_CONFIG_KEY))
  return decoded
}

export const sameConnection = (a: Option.Option<StoredBackend>, b: Option.Option<StoredBackend>): boolean =>
  Option.isSome(a) && Option.isSome(b)
    ? a.value.backendOrigin === b.value.backendOrigin && a.value.clerkUserId === b.value.clerkUserId
    : Option.isNone(a) && Option.isNone(b)

export class BackendConfig extends Context.Service<
  BackendConfig,
  {
    readonly current: SubscriptionRef.SubscriptionRef<Option.Option<StoredBackend>>
    /** Emits whenever the backend or its owner changes (not on version metadata), starting with the current value. */
    readonly connectionChanges: Stream.Stream<Option.Option<StoredBackend>>
    readonly set: (next: Option.Option<StoredBackend>) => Effect.Effect<void>
  }
>()("@kiko/web/backend/BackendConfig") {}

export const layer = Layer.effect(
  BackendConfig,
  Effect.gen(function* () {
    const current = yield* SubscriptionRef.make(readStoredBackend())
    // Another tab signed out or connected a backend: follow it.
    yield* Stream.fromEventListener<StorageEvent>(globalThis, "storage").pipe(
      Stream.filter((event) => event.key === BACKEND_CONFIG_KEY || event.key === null),
      Stream.runForEach(() => SubscriptionRef.set(current, readStoredBackend())),
      Effect.forkScoped,
    )
    const set = Effect.fn("BackendConfig.set")(function* (next: Option.Option<StoredBackend>) {
      yield* Effect.sync(() =>
        Option.match(next, {
          onNone: () => withStorage("local", (store) => store.removeItem(BACKEND_CONFIG_KEY)),
          onSome: (config) => withStorage("local", (store) => store.setItem(BACKEND_CONFIG_KEY, encodeStored(config))),
        }),
      )
      yield* SubscriptionRef.set(current, next)
    })
    const connectionChanges = SubscriptionRef.changes(current).pipe(Stream.changesWith(sameConnection))
    return BackendConfig.of({ current, connectionChanges, set })
  }),
)
