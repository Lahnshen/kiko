import * as Effect from "effect/Effect";
import { DomainEvents } from "../../platform/DomainEvents.js";
import { Models } from "../../runtime/Models.js";
import { SessionOps } from "../SessionOps.js";
import { asRpcFailure } from "./failure.js";
import type { Payload } from "./types.js";

/** A newly connected provider may become the owner's default model; clients refetch their model lists. */
const providerConnected = Effect.fnUntraced(function* (providerId: string) {
  const events = yield* DomainEvents;
  yield* (yield* SessionOps).adoptConnectedProvider(providerId).pipe(asRpcFailure);
  yield* events.announce("domain.changed", { domain: "models", action: "upsert", id: providerId });
});

export const providerHandlers = {
  "providers.list": Effect.fn("Rpc.providers.list")(function* (
    _payload: Payload<"providers.list">,
  ) {
    const models = yield* Models;
    return yield* models.listProviders().pipe(asRpcFailure);
  }),
  "providers.setApiKey": Effect.fn("Rpc.providers.setApiKey")(function* (
    payload: Payload<"providers.setApiKey">,
  ) {
    const models = yield* Models;
    const saved = yield* models
      .setApiKey(payload.providerId, payload.apiKey)
      .pipe(asRpcFailure);
    yield* providerConnected(saved.providerId);
    return saved;
  }),
  "providers.oauthStart": Effect.fn("Rpc.providers.oauthStart")(function* (
    payload: Payload<"providers.oauthStart">,
  ) {
    const models = yield* Models;
    return yield* models.oauthStart(payload.providerId).pipe(asRpcFailure);
  }),
  "providers.oauthSubmit": Effect.fn("Rpc.providers.oauthSubmit")(function* (
    payload: Payload<"providers.oauthSubmit">,
  ) {
    const models = yield* Models;
    const res = yield* models.oauthSubmit(payload.flowId, payload.value);
    if (res.status === "completed") yield* providerConnected(res.providerId);
    return res;
  }),
  "providers.oauthStatus": Effect.fn("Rpc.providers.oauthStatus")(function* (
    payload: Payload<"providers.oauthStatus">,
  ) {
    const models = yield* Models;
    const res = yield* models.oauthStatus(payload.flowId);
    if (res.status === "completed") yield* providerConnected(res.providerId);
    return res;
  }),
  "providers.disconnect": Effect.fn("Rpc.providers.disconnect")(function* (
    payload: Payload<"providers.disconnect">,
  ) {
    const models = yield* Models;
    const events = yield* DomainEvents;
    const res = yield* models.disconnect(payload.providerId);
    yield* events.announce("domain.changed", {
      domain: "models",
      action: "delete",
      id: payload.providerId,
    });
    return res;
  }),
};
