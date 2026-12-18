import { BackendHealth, KIKO_PROTOCOL, selfHostedOrigin } from "@kiko/protocol";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const PROBE_TIMEOUT = Duration.seconds(8);

/** Why a self-hosted server cannot be connected; every one is the user's to fix. */
export const SelfHostedCode = Schema.Literals([
  "invalid_origin",
  "unreachable",
  "redirected",
  "not_a_kiko_server",
  "server_outdated",
  "app_outdated",
  "invalid_access_key",
]);
export type SelfHostedCode = typeof SelfHostedCode.Type;

export class SelfHostedRefused extends Schema.TaggedError<SelfHostedRefused, { readonly brand: unique symbol }>()(
  "SelfHostedRefused",
  { code: SelfHostedCode, message: Schema.String },
) {}

/** A self-hosted server that answered both probes: where it is, and what its health reported. */
export interface ProbedServer {
  readonly origin: string;
  readonly health: BackendHealth;
}

/**
 * Checks a self-hosted Kiko server the way the gateway will reach it: from the cloud, over public HTTPS, with no
 * redirects followed. `/api/v1/health` must report this app's protocol, and `/api/v1/auth` must accept the key.
 */
export class SelfHosted extends Context.Service<
  SelfHosted,
  { readonly probe: (rawOrigin: string, accessKey: string) => Effect.Effect<ProbedServer, SelfHostedRefused> }
>()("@kiko/control-plane/SelfHosted") {}

const refused = (code: SelfHostedCode, message: string) => new SelfHostedRefused({ code, message });

export const layer = Layer.effect(
  SelfHosted,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;

    /** The answer to one GET, or why there was none. A redirect is an answer: the gateway would not follow it either. */
    const get = Effect.fnUntraced(function* (origin: string, path: string, accessKey?: string) {
      const request = HttpClientRequest.get(`${origin}${path}`).pipe(
        HttpClientRequest.setHeader("accept", "application/json"),
        accessKey === undefined ? (r) => r : HttpClientRequest.bearerToken(accessKey),
      );
      return yield* http.execute(request).pipe(
        Effect.timeout(PROBE_TIMEOUT),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.mapError(() =>
          refused(
            "unreachable",
            `Could not reach ${origin}. Check the address, that your server is running, and that it is reachable from the internet over HTTPS.`,
          ),
        ),
      );
    });

    const probe = Effect.fn("SelfHosted.probe")(function* (rawOrigin: string, accessKey: string) {
      const origin = selfHostedOrigin(rawOrigin);
      if (origin === null) {
        return yield* refused(
          "invalid_origin",
          "Enter your server's public HTTPS address, like https://kiko.example.com. A localhost or home-network address only works with a tunnel in front of it.",
        );
      }
      const notKiko = refused("not_a_kiko_server", `${origin} answered, but not as a Kiko server. Check the address.`);

      const healthResponse = yield* get(origin, "/api/v1/health");
      if (healthResponse.status >= 300 && healthResponse.status < 400) {
        return yield* refused(
          "redirected",
          `${origin} redirects elsewhere${healthResponse.headers.location ? ` (${healthResponse.headers.location})` : ""}. Enter the address it ends up at.`,
        );
      }
      if (healthResponse.status >= 500) {
        // A reverse proxy or tunnel with nothing running behind it answers 502/503 (Cloudflare: 52x, 530).
        return yield* refused(
          "unreachable",
          `${origin} answered HTTP ${healthResponse.status}: your server, or the proxy or tunnel in front of it, is not serving Kiko right now.`,
        );
      }
      if (healthResponse.status !== 200) return yield* notKiko;
      const health = yield* HttpClientResponse.schemaBodyJson(BackendHealth)(healthResponse).pipe(
        Effect.timeout(PROBE_TIMEOUT),
        Effect.mapError(() => notKiko),
      );
      if (health.protocol < KIKO_PROTOCOL) {
        return yield* refused("server_outdated", `Your server runs an older Kiko (${health.version}). Update it, then connect again.`);
      }
      if (health.protocol > KIKO_PROTOCOL) {
        return yield* refused("app_outdated", "Your server runs a newer Kiko than this page. Reload the page, then connect again.");
      }

      const authResponse = yield* get(origin, "/api/v1/auth", accessKey);
      if (authResponse.status === 401) {
        return yield* refused("invalid_access_key", "Your server did not accept that access key. Its `key` command prints the right one.");
      }
      if (authResponse.status !== 200) return yield* notKiko;
      return { origin, health } satisfies ProbedServer;
    });

    return SelfHosted.of({ probe });
  }),
);
