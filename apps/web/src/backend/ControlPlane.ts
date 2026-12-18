import {
  CloudflareAccount,
  CONTROL_API,
  ConnectedBackend,
  ConnectJob,
  ControlPlaneHealth,
  DeployFault,
  SelfHostedPairing,
  SelfHostedPairingStatus,
  type SelfHostedConnectBody,
  type SelfHostedPairingRequest,
} from "@kiko/protocol"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import type { StoredBackend } from "./BackendConfig"

/** `GET /api/control/backend`: the signed-in user's backend, if one is connected. */
const BackendResponse = Schema.Union([
  Schema.Struct({ connected: Schema.Literal(false) }),
  Schema.Struct({ connected: Schema.Literal(true), backend: ConnectedBackend }),
])

/** Whose move a refusal is (C5): the user's, the platform's, or not known. */
const ControlPlaneFault = Schema.Union([DeployFault, Schema.Literal("unknown")])
export type ControlPlaneFault = typeof ControlPlaneFault.Type

export class ControlPlaneError extends Schema.TaggedError<ControlPlaneError>()("ControlPlaneError", {
  operation: Schema.String,
  status: Schema.optionalKey(Schema.Number),
  fault: Schema.optionalKey(ControlPlaneFault),
  code: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason ?? `Control plane request failed${this.status === undefined ? "" : ` (${this.status})`}`
  }
}

const Answer = Schema.Struct({
  ok: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
  errorCode: Schema.optionalKey(Schema.String),
  fault: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
})
const decodeAnswer = Schema.decodeUnknownOption(Answer)

const ProbeAnswer = Schema.Struct({ accounts: Schema.Array(CloudflareAccount) })
const ConnectAnswer = Schema.Struct({ jobId: Schema.String })

/** `POST /api/control/cloudflare/deploy`: a first deploy into an account, or the one-click update of the connected backend. */
export interface DeployRequest {
  readonly cfAccessToken?: string
  readonly cfRefreshToken?: string | null
  readonly accountId: string
  readonly workerName?: string
  readonly subdomain?: string
  readonly preferR2?: boolean
  readonly timezone: string
}

/** `POST CONTROL_API.connect()`: the OAuth code the control plane exchanges once and deploys from as a job (C5). */
export interface ConnectRequest {
  readonly code: string
  readonly codeVerifier: string
  readonly redirectUri: string
  readonly timezone: string
}

const TIMEOUT = "15 seconds"
const LONG_TIMEOUT = "35 seconds"

