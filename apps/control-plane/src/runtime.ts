import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Backends from "./Backends.js";
import * as ClerkVerifier from "./ClerkVerifier.js";
import * as Cloudflare from "./Cloudflare.js";
import * as ComposioCatalog from "./ComposioCatalog.js";
import * as Reachability from "./Reachability.js";
import * as SelfHosted from "./SelfHosted.js";
import * as ServerBundle from "./ServerBundle.js";

/** The control plane isolate's one runtime, shared by the Worker entry and the ConnectJob objects it hosts. */
export const controlRuntime = ManagedRuntime.make(
  Layer.mergeAll(
    ClerkVerifier.layer,
    Cloudflare.layer,
    ComposioCatalog.layer,
    Reachability.layer,
    SelfHosted.layer,
    ServerBundle.layer,
    Backends.layer,
  ).pipe(
    Layer.provide(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
    Layer.provide(FetchHttpClient.layer),
  ),
);
