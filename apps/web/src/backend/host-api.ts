// @effect-diagnostics extendsNativeError:off
import {
  HOST_API,
  HOST_FAILURE_STATUS,
  HOST_OWNER_PREFIX,
  type ComputerSettings,
  type ComputerSettingsPatch,
  type DeviceInfo,
  type HostFailureCode,
  type HostInfo,
  type UpdateStatus,
} from "@kiko/protocol/host"

/** A failed host call: a refusal the server explained, or the server not being reachable at all. */
export class HostApiError extends Error {
  readonly code: HostFailureCode | "offline"
  readonly status: number | undefined

  constructor(options: { readonly code: HostFailureCode | "offline"; readonly message: string; readonly status?: number }) {
    super(options.message)
    this.name = "HostApiError"
    this.code = options.code
    this.status = options.status
  }
}

const OFFLINE_MESSAGE = "Your server is not reachable right now."
const UNREADABLE_MESSAGE = "Your server sent an answer Kiko could not read."

type JsonObject = Record<string, unknown>

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const UPDATE_STATES: ReadonlySet<string> = new Set([
  "idle",
  "downloading",
  "installing",
  "restarting",
  "failed",
])

/** Reads the computer settings; a server older than the background setting answers without it, which means off. */
const parseComputerSettings = (raw: unknown): ComputerSettings | null => {
  if (!isRecord(raw)) return null
  if (typeof raw.enabled !== "boolean") return null
  if (raw.mode !== "ask" && raw.mode !== "auto") return null
  if (typeof raw.workspace !== "string") return null
  if (raw.background !== undefined && typeof raw.background !== "boolean") return null
  return {
    enabled: raw.enabled,
    mode: raw.mode,
    background: raw.background === true,
    workspace: raw.workspace,
  }
}

const parseUpdateStatus = (raw: unknown): UpdateStatus | null => {
  if (!isRecord(raw)) return null
  if (typeof raw.state !== "string" || !UPDATE_STATES.has(raw.state)) return null
  if (typeof raw.at !== "number" || !Number.isFinite(raw.at)) return null
  if (raw.targetVersion !== undefined && typeof raw.targetVersion !== "string") return null
  if (raw.error !== undefined && typeof raw.error !== "string") return null
  return {
    state: raw.state as UpdateStatus["state"],
    at: raw.at,
    ...(typeof raw.targetVersion === "string" ? { targetVersion: raw.targetVersion } : {}),
    ...(typeof raw.error === "string" ? { error: raw.error } : {}),
  }
}

const parseHostInfo = (raw: unknown): HostInfo | null => {
  if (!isRecord(raw)) return null
  if (typeof raw.version !== "string") return null
  if (typeof raw.platform !== "string") return null
  if (typeof raw.arch !== "string") return null
  if (typeof raw.hostname !== "string") return null
  if (typeof raw.user !== "string") return null
  if (typeof raw.shell !== "string") return null
  if (typeof raw.selfUpdate !== "boolean") return null
  const computer = parseComputerSettings(raw.computer)
  if (!computer) return null
  const update = parseUpdateStatus(raw.update)
  if (!update) return null
  return {
    version: raw.version,
    platform: raw.platform as HostInfo["platform"],
    arch: raw.arch,
    hostname: raw.hostname,
    user: raw.user,
    shell: raw.shell,
    selfUpdate: raw.selfUpdate,
    computer,
    update,
  }
}

const failureCode = (raw: unknown): HostFailureCode =>
  typeof raw === "string" && Object.prototype.hasOwnProperty.call(HOST_FAILURE_STATUS, raw)
    ? (raw as HostFailureCode)
    : "failed"

const unreadable = (status: number): HostApiError =>
  new HostApiError({ code: "failed", message: UNREADABLE_MESSAGE, status })

/**
 * One call to the server's `/api/v1/host/*` API, which is same-origin (on a linked server the page's fetch sends it
 * through the encrypted tunnel). The answer's `ok` flag is stripped from the returned result.
 */
async function request(
  path: string,
  init: { readonly method: string; readonly body?: unknown },
): Promise<{ readonly status: number; readonly result: JsonObject }> {
  const headers: Record<string, string> = { accept: "application/json" }
  let body: string | undefined
  if (init.body !== undefined) {
    headers["content-type"] = "application/json"
    body = JSON.stringify(init.body)
  }
  let response: Response
  try {
    response = await fetch(`${HOST_OWNER_PREFIX}${path}`, {
      method: init.method,
      headers,
      ...(body === undefined ? {} : { body }),
    })
  } catch {
    throw new HostApiError({ code: "offline", message: OFFLINE_MESSAGE })
  }
  let text: string
  try {
    text = await response.text()
  } catch {
    throw new HostApiError({ code: "offline", message: OFFLINE_MESSAGE })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw unreadable(response.status)
  }
  if (!isRecord(parsed)) throw unreadable(response.status)
  if (parsed.ok === false) {
    const raw = parsed.error
    const code = failureCode(raw)
    const message =
      typeof parsed.message === "string" && parsed.message.trim() ? parsed.message : `Your server refused the request (HTTP ${response.status}).`
    throw new HostApiError({ code, message, status: response.status })
  }
  if (!response.ok) {
    throw new HostApiError({
      code: "failed",
      message: `Your server answered with HTTP ${response.status}.`,
      status: response.status,
    })
  }
  if (parsed.ok !== true) throw unreadable(response.status)
  const { ok: _ok, ...result } = parsed
  return { status: response.status, result }
}