export class ControlPlane extends Context.Service<
  ControlPlane,
  {
    readonly health: Effect.Effect<ControlPlaneHealth, ControlPlaneError>
    /** The backend connected to the user the token belongs to, stamped with that user's id. */
    readonly backend: (
      token: string,
      clerkUserId: string,
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<Option.Option<StoredBackend>, ControlPlaneError>
    /** A connect job's state (C5). */
    readonly job: (token: string, jobId: string) => Effect.Effect<ConnectJob, ControlPlaneError>
    readonly chooseAccount: (token: string, jobId: string, accountId: string) => Effect.Effect<void, ControlPlaneError>
    /** Resumes a failed job from its failed step, without a new OAuth sign-in. */
    readonly retryJob: (token: string, jobId: string) => Effect.Effect<void, ControlPlaneError>
    readonly connect: (token: string, request: ConnectRequest) => Effect.Effect<string, ControlPlaneError>
    readonly probeToken: (token: string, cfApiToken: string) => Effect.Effect<readonly CloudflareAccount[], ControlPlaneError>
    readonly deploy: (token: string, request: DeployRequest) => Effect.Effect<void, ControlPlaneError>
    /** Connects a server the user runs themselves, once the control plane reached it and it accepted the key. */
    readonly connectSelfHosted: (token: string, request: SelfHostedConnectBody) => Effect.Effect<void, ControlPlaneError>
    /** Registers the browser's code hash and tagged device key for a self-host setup command; replaces the unspent one. */
    readonly createPairing: (token: string, request: SelfHostedPairingRequest) => Effect.Effect<SelfHostedPairing, ControlPlaneError>
    /** How far the setup command with that code got. */
    readonly pairingStatus: (token: string, pairingId: string) => Effect.Effect<SelfHostedPairingStatus, ControlPlaneError>
    readonly disconnect: (token: string) => Effect.Effect<void, ControlPlaneError>
    /** Ends the gateway session cookie; needs no Clerk token, which sign-out has already dropped. */
    readonly signout: Effect.Effect<void, ControlPlaneError>
  }
>()("@kiko/web/backend/ControlPlane") {}

export const layer = Layer.effect(
  ControlPlane,
  Effect.gen(function* () {
    const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
    const failed = (operation: string) => (cause: unknown) => {
      const status = HttpClientError.isHttpClientError(cause) ? cause.response?.status : undefined
      return new ControlPlaneError({ operation, ...(status === undefined ? {} : { status }), cause })
    }

    const health = http.get("/api/control/health").pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ControlPlaneHealth)),
      Effect.timeout(TIMEOUT),
      Effect.mapError(failed("health")),
      Effect.withSpan("ControlPlane.health"),
    )

    const backend = Effect.fn("ControlPlane.backend")(function* (
      token: string,
      clerkUserId: string,
      options?: { readonly fresh?: boolean },
    ) {
      const response = yield* http
        .execute(
          HttpClientRequest.get(options?.fresh ? "/api/control/backend?fresh=1" : "/api/control/backend").pipe(
            HttpClientRequest.bearerToken(token),
          ),
        )
        .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(BackendResponse)), Effect.timeout(TIMEOUT), Effect.mapError(failed("backend")))
      return response.connected
        ? Option.some({ ...response.backend, backendOrigin: response.backend.backendOrigin.replace(/\/+$/, ""), clerkUserId })
        : Option.none()
    })

    const job = Effect.fn("ControlPlane.job")(function* (token: string, jobId: string) {
      return yield* http
        .execute(HttpClientRequest.get(CONTROL_API.job(jobId)).pipe(HttpClientRequest.bearerToken(token)))
        .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(ConnectJob)), Effect.timeout(TIMEOUT), Effect.mapError(failed("job")))
    })

    const post = (operation: string, url: string, token: string, body: unknown) =>
      http
        .execute(HttpClientRequest.post(url).pipe(HttpClientRequest.bearerToken(token), HttpClientRequest.bodyJsonUnsafe(body)))
        .pipe(Effect.timeout(TIMEOUT), Effect.asVoid, Effect.mapError(failed(operation)))

    const chooseAccount = Effect.fn("ControlPlane.chooseAccount")(function* (token: string, jobId: string, accountId: string) {
      yield* post("chooseAccount", CONTROL_API.jobAccount(jobId), token, { accountId })
    })

    const retryJob = Effect.fn("ControlPlane.retryJob")(function* (token: string, jobId: string) {
      yield* post("retryJob", CONTROL_API.jobRetry(jobId), token, {})
    })

    const raw = yield* HttpClient.HttpClient
    const refused = (operation: string, status: number, body: unknown) => {
      const answer = Option.getOrElse(decodeAnswer(body), () => ({}) as typeof Answer.Type)
      const reason = answer.error || answer.message || answer.detail
      const code = answer.code ?? answer.errorCode ?? answer.error
      const fault: ControlPlaneFault = Schema.is(DeployFault)(answer.fault) ? answer.fault : status >= 500 ? "platform" : "unknown"
      return new ControlPlaneError({ operation, status, fault, ...(code === undefined ? {} : { code }), ...(reason ? { reason } : {}) })
    }
    const call = <A, I>(operation: string, request: HttpClientRequest.HttpClientRequest, answer: Schema.Codec<A, I>) =>
      Effect.gen(function* () {
        const response = yield* raw.execute(request)
        const body = yield* response.json.pipe(Effect.orElseSucceed(() => null))
        const ok = Option.match(decodeAnswer(body), { onNone: () => false, onSome: (fields) => fields.ok === true })
        if (response.status < 200 || response.status >= 300 || !ok) return yield* refused(operation, response.status, body)
        return yield* Schema.decodeUnknownEffect(answer)(body)
      }).pipe(
        Effect.timeout(LONG_TIMEOUT),
        Effect.mapError((cause) => (Schema.is(ControlPlaneError)(cause) ? cause : failed(operation)(cause))),
        Effect.withSpan(`ControlPlane.${operation}`),
      )
    const authorized = (request: HttpClientRequest.HttpClientRequest, token: string, body?: unknown) =>
      (body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, body)).pipe(HttpClientRequest.bearerToken(token))

    const connect = (token: string, request: ConnectRequest) =>
      Effect.map(call("connect", authorized(HttpClientRequest.post(CONTROL_API.connect()), token, request), ConnectAnswer), (answer) => answer.jobId)
    const probeToken = (token: string, cfApiToken: string) =>
      Effect.map(call("probeToken", authorized(HttpClientRequest.post("/api/control/cloudflare/probe-token"), token, { cfApiToken }), ProbeAnswer), (answer) => answer.accounts)
    const deploy = (token: string, request: DeployRequest) =>
      Effect.asVoid(call("deploy", authorized(HttpClientRequest.post("/api/control/cloudflare/deploy"), token, request), Answer))
    const connectSelfHosted = (token: string, request: SelfHostedConnectBody) =>
      Effect.asVoid(call("connectSelfHosted", authorized(HttpClientRequest.post(CONTROL_API.selfHosted()), token, request), Answer))
    const createPairing = (token: string, request: SelfHostedPairingRequest) =>
      call("createPairing", authorized(HttpClientRequest.post(CONTROL_API.selfHostedPairing()), token, request), SelfHostedPairing)
    const pairingStatus = (token: string, pairingId: string) =>
      call(
        "pairingStatus",
        authorized(HttpClientRequest.get(CONTROL_API.selfHostedPairing(), { urlParams: { id: pairingId } }), token),
        SelfHostedPairingStatus,
      )
    const disconnect = (token: string) => Effect.asVoid(call("disconnect", authorized(HttpClientRequest.delete("/api/control/backend"), token), Answer))

    const signout = Effect.asVoid(call("signout", HttpClientRequest.post(CONTROL_API.signout()), Answer))

    return ControlPlane.of({
      health,
      backend,
      job,
      chooseAccount,
      retryJob,
      connect,
      probeToken,
      deploy,
      connectSelfHosted,
      createPairing,
      pairingStatus,
      disconnect,
      signout,
    })
  }),
)
