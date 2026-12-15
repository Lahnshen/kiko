import type { CredentialInfo, CredentialStore, MutableModels } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DoEnv } from "../platform/DoEnv.js";
import { Vault } from "../storage/Vault.js";
import { CREDENTIAL_PREFIX, decodeVaultCredential, encodeVaultCredential } from "./credentials.js";
import { installDemoModels } from "./model-spec.js";
import {
  getProviderOAuthStatus,
  listPiProviders,
  type OAuthFlowSnapshot,
  type PiProviderView,
  ProviderAuthFailed,
  startProviderOAuth,
  submitProviderOAuthPrompt,
  validateAndSaveProviderApiKey,
} from "./provider-auth.js";

/**
 * pi-ai's model registry with provider credentials kept in the vault (`llm:<providerId>`). The built-in provider
 * catalog (about 900 KB) and the dev demo model load on the first `ready`, so a Worker starts without evaluating them.
 */
export class Models extends Context.Service<
  Models,
  {
    readonly registry: MutableModels;
    readonly credentials: CredentialStore;
    readonly ready: () => Effect.Effect<MutableModels>;
    readonly listProviders: () => Effect.Effect<readonly PiProviderView[], ProviderAuthFailed>;
    readonly setApiKey: (
      providerId: string,
      apiKey: string,
    ) => Effect.Effect<
      { readonly providerId: string; readonly modelCount: number },
      ProviderAuthFailed
    >;
    readonly oauthStart: (
      providerId: string,
    ) => Effect.Effect<OAuthFlowSnapshot, ProviderAuthFailed>;
    readonly oauthSubmit: (flowId: string, value: string) => Effect.Effect<OAuthFlowSnapshot>;
    readonly oauthStatus: (flowId: string) => Effect.Effect<OAuthFlowSnapshot>;
    readonly disconnect: (
      providerId: string,
    ) => Effect.Effect<{ readonly providerId: string; readonly disconnected: true }>;
  }
>()("@kiko/server/runtime/Models") {}

/** The vault as pi-ai's credential store: pi-ai calls it with promises, so this adapter is where vault effects run. */
const vaultCredentialStore = (vault: Vault["Service"], context: Context.Context<never>): CredentialStore => {
  const keyFor = (providerId: string): string => `${CREDENTIAL_PREFIX}${providerId}`;
  const chains = new Map<string, Promise<void>>();
  /** Credential metadata decoded from the vault, untouched until a write invalidates it. */
  let cachedList: CredentialInfo[] | null = null;
  let listVersion = 0;
  const invalidateList = () => {
    cachedList = null;
    listVersion += 1;
  };

  const enqueue = <T>(providerId: string, task: () => Promise<T>): Promise<T> => {
    const previous = chains.get(providerId) ?? Promise.resolve();
    const run = previous.then(task, task);
    // Keep the chain alive past failures so one rejected write cannot wedge every later write for this provider.
    const settled: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    chains.set(providerId, settled);
    void settled.then(() => {
      if (chains.get(providerId) === settled) chains.delete(providerId);
    });
    return run;
  };

  // pi-ai calls the store with promises: each call is one vault program, run here on this runtime's services.
  // oxlint-disable-next-line kiko/effect-run-at-boundary -- pi-ai's CredentialStore contract is promises
  const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromiseWith(context)(effect);
  const read = (providerId: string) =>
    Effect.map(vault.resolve(keyFor(providerId)), (raw) =>
      raw ? decodeVaultCredential(raw) : undefined,
    );

  return {
    read: (providerId) => run(read(providerId)),
    list: () =>
      run(
        Effect.gen(function* () {
          if (cachedList) return cachedList.map((cred) => ({ ...cred }));
          const version = listVersion;
          const out: CredentialInfo[] = [];
          for (const meta of yield* vault.listMeta()) {
            if (!meta.name.startsWith(CREDENTIAL_PREFIX)) continue;
            const raw = yield* Effect.orElseSucceed(vault.resolve(meta.name), () => null);
            const decoded = raw ? decodeVaultCredential(raw) : undefined;
            if (decoded) {
              out.push({
                providerId: meta.name.slice(CREDENTIAL_PREFIX.length),
                type: decoded.type,
              });
            }
          }
          if (version === listVersion) cachedList = out;
          return out.map((cred) => ({ ...cred }));
        }),
      ),
    modify: (providerId, fn) =>
      enqueue(providerId, () =>
        run(
          Effect.gen(function* () {
            const current = yield* read(providerId);
            const next = yield* Effect.promise(() => fn(current));
            // pi-ai contract: `undefined` means leave unchanged (another request may have refreshed it under the lock).
            if (next === undefined) return current;
            const desc = next.type === "oauth" ? `${providerId} OAuth` : `${providerId} API key`;
            yield* vault.set(keyFor(providerId), encodeVaultCredential(next), desc, "llm");
            invalidateList();
            return next;
          }),
        ),
      ),
    delete: (providerId) =>
      enqueue(providerId, () =>
        run(
          Effect.gen(function* () {
            yield* vault.delete(keyFor(providerId));
            invalidateList();
          }),
        ),
      ),
  };
};

const make = Effect.gen(function* () {
  const vault = yield* Vault;
  const random = yield* SecureRandom.SecureRandom;
  const env = yield* DoEnv;
  const credentials = vaultCredentialStore(vault, yield* Effect.context<never>());
  const registry = createModels({ credentials });
  let loading: Promise<void> | undefined;
  const load = () =>
    (loading ??= import("@earendil-works/pi-ai/providers/all")
      .then(({ builtinProviders }) => {
        for (const provider of builtinProviders()) registry.setProvider(provider);
      })
      .then(() => installDemoModels(registry, env)));

  const ready = Effect.fn("Models.ready")(function* () {
    yield* Effect.promise(load);
    return registry;
  });

  return Models.of({
    registry,
    credentials,
    ready,
    listProviders: Effect.fn("Models.listProviders")(function* () {
      yield* ready();
      return yield* listPiProviders(registry, credentials);
    }),
    setApiKey: Effect.fn("Models.setApiKey")(function* (providerId: string, apiKey: string) {
      yield* ready();
      return yield* validateAndSaveProviderApiKey(registry, credentials, providerId, apiKey).pipe(
        Effect.provideService(SecureRandom.SecureRandom, random),
      );
    }),
    oauthStart: Effect.fn("Models.oauthStart")(function* (providerId: string) {
      yield* ready();
      return yield* startProviderOAuth(registry, providerId).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
    }),
    oauthSubmit: submitProviderOAuthPrompt,
    oauthStatus: getProviderOAuthStatus,
    disconnect: Effect.fn("Models.disconnect")(function* (providerId: string) {
      yield* ready();
      yield* Effect.promise(() => registry.logout(providerId));
      return { providerId, disconnected: true as const };
    }),
  });
});

export const layer = Layer.effect(Models, make);
