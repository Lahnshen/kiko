// @vitest-environment happy-dom
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { describe, expect, it } from "vitest"
import { ControlPlane, ControlPlaneError, layer } from "./ControlPlane"

interface Seen {
  readonly method: string
  readonly url: string
  readonly authorization: string | undefined
  readonly body: unknown
}

const server = (answer: (request: Seen) => Response | "network") => {
  const seen: Seen[] = []
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const body = request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : undefined
      const entry = { method: request.method, url: `${url.pathname}${url.search}`, authorization: request.headers.authorization, body }
      seen.push(entry)
      const response = answer(entry)
      if (response === "network")
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, description: "offline" }),
        })
      return HttpClientResponse.fromWeb(request, response)
    }),
  )
  return { seen, layer: layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))) }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const run = <A, E>(fake: ReturnType<typeof server>, program: Effect.Effect<A, E, ControlPlane>) =>
  Effect.runPromiseExit(program.pipe(Effect.provide(fake.layer)))

const failure = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error : undefined

const connected = {
  backendOrigin: "https://kiko.user.workers.dev//",
  cfAccountId: "acct",
  cfSubdomain: "user",
  workerName: "yuki",
  r2Enabled: true,
  maxFileBytes: 1024,
  deployedVersion: "0.3.0",
  latestVersion: "0.4.0",
  updateAvailable: true,
  updatedAt: 1,
}

const job = { id: "job 1", state: "uploading", step: "upload", startedAt: 1, updatedAt: 2 }

