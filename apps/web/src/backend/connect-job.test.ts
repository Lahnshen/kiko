// @vitest-environment happy-dom
import type { ConnectJob } from "@kiko/protocol"
import * as Effect from "effect/Effect"
import * as AtomRegistry from "effect/reactivity/AtomRegistry"
import { describe, expect, it, vi } from "vitest"

const fake = vi.hoisted(() => ({
  jobCalls: [] as string[],
  jobHandler: null as null | ((jobId: string) => unknown),
}))

vi.mock("~/lib/runtime", async () => {
  const Atom = await import("effect/reactivity/Atom")
  const Effect = await import("effect/Effect")
  const Layer = await import("effect/Layer")
  const ManagedRuntime = await import("effect/ManagedRuntime")
  const Option = await import("effect/Option")
  const SubscriptionRef = await import("effect/SubscriptionRef")
  const { AuthSession } = await import("./AuthSession")
  const { ControlPlane } = await import("./ControlPlane")

  const authLayer = Layer.effect(
    AuthSession,
    Effect.gen(function* () {
      const state = yield* SubscriptionRef.make({ _tag: "Loading", slow: false } as const)
      const clerkRequested = yield* SubscriptionRef.make(true)
      return AuthSession.of({
        enabled: true,
        state: state as never,
        clerkRequested: clerkRequested as never,
        requestClerk: Effect.void,
        hintUserId: Option.none(),
        settledUser: Effect.succeedNone,
        token: Effect.succeed("jwt"),
        openSignIn: () => Effect.die("unused"),
        preloadSignIn: Effect.void,
        signOut: Effect.void,
        attachClerk: () => Effect.void,
        publish: () => Effect.void,
      })
    }),
  )

  const controlLayer = Layer.succeed(
    ControlPlane,
    ControlPlane.of({
      health: Effect.die("unused"),
      backend: () => Effect.die("unused"),
      job: (token, jobId) =>
        Effect.suspend(() => {
          fake.jobCalls.push(`${token} ${jobId}`)
          if (!fake.jobHandler) return Effect.die("unexpected job poll")
          return fake.jobHandler(jobId) as Effect.Effect<
            import("@kiko/protocol").ConnectJob,
            import("./ControlPlane").ControlPlaneError
          >
        }),
      chooseAccount: () => Effect.void,
      retryJob: () => Effect.void,
      connect: () => Effect.die("unused"),
      probeToken: () => Effect.die("unused"),
      deploy: () => Effect.die("unused"),
      connectSelfHosted: () => Effect.die("unused"),
      createPairing: () => Effect.die("unused"),
      pairingStatus: () => Effect.die("unused"),
      disconnect: () => Effect.die("unused"),
      signout: Effect.die("unused"),
    }),
  )

  const layer = Layer.mergeAll(authLayer, controlLayer)
  const runtime = ManagedRuntime.make(layer)
  return { runtime, runtimeAtom: Atom.runtime(layer) }
})

import { connectJobAtom, connectJobPollDelayMs } from "./connect-job"

const FAKE_TIMERS: Parameters<typeof vi.useFakeTimers>[0] = {
  toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"],
}

const job = (state: ConnectJob["state"], id = "job"): ConnectJob => ({
  id,
  state,
  step: state,
  startedAt: 1,
  updatedAt: 2,
})

const flush = async () => {
  for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(0)
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await vi.advanceTimersByTimeAsync(0)
  if (!check()) throw new Error("timed out")
}

describe("connect job polling", () => {
  it("backs off by 1.5s, 3s, 5s, 8s and stops once the job settles", async () => {
    vi.useFakeTimers(FAKE_TIMERS)
    try {
      expect([0, 1, 2, 3, 9].map(connectJobPollDelayMs)).toEqual([1_500, 3_000, 5_000, 8_000, 8_000])
      fake.jobCalls.length = 0
      const times: number[] = []
      let polls = 0
      fake.jobHandler = (jobId) => {
        polls += 1
        times.push(Date.now())
        return Effect.succeed(job(polls >= 6 ? "done" : "uploading", jobId))
      }
      const atom = connectJobAtom("job-backoff")
      const registry = AtomRegistry.make()
      const unmount = registry.mount(atom)
      try {
        await until(() => times.length === 1)
        for (const delay of [1_500, 3_000, 5_000, 8_000, 8_000]) {
          const before = times.length
          await vi.advanceTimersByTimeAsync(delay - 1)
          await flush()
          expect(times).toHaveLength(before)
          await vi.advanceTimersByTimeAsync(1)
          await until(() => times.length === before + 1)
          expect(times[before]! - times[before - 1]!).toBe(delay)
        }
        await vi.advanceTimersByTimeAsync(20_000)
        expect(times).toHaveLength(6)
        expect(fake.jobCalls).toEqual(Array.from({ length: 6 }, () => "jwt job-backoff"))
      } finally {
        unmount()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it("pauses while hidden, resumes on visibility, and interrupts in-flight polling on unmount", async () => {
    vi.useFakeTimers(FAKE_TIMERS)
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
    try {
      fake.jobCalls.length = 0
      let started = 0
      let interrupted = 0
      fake.jobHandler = (jobId) => {
        started += 1
        if (started <= 2) return Effect.succeed(job("uploading", jobId))
        return Effect.never.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              interrupted += 1
            }),
          ),
        )
      }
      const atom = connectJobAtom("job-visibility")
      const registry = AtomRegistry.make()
      const unmount = registry.mount(atom)
      let unmounted = false
      const stop = () => {
        if (unmounted) return
        unmounted = true
        unmount()
      }
      try {
        await flush()
        expect(started).toBe(0)

        visibility.mockReturnValue("visible")
        document.dispatchEvent(new Event("visibilitychange"))
        await until(() => started === 1)

        // Hide while the first backoff timer is sleeping: the timer must pause instead of polling.
        await vi.advanceTimersByTimeAsync(500)
        visibility.mockReturnValue("hidden")
        document.dispatchEvent(new Event("visibilitychange"))
        await vi.advanceTimersByTimeAsync(10_000)
        expect(started).toBe(1)

        // Becoming visible resumes immediately, preserving the attempt count for the next backoff.
        visibility.mockReturnValue("visible")
        document.dispatchEvent(new Event("visibilitychange"))
        await until(() => started === 2)
        await vi.advanceTimersByTimeAsync(2_999)
        expect(started).toBe(2)
        await vi.advanceTimersByTimeAsync(1)
        await until(() => started === 3)

        // Unmounting interrupts the hanging request and cancels further polls.
        expect(interrupted).toBe(0)
        stop()
        await until(() => interrupted === 1)
        await vi.advanceTimersByTimeAsync(20_000)
        expect(started).toBe(3)
      } finally {
        stop()
        visibility.mockRestore()
      }
    } finally {
      vi.useRealTimers()
    }
  })
})
