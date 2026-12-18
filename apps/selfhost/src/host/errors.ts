import { HOST_FAILURE_STATUS, type HostFailureCode } from "@kiko/protocol/host"

/** A request the host refused for a known reason; the handler turns it into a HostFailure. */
export class HostRequestError extends Error {
  override readonly name = "HostRequestError"
  readonly code: HostFailureCode

  constructor(code: HostFailureCode, message: string) {
    super(message)
    this.code = code
  }

  get status(): number {
    return HOST_FAILURE_STATUS[this.code]
  }
}