describe("ControlPlane.health", () => {
  it("reads the deployed build and release", async () => {
    const health = { webBuildId: "build-2", latestServerVersion: "0.4.0", cfOAuthClientId: "client", cfOAuthRedirectUri: "https://x/cb" }
    const fake = server(() => json(health))
    const exit = await run(fake, Effect.flatMap(ControlPlane, (control) => control.health))
    expect(exit).toEqual(Exit.succeed(health))
    expect(fake.seen.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /api/control/health"])
  })

  it("fails as a control-plane error with the status when refused or malformed", async () => {
    const refused = await run(server(() => json({}, 502)), Effect.flatMap(ControlPlane, (control) => control.health))
    expect(failure(refused)).toMatchObject({ _tag: "ControlPlaneError", operation: "health", status: 502 })
    const malformed = await run(server(() => json({ webBuildId: 3 })), Effect.flatMap(ControlPlane, (control) => control.health))
    expect(failure(malformed)).toMatchObject({ _tag: "ControlPlaneError", operation: "health" })
    expect(failure(malformed)).not.toHaveProperty("status")
    const offline = await run(server(() => "network"), Effect.flatMap(ControlPlane, (control) => control.health))
    expect(failure(offline)).toBeInstanceOf(ControlPlaneError)
  })
})

describe("ControlPlane.backend", () => {
  it("asks with the user's token and stamps the answer with that user, trimming the origin", async () => {
    const fake = server(() => json({ connected: true, backend: connected }))
    const exit = await run(fake, Effect.flatMap(ControlPlane, (control) => control.backend("jwt-1", "user_1")))
    expect(exit).toEqual(
      Exit.succeed(
        Option.some({
          backendOrigin: "https://kiko.user.workers.dev",
          clerkUserId: "user_1",
          cfAccountId: "acct",
          cfSubdomain: "user",
          workerName: "yuki",
          r2Enabled: true,
          maxFileBytes: 1024,
          deployedVersion: "0.3.0",
          latestVersion: "0.4.0",
          updateAvailable: true,
          updatedAt: 1,
        }),
      ),
    )
    expect(fake.seen).toEqual([{ method: "GET", url: "/api/control/backend", authorization: "Bearer jwt-1", body: undefined }])
  })

  it("answers none when no backend is connected", async () => {
    const exit = await run(server(() => json({ connected: false })), Effect.flatMap(ControlPlane, (control) => control.backend("jwt", "u")))
    expect(exit).toEqual(Exit.succeed(Option.none()))
  })

  it("asks for a fresh record when the caller skips the control plane's cache", async () => {
    const fake = server(() => json({ connected: false }))
    const exit = await run(
      fake,
      Effect.flatMap(ControlPlane, (control) => control.backend("jwt-1", "user_1", { fresh: true })),
    )
    expect(exit).toEqual(Exit.succeed(Option.none()))
    expect(fake.seen).toEqual([
      { method: "GET", url: "/api/control/backend?fresh=1", authorization: "Bearer jwt-1", body: undefined },
    ])
  })

  it("uses the cached record when freshness is not requested", async () => {
    const fake = server(() => json({ connected: false }))
    await run(fake, Effect.flatMap(ControlPlane, (control) => control.backend("jwt-1", "user_1", { fresh: false })))
    expect(fake.seen).toEqual([
      { method: "GET", url: "/api/control/backend", authorization: "Bearer jwt-1", body: undefined },
    ])
  })

  it("fails with the status when refused", async () => {
    const exit = await run(server(() => json({}, 401)), Effect.flatMap(ControlPlane, (control) => control.backend("jwt", "u")))
    expect(failure(exit)).toMatchObject({ _tag: "ControlPlaneError", operation: "backend", status: 401 })
  })
})

describe("ControlPlane connect jobs", () => {
  it("reads a job with the user's token", async () => {
    const fake = server(() => json(job))
    const exit = await run(fake, Effect.flatMap(ControlPlane, (control) => control.job("jwt", "job 1")))
    expect(exit).toEqual(Exit.succeed(job))
    expect(fake.seen).toEqual([{ method: "GET", url: "/api/control/jobs/job%201", authorization: "Bearer jwt", body: undefined }])
    const gone = await run(server(() => json({}, 404)), Effect.flatMap(ControlPlane, (control) => control.job("jwt", "job 1")))
    expect(failure(gone)).toMatchObject({ operation: "job", status: 404 })
  })

  it("posts the chosen account and a retry", async () => {
    const fake = server(() => new Response(null, { status: 204 }))
    const exit = await run(
      fake,
      Effect.gen(function* () {
        const control = yield* ControlPlane
        yield* control.chooseAccount("jwt", "job 1", "acct-2")
        yield* control.retryJob("jwt", "job 1")
      }),
    )
    expect(exit).toEqual(Exit.void)
    expect(fake.seen).toEqual([
      { method: "POST", url: "/api/control/jobs/job%201/account", authorization: "Bearer jwt", body: { accountId: "acct-2" } },
      { method: "POST", url: "/api/control/jobs/job%201/retry", authorization: "Bearer jwt", body: {} },
    ])
  })

  it("fails a refused post with its operation and status", async () => {
    const refused = server(() => json({ error: "conflict" }, 409))
    const choose = await run(refused, Effect.flatMap(ControlPlane, (control) => control.chooseAccount("jwt", "j", "a")))
    const retry = await run(refused, Effect.flatMap(ControlPlane, (control) => control.retryJob("jwt", "j")))
    expect(failure(choose)).toMatchObject({ operation: "chooseAccount", status: 409 })
    expect(failure(retry)).toMatchObject({ operation: "retryJob", status: 409 })
  })
})

describe("ControlPlane onboarding calls", () => {
  const account = { id: "acct", name: "Ada's account", subdomain: "ada", r2Enabled: true, existingWorker: false }

  it("starts a connect job, probes a pasted token, deploys and disconnects with the user's token", async () => {
    const fake = server((request) =>
      request.url === "/api/control/cloudflare/connect"
        ? json({ ok: true, jobId: "job-1" }, 202)
        : request.url === "/api/control/cloudflare/probe-token"
          ? json({ ok: true, accounts: [account] })
          : json({ ok: true }),
    )
    const exit = await run(
      fake,
      Effect.gen(function* () {
        const control = yield* ControlPlane
        return {
          jobId: yield* control.connect("jwt", { code: "c", codeVerifier: "v", redirectUri: "https://app.kiko.works/connect/callback", timezone: "UTC" }),
          accounts: yield* control.probeToken("jwt", "cf-token"),
          deployed: yield* control.deploy("jwt", { accountId: "acct", workerName: "yuki", timezone: "UTC" }),
          disconnected: yield* control.disconnect("jwt"),
        }
      }),
    )
    expect(exit).toEqual(Exit.succeed({ jobId: "job-1", accounts: [account], deployed: undefined, disconnected: undefined }))
    expect(fake.seen.map(({ method, url, authorization, body }) => [method, url, authorization, body])).toEqual([
      ["POST", "/api/control/cloudflare/connect", "Bearer jwt", { code: "c", codeVerifier: "v", redirectUri: "https://app.kiko.works/connect/callback", timezone: "UTC" }],
      ["POST", "/api/control/cloudflare/probe-token", "Bearer jwt", { cfApiToken: "cf-token" }],
      ["POST", "/api/control/cloudflare/deploy", "Bearer jwt", { accountId: "acct", workerName: "yuki", timezone: "UTC" }],
      ["DELETE", "/api/control/backend", "Bearer jwt", undefined],
    ])
  })

  it("fails with the refusal's reason and whose move it is, so the screens can say what to do", async () => {
    const deploy = (answer: Response) =>
      run(
        server(() => answer),
        Effect.flatMap(ControlPlane, (control) => control.deploy("jwt", { accountId: "acct", timezone: "UTC" })),
      ).then((exit) => {
        const error = failure(exit)
        return error && { message: error.message, fault: error.fault, status: error.status }
      })
    expect(await deploy(json({ ok: false, error: "retry later", fault: "transient" }, 503))).toMatchObject({ fault: "transient", status: 503 })
    expect(await deploy(json({}))).toMatchObject({ fault: "unknown", status: 200 })
    expect(await deploy(json({ ok: false, error: "cf_reconnect_required", fault: "user" }, 400))).toEqual({ message: "cf_reconnect_required", fault: "user", status: 400 })
    expect(await deploy(json({ ok: false, message: "Worker limit reached" }, 200))).toEqual({ message: "Worker limit reached", fault: "unknown", status: 200 })
    expect(await deploy(new Response("upstream timeout", { status: 502 }))).toEqual({ message: "Control plane request failed (502)", fault: "platform", status: 502 })
    expect(await deploy(new Response("<html>ok</html>", { status: 200 }))).toEqual({ message: "Control plane request failed (200)", fault: "unknown", status: 200 })
  })

  it("posts the pairing request body and reads the status it polls", async () => {
    const pairingRequest = {
      purpose: "link" as const,
      codeHash: "a".repeat(64),
      devicePublicKey: "A".repeat(87),
      deviceTag: "B".repeat(43),
      deviceName: "Chrome on macOS",
    }
    const status = {
      state: "linked" as const,
      serverName: "Ada's Mac",
      relayId: "b".repeat(32),
      serverPublicKey: "A".repeat(87),
      serverTag: "B".repeat(43),
      serverPlatform: "darwin" as const,
    }
    const fake = server((request) =>
      request.method === "POST" ? json({ ok: true, pairingId: "pair-1", expiresAt: 123 }) : json({ ok: true, ...status }),
    )
    const exit = await run(
      fake,
      Effect.gen(function* () {
        const control = yield* ControlPlane
        const pairing = yield* control.createPairing("jwt", pairingRequest)
        const polled = yield* control.pairingStatus("jwt", pairing.pairingId)
        return { pairing, polled }
      }),
    )
    expect(exit).toEqual(Exit.succeed({ pairing: { pairingId: "pair-1", expiresAt: 123 }, polled: status }))
    expect(fake.seen).toEqual([
      {
        method: "POST",
        url: "/api/control/backend/self-hosted/pairing",
        authorization: "Bearer jwt",
        body: pairingRequest,
      },
      {
        method: "GET",
        url: "/api/control/backend/self-hosted/pairing?id=pair-1",
        authorization: "Bearer jwt",
        body: undefined,
      },
    ])
  })

  it("fails every onboarding call the control plane refuses, instead of answering empty", async () => {
    const refused = server(() => json({ ok: false, error: "invalid_token", fault: "user" }, 400))
    const operations = [
      Effect.flatMap(ControlPlane, (control) => control.connect("jwt", { code: "c", codeVerifier: "v", redirectUri: "r", timezone: "UTC" })),
      Effect.flatMap(ControlPlane, (control) => control.probeToken("jwt", "cf-token")),
      Effect.flatMap(ControlPlane, (control) => control.disconnect("jwt")),
    ]
    for (const operation of operations) {
      expect(failure(await run(refused, operation as Effect.Effect<unknown, ControlPlaneError, ControlPlane>))).toMatchObject({
        _tag: "ControlPlaneError",
        status: 400,
        fault: "user",
        message: "invalid_token",
      })
    }
  })
})
