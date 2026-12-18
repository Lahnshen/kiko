import type { SelfHostedPairingState } from "@kiko/protocol"

let last: Promise<unknown> = Promise.resolve()

/**
 * Runs tasks one at a time, in the order they were sent: a task starts only after the one before it has settled, and
 * a rejected task does not block the ones after it.
 */
export function inOrder<A>(task: () => Promise<A>): Promise<A> {
  const result = last.then(task)
  last = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

/** True when a pairing is still waiting for the command to be run, and its code has expired. */
export function expiredWithoutAnswer(state: SelfHostedPairingState, expiresAt: number, now: number): boolean {
  return state === "waiting" && now > expiresAt
}
