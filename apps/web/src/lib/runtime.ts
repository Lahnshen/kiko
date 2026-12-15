import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as Atom from "effect/reactivity/Atom"
import type * as SubscriptionRef from "effect/SubscriptionRef"
import * as AuthSession from "~/backend/AuthSession"
import * as BackendConfig from "~/backend/BackendConfig"
import * as BackendSync from "~/backend/BackendSync"
import * as Connection from "~/backend/connection-layer"
import * as ControlPlane from "~/backend/ControlPlane"
import * as Rum from "~/backend/Rum"

/**
 * The browser's HttpClient, with trace propagation off. A user's backend lives on another origin and allows only
 * Kiko's own request headers, so a `traceparent` or `b3` header fails its CORS preflight and every call with it.
 */
export const BrowserHttpClient = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(HttpClient.HttpClient, (client) =>
    HttpClient.transform(client, (effect) => Effect.provideService(effect, HttpClient.TracerPropagationEnabled, false)),
  ),
).pipe(Layer.provide(FetchHttpClient.layer))

const AppLayer = Rum.layer.pipe(
  Layer.provideMerge(Connection.layer),
  Layer.provideMerge(BackendSync.layer),
  Layer.provideMerge(ControlPlane.layer),
  Layer.provideMerge(AuthSession.layer),
  Layer.provideMerge(BackendConfig.layer),
  Layer.provideMerge(BrowserHttpClient),
)

export type AppServices = Layer.Success<typeof AppLayer>

/** The app's one runtime: every client service lives here, and only React and DOM boundaries run effects through it. */
export const runtime = ManagedRuntime.make(AppLayer)

/** A React-readable atom over a service's `SubscriptionRef`, resolved on first read. */
export const serviceRefAtom = <A>(select: Effect.Effect<SubscriptionRef.SubscriptionRef<A>, never, AppServices>): Atom.Writable<A> =>
  Atom.subscriptionRef(() => runtime.runSync(select))

/** Atoms that run effects share the runtime's service instances (t3code's bridge). */
export const runtimeAtom = Atom.runtime(Layer.effectContext(runtime.contextEffect))
