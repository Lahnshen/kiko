import { HOST_BINDING_ORIGIN } from "@kiko/protocol/host";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { readCapped } from "../lib/http.js";
import type { WorkerEnv as Env } from "../worker-env.js";

const MAX_HOST_BODY_BYTES = 40 * 1024 * 1024;

/** Passes the owner's `/api/host/*` requests to the self-hosted runner's `SELFHOST` binding. */
export const handleHost = Effect.fn("Worker.host")(function* (request: Request, url: URL, env: Env) {
  const selfhost = env.SELFHOST;
  if (!selfhost) {
    return Response.json(
      { ok: false, error: "no_host", message: "This server does not run on a computer Kiko can use." },
      { status: 404, headers: { "cache-control": "no-store" } },
    );
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_HOST_BODY_BYTES) {
    return Response.json(
      { ok: false, error: "too_large", message: "The request is larger than 40 MiB." },
      { status: 413, headers: { "cache-control": "no-store" } },
    );
  }
  const bytes = yield* Effect.orDie(readCapped(request.body, MAX_HOST_BODY_BYTES));
  if (bytes === null) {
    return Response.json(
      { ok: false, error: "too_large", message: "The request is larger than 40 MiB." },
      { status: 413, headers: { "cache-control": "no-store" } },
    );
  }
  const rest = url.pathname.slice("/api/host".length);
  const headers = new Headers();
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  const fetched = yield* Effect.result(
    Effect.tryPromise({
      try: () =>
        selfhost.fetch(`${HOST_BINDING_ORIGIN}${rest}${url.search}`, {
          method: request.method,
          headers,
          ...(request.method === "GET" || request.method === "HEAD" ? {} : { body: bytes }),
        }),
      catch: () => "failed" as const,
    }),
  );
  if (Result.isFailure(fetched)) {
    return Response.json(
      { ok: false, error: "failed", message: "The computer did not answer." },
      { status: 502, headers: { "cache-control": "no-store" } },
    );
  }
  const response = fetched.success;
  const responseHeaders = new Headers();
  const responseType = response.headers.get("content-type");
  if (responseType) responseHeaders.set("content-type", responseType);
  responseHeaders.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, headers: responseHeaders });
});
