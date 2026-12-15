import type { ConnectJob } from "@kiko/protocol"
import * as Effect from "effect/Effect"
import * as Atom from "effect/reactivity/Atom"
import * as Stream from "effect/Stream"
import { runtime, runtimeAtom } from "~/lib/runtime"
import { AuthSession } from "./AuthSession"
import { ControlPlane } from "./ControlPlane"

const POLL_EVERY = "1500 millis"

const isSettled = (job: ConnectJob) => job.state === "done" || job.state === "failed"

/** A connect job, polled until it is done or failed (C5). A failed or picked job restarts polling when refreshed. */
export const connectJobAtom = Atom.family((jobId: string) =>
  runtimeAtom.atom(
    Stream.concat(Stream.succeed(undefined), Stream.tick(POLL_EVERY)).pipe(
      Stream.mapEffect(() =>
        Effect.gen(function* () {
          const token = yield* (yield* AuthSession).token
          return yield* (yield* ControlPlane).job(token, jobId)
        }),
      ),
      Stream.takeUntil(isSettled),
    ),
  ),
)

const withToken = <A, E>(f: (controlPlane: ControlPlane["Service"], token: string) => Effect.Effect<A, E>) =>
  runtime.runPromise(
    Effect.gen(function* () {
      const token = yield* (yield* AuthSession).token
      return yield* f(yield* ControlPlane, token)
    }),
  )

export const chooseConnectAccount = (jobId: string, accountId: string): Promise<void> =>
  withToken((controlPlane, token) => controlPlane.chooseAccount(token, jobId, accountId))

export const retryConnectJob = (jobId: string): Promise<void> => withToken((controlPlane, token) => controlPlane.retryJob(token, jobId))