/** `GET /api/v1/host/info`: what computer the server runs on and how it is set up. */
export async function getHostInfo(): Promise<HostInfo> {
  const { status, result } = await request(HOST_API.info, { method: "GET" })
  const info = parseHostInfo(result)
  if (!info) throw unreadable(status)
  return info
}

/** `PUT /api/v1/host/settings`: changes the computer settings and returns all of them. */
export async function updateComputerSettings(patch: ComputerSettingsPatch): Promise<ComputerSettings> {
  const { status, result } = await request(HOST_API.settings, { method: "PUT", body: patch })
  const settings = parseComputerSettings(result)
  if (!settings) throw unreadable(status)
  return settings
}

/** `GET /api/v1/host/devices`: the browsers allowed to open the tunnel to this server. */
export async function listDevices(): Promise<readonly DeviceInfo[]> {
  const { status, result } = await request(HOST_API.devices, { method: "GET" })
  if (!Array.isArray(result.devices)) throw unreadable(status)
  return result.devices as unknown as readonly DeviceInfo[]
}

/** `DELETE /api/v1/host/devices/<id>`: forgets a browser's device key; true when it was there. */
export async function removeDevice(id: string): Promise<boolean> {
  const { status, result } = await request(HOST_API.device(id), { method: "DELETE" })
  if (typeof result.removed !== "boolean") throw unreadable(status)
  return result.removed
}

/** `POST /api/v1/host/update`: starts updating the server to the release app.kiko.works serves. */
export async function startHostUpdate(): Promise<UpdateStatus> {
  const { status, result } = await request(HOST_API.update, { method: "POST" })
  const update = parseUpdateStatus(result)
  if (!update) throw unreadable(status)
  return update
}

/** `GET /api/v1/host/update`: where the server's updater stands right now. */
export async function getHostUpdate(): Promise<UpdateStatus> {
  const { status, result } = await request(HOST_API.update, { method: "GET" })
  const update = parseUpdateStatus(result)
  if (!update) throw unreadable(status)
  return update
}

const HEALTH_PATH = "/api/v1/health"

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const OTHER_VERSION_POLLS = 5
const OTHER_VERSION_MIN_MS = 45_000

export type WaitForVersionResult =
  | { readonly kind: "updated" }
  | { readonly kind: "other_version"; readonly version: string }
  | { readonly kind: "timeout" }

/**
 * Polls `/api/v1/health` until the server answers with `target` as its version, e.g. while a self-update restarts it.
 * Errors and mismatched versions are expected while it comes back. A server that keeps answering with the same other
 * version for 5 polls and at least 45 seconds has rolled back instead of restarting into the new version.
 */
export async function waitForVersion(
  target: string,
  options: { readonly timeoutMs?: number; readonly intervalMs?: number } = {},
): Promise<WaitForVersionResult> {
  const { timeoutMs = 180_000, intervalMs = 2_000 } = options
  const startedAt = Date.now()
  const deadline = startedAt + timeoutMs
  let otherVersion: string | null = null
  let sameOtherPolls = 0
  const clearOther = () => {
    otherVersion = null
    sameOtherPolls = 0
  }
  for (;;) {
    try {
      const response = await fetch(HEALTH_PATH, { cache: "no-store", headers: { accept: "application/json" } })
      if (response.ok) {
        const body: unknown = await response.json()
        if (isRecord(body) && typeof body.version === "string") {
          if (body.version === target) return { kind: "updated" }
          if (body.version === otherVersion) sameOtherPolls += 1
          else {
            otherVersion = body.version
            sameOtherPolls = 1
          }
          if (sameOtherPolls >= OTHER_VERSION_POLLS && Date.now() - startedAt >= OTHER_VERSION_MIN_MS) {
            return { kind: "other_version", version: body.version }
          }
        } else {
          clearOther()
        }
      } else {
        clearOther()
      }
    } catch {
      clearOther()
      // The server is restarting; keep polling until the deadline.
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) return { kind: "timeout" }
    await sleep(Math.min(intervalMs, remaining))
  }
}
