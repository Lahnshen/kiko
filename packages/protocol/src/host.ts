/**
 * The computer a self-hosted server runs on, as the backend uses it.
 *
 * On a self-hosted server the runner gives the Worker one extra binding, `SELFHOST` (a Miniflare service binding), a service only that Worker can
 * call: it runs commands, reads and writes files, and updates Kiko, on the machine itself. On Cloudflare the binding
 * does not exist and none of this is offered.
 *
 * The same API reaches the owner: the Worker answers `/api/v1/host/<path>` (after its usual owner check) by passing
 * the request on to the binding at `HOST_BINDING_ORIGIN + <path>`. Every answer is JSON: `{ ok: true, ...result }`
 * or a `HostFailure` with a matching HTTP status.
 */

export const HOST_BINDING_ORIGIN = "http://kiko-host"
/** The Worker binding's name. */
export const HOST_BINDING = "SELFHOST"
/** The owner's routes on the backend: `HOST_OWNER_PREFIX + HOST_API.x`. */
export const HOST_OWNER_PREFIX = "/api/v1/host"

export const HOST_API = {
  /** `GET` → `HostInfo`. */
  info: "/info",
  /** `POST ExecRequest` → `ExecResult`. */
  exec: "/exec",
  /**
   * `POST ExecCancelRequest` → `{ cancelled: boolean }`: stops the running command started with that `id`. The runner
   * cannot see a cancelled fetch through the Worker binding, so a stopped tool call says so explicitly.
   */
  cancel: "/exec/cancel",
  /**
   * `POST ResolveRequest` → `ResolveResult`: where a path really leads once every symbolic link is followed. The
   * backend asks this before a file tool runs, so what the owner approves (and what counts as "inside the working
   * folder") is the place the bytes come from or go to, not the name the model wrote.
   */
  resolve: "/resolve",
  /** `POST ReadRequest` → `ReadResult`. */
  read: "/read",
  /** `POST WriteRequest` → `WriteResult`. */
  write: "/write",
  /** `POST ListRequest` → `ListResult`. */
  list: "/list",
  /** `GET` → `ComputerSettings`; `PUT ComputerSettingsPatch` → `ComputerSettings`. */
  settings: "/settings",
  /** `GET` → `{ devices: DeviceInfo[] }`. */
  devices: "/devices",
  /** `DELETE /devices/<id>` → `{ removed: boolean }`. */
  device: (id: string) => `/devices/${encodeURIComponent(id)}`,
  /** `GET` → `UpdateStatus`; `POST` starts updating to the release app.kiko.works serves → `UpdateStatus` (202). */
  update: "/update",
} as const

export type HostPlatform = "darwin" | "linux" | "win32"

/**
 * Whether Yuki asks the owner before each command or file change, or goes ahead. In "ask" mode, reads, listings and
 * copies into Kiko ask only outside the working folder.
 */
export type ComputerMode = "ask" | "auto"

export interface ComputerSettings {
  /** Off: the runner refuses every command and file request, and the tools answer that access is off. */
  readonly enabled: boolean
  readonly mode: ComputerMode
  /**
   * Whether work nobody is watching (routines, incoming email, webhooks, channels) may run commands and change files
   * in "auto" mode. Off by default: text from outside can steer that work, so it only reads inside the working folder.
   */
  readonly background: boolean
  /** Absolute path of the folder commands start in and relative paths resolve against. */
  readonly workspace: string
}

export interface ComputerSettingsPatch {
  readonly enabled?: boolean
  readonly mode?: ComputerMode
  readonly background?: boolean
  /** An absolute path (or one starting with `~`); "" goes back to the default (~/Kiko). */
  readonly workspace?: string
}

export type UpdateState = "idle" | "downloading" | "installing" | "restarting" | "failed"

export interface UpdateStatus {
  readonly state: UpdateState
  /** The release being installed (or that failed). */
  readonly targetVersion?: string
  readonly error?: string
  /** Epoch milliseconds of the last change. */
  readonly at: number
}

export interface HostInfo {
  /** The Kiko release this server runs. */
  readonly version: string
  readonly platform: HostPlatform
  readonly arch: string
  readonly hostname: string
  /** The account the server (and every command) runs as. */
  readonly user: string
  /** What commands run in: a path such as /bin/zsh, or powershell.exe. */
  readonly shell: string
  /** True when installed by the setup command, whose wrapper can swap in an update and restart. */
  readonly selfUpdate: boolean
  readonly computer: ComputerSettings
  readonly update: UpdateStatus
}

export interface ExecRequest {
  readonly command: string
  /** Relative to the workspace, or absolute; `~` is the home folder. Default: the workspace. */
  readonly cwd?: string
  /** Default `EXEC_DEFAULT_TIMEOUT_MS`, at most `EXEC_MAX_TIMEOUT_MS`. */
  readonly timeoutMs?: number
  /** The caller's name for this run (`EXEC_ID_PATTERN`), so `HOST_API.cancel` can stop it. */
  readonly id?: string
}

/** What an exec `id` may look like: a UUID or any short token. */
export const EXEC_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

export interface ExecCancelRequest {
  readonly id: string
}

export interface ExecResult {
  /** Null when the process ended by a signal or was killed for running too long. */
  readonly exitCode: number | null
  readonly signal: string | null
  readonly timedOut: boolean
  readonly stdout: string
  readonly stderr: string
  /** Output past `EXEC_OUTPUT_LIMIT_BYTES` per stream keeps its first and last parts; these say it happened. */
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
  readonly durationMs: number
  /** The absolute folder it ran in. */
  readonly cwd: string
}

