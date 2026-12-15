import * as Schema from "effect/Schema"
import { RequestError } from "~/backend/connection-model"

/** A rejection handler for one expected failure: it is dropped, anything else is rethrown (and reported if unhandled). */
export const unless =
  (isExpected: (error: unknown) => boolean) =>
  (error: unknown): undefined => {
    if (isExpected(error)) return undefined
    throw error
  }

/** The backend refused or could not be reached; the caller already shows the failure where it happened. */
export const isRequestError = Schema.is(RequestError)

/** A browser API refused the operation (EncodingError, NotAllowedError, AbortError, …). */
export const isDomException = (error: unknown): boolean => error instanceof DOMException

/** Reports a failure the UI already degrades around (a missing size, an unresolved link) and answers `null`. */
export const reportAndNull = (error: unknown): null => {
  reportError(error)
  return null
}
