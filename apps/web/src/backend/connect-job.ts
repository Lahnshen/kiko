import type { ConnectJob } from "@kiko/protocol"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Atom from "effect/reactivity/Atom"
import * as Queue from "effect/Queue"
import * as Stream from "effect/Stream"
import { runtime, runtimeAtom } from "~/lib/runtime"
import { AuthSession } from "./AuthSession"
import { ControlPlane } from "./ControlPlane"

/** Connect jobs settle within a few polls; spacing them out cuts control-plane requests on slow deploys. */
const POLL_BACKOFF_MS = [1_500, 3_000, 5_000, 8_000] as const

export const connectJobPollDelayMs = (attempt: number): number =>
  POLL_BACKOFF_MS[Math.min(Math.max(attempt, 0), POLL_BACKOFF_MS.length - 1)]!

const isSettled = (job: ConnectJob) => job.state === "done" || job.state === "failed"

const isHidden = () =>
  typeof document !== "undefined" && (document.visibilityState ? document.visibilityState === "hidden" : document.hidden)

const fetchConnectJob = Effect.fn("fetchConnectJob")(function* (jobId: string) {
  const token = yield* (yield* AuthSession).token
  return yield* (yield* ControlPlane).job(token, jobId)
})

const connectJobStream = (jobId: string): Stream.Stream<ConnectJob, unknown> =>
  Stream.callback((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let stopped = false
        let inFlight = false
        let attempt = 0
        let timer: ReturnType<typeof setTimeout> | undefined

        const clearTimer = () => {
          if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
          }
        }
        const removeListener = () => {
          if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility)
        }
        const dispose = () => {
          stopped = true
          clearTimer()
          removeListener()
        }
        const schedule = (delay: number) => {
          if (stopped) return
          clearTimer()
          timer = setTimeout(() => {
            timer = undefined
            poll()
          }, delay)
        }
        const poll = () => {
          if (stopped || inFlight || isHidden()) return
          inFlight = true
          void runtime.runPromise(fetchConnectJob(jobId)).then(
            (job) => {
              inFlight = false
              if (stopped) return
              Queue.offerUnsafe(queue, job)
              if (isSettled(job)) {
                dispose()
                Queue.endUnsafe(queue)
                return
              }
              if (isHidden()) return
              const delay = connectJobPollDelayMs(attempt)
              attempt += 1
              schedule(delay)
            },
            (error: unknown) => {
              inFlight = false
              if (stopped) return
              dispose()
              Queue.failCauseUnsafe(queue, Cause.fail(error))
            },
          )
        }
        const onVisibility = () => {
          if (stopped) return
          if (isHidden()) {
            clearTimer()
            return
          }
          if (!inFlight && timer === undefined) poll()
        }

        if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility)
        poll()
        return dispose
      }),
      (dispose) => Effect.sync(dispose),
    ),
  )

/** A connect job, polled until it is done or failed (C5). A failed or picked job restarts polling when refreshed. */
export const connectJobAtom = Atom.family((jobId: string) =>
  runtimeAtom.atom(connectJobStream(jobId).pipe(Stream.takeUntil(isSettled))),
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

export const retryConnectJob = (jobId: string): Promise<void> =>
  withToken((controlPlane, token) => controlPlane.retryJob(token, jobId))