export interface ResolveRequest {
  /** Relative to the workspace, or absolute; `~` is the home folder. Missing or "": the workspace. */
  readonly path?: string
}

export interface ResolveResult {
  /**
   * The absolute path with every symbolic link followed. A link that leads nowhere resolves to where it points, and
   * parts that do not exist yet are kept as written.
   */
  readonly path: string
  /** True when `path` is the working folder or inside it. */
  readonly insideWorkspace: boolean
  readonly exists: boolean
}

export interface ReadRequest {
  readonly path: string
  /**
   * Refuse with `path_changed` unless `path` is already its own resolved form (no symbolic link on the way). The
   * backend sends the path `HOST_API.resolve` gave it with this set, so the request lands exactly where it was approved.
   */
  readonly exact?: boolean
  /** Byte offset to start at. Default 0. */
  readonly offset?: number
  /** Bytes to read, at most `READ_LIMIT_BYTES`. Default: up to the limit. */
  readonly length?: number
}

export interface ReadResult {
  /** The absolute path read. */
  readonly path: string
  /** The whole file's size in bytes. */
  readonly size: number
  /** `utf8` when the bytes read are valid UTF-8 without NUL bytes, else `base64`. */
  readonly encoding: "utf8" | "base64"
  readonly content: string
  /** True when the file goes on past what was read. */
  readonly truncated: boolean
}

export interface WriteRequest {
  readonly path: string
  readonly content: string
  /** Default `utf8`. */
  readonly encoding?: "utf8" | "base64"
  /** Add to the end instead of replacing. Missing parent folders are created either way. */
  readonly append?: boolean
  /** As `ReadRequest.exact`. */
  readonly exact?: boolean
}

export interface WriteResult {
  readonly path: string
  /** The file's size after writing. */
  readonly size: number
}

export interface ListRequest {
  /** Default: the workspace. */
  readonly path?: string
  /** As `ReadRequest.exact`. */
  readonly exact?: boolean
}

export interface ListEntry {
  readonly name: string
  readonly type: "file" | "directory" | "symlink" | "other"
  readonly size: number
  readonly modifiedAt: number
}

export interface ListResult {
  readonly path: string
  /** Sorted by name; at most `LIST_LIMIT`. */
  readonly entries: readonly ListEntry[]
  readonly truncated: boolean
}

/** A browser allowed to open the encrypted tunnel to this server. */
export interface DeviceInfo {
  readonly id: string
  readonly name: string
  /** `keyFingerprint` of its public key. */
  readonly fingerprint: string
  readonly addedAt: number
  readonly lastSeenAt: number | null
}

export type HostFailureCode =
  | "computer_disabled"
  /** The path is inside Kiko's own data folder (its keys and databases), which the computer tools never touch. */
  | "protected_path"
  /** An `exact` request whose path no longer resolves to itself: a symbolic link appeared on the way. */
  | "path_changed"
  | "invalid_request"
  | "not_found"
  | "too_large"
  | "update_unavailable"
  | "update_in_progress"
  | "no_host"
  | "failed"

export interface HostFailure {
  readonly ok: false
  readonly error: HostFailureCode
  readonly message: string
}

/** HTTP status for each failure code. */
export const HOST_FAILURE_STATUS: Readonly<Record<HostFailureCode, number>> = {
  computer_disabled: 403,
  protected_path: 403,
  path_changed: 409,
  invalid_request: 400,
  not_found: 404,
  too_large: 413,
  update_unavailable: 409,
  update_in_progress: 409,
  no_host: 404,
  failed: 500,
}

export const EXEC_DEFAULT_TIMEOUT_MS = 120_000
export const EXEC_MAX_TIMEOUT_MS = 30 * 60_000
export const EXEC_OUTPUT_LIMIT_BYTES = 1024 * 1024
export const READ_LIMIT_BYTES = 5 * 1024 * 1024
export const WRITE_LIMIT_BYTES = 25 * 1024 * 1024
export const LIST_LIMIT = 1000

/** A version's numeric parts, and whether it has a pre-release suffix ("0.3.26-rc.1"); null when it is not a dotted number. */
function versionParts(version: string): { readonly numbers: readonly number[]; readonly pre: boolean } | null {
  // Build metadata after "+" never orders two versions.
  const plain = version.trim().replace(/^v/, "").split("+")[0] ?? ""
  const dash = plain.indexOf("-")
  const core = dash === -1 ? plain : plain.slice(0, dash)
  if (!/^\d{1,9}(\.\d{1,9}){0,7}$/.test(core)) return null
  return { numbers: core.split(".").map(Number), pre: dash !== -1 }
}

/**
 * True when version `a` is older than `b` ("0.3.9" before "0.3.10"; "0.4.0-rc.1" before "0.4.0"). False when they
 * are equal, when `a` is newer, and when either is not a dotted number: an update is only ever offered or installed
 * on a clear "older".
 */
export function isOlderVersion(a: string, b: string): boolean {
  const left = versionParts(a)
  const right = versionParts(b)
  if (left === null || right === null) return false
  const length = Math.max(left.numbers.length, right.numbers.length)
  for (let i = 0; i < length; i += 1) {
    const x = left.numbers[i] ?? 0
    const y = right.numbers[i] ?? 0
    if (x !== y) return x < y
  }
  return left.pre && !right.pre
}
