import { hostname, userInfo } from "node:os"
import {
  EXEC_ID_PATTERN,
  HOST_API,
  HOST_FAILURE_STATUS,
  type ComputerSettings,
  type DeviceInfo,
  type ExecRequest,
  type HostFailureCode,
  type HostInfo,
  type HostPlatform,
  type ListRequest,
  type ReadRequest,
  type WriteRequest,
} from "@kiko/protocol/host"
import { readDevices, removeDevice } from "../identity.ts"
import { UpdateRefused, type Updater } from "../update.ts"
import { HostRequestError } from "./errors.ts"
import { runCommand, hostShell } from "./exec.ts"
import { canonicalizeProtectedRoot, list, read, resolveTarget, write } from "./files.ts"
import { readComputerSettings, updateComputerSettings } from "./settings.ts"

/**
 * "This computer" for the backend. The runner gives the Worker a service binding, `SELFHOST`, whose fetches land
 * here (paths from `HOST_API` in @kiko/protocol/host, on `HOST_BINDING_ORIGIN`): run commands, read, write and list
 * files, the computer settings, this server's accepted browsers, and updates. The Worker only routes the owner's
 * requests and the agent's tools here; this handler trusts it.
 */

export interface HostHandlerOptions {
  readonly dataDir: string
  /** Folders the computer tools refuse to touch, such as Kiko's own data and install folders. */
  readonly protectedRoots: readonly string[]
  /** The running version. */
  readonly version: string
  readonly updater: Updater
  /** Where commands run and relative paths resolve when the settings name no folder: ~/Kiko or KIKO_WORKSPACE. */
  readonly defaultWorkspace: string
  /** True when installed by the setup command, whose wrapper can swap in an update and restart. */
  readonly selfUpdate?: boolean
  /** A device was removed: close its open tunnels. */
  readonly onDeviceRemoved?: (deviceId: string) => void
}

const MAX_BODY_BYTES = 40 * 1024 * 1024
const COMPUTER_OFF_MESSAGE = "Computer access is off in Settings."

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

function failure(code: HostFailureCode, message: string): Response {
  return json(HOST_FAILURE_STATUS[code], { ok: false, error: code, message })
}

function methodNotAllowed(): Response {
  return json(405, { ok: false, error: "invalid_request", message: "method not allowed" })
}

async function readJson(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get("content-length"))
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new HostRequestError("too_large", "request body is too large")
  }
  const text = await request.text()
  if (text.length > MAX_BODY_BYTES || Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
    throw new HostRequestError("too_large", "request body is too large")
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new HostRequestError("invalid_request", "request body must be valid JSON")
  }
}

function objectBody(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HostRequestError("invalid_request", "request body must be a JSON object")
  }
  return value as Record<string, unknown>
}

function optionalNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== "number") throw new HostRequestError("invalid_request", `${key} must be a number`)
  return value
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== "string") throw new HostRequestError("invalid_request", `${key} must be a string`)
  return value
}

function optionalBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== "boolean") throw new HostRequestError("invalid_request", `${key} must be true or false`)
  return value
}

const EXEC_ID_MESSAGE = "id must be 1–64 letters, digits, - or _"

function validExecId(value: unknown): string {
  if (typeof value !== "string" || !EXEC_ID_PATTERN.test(value)) {
    throw new HostRequestError("invalid_request", EXEC_ID_MESSAGE)
  }
  return value
}

function optionalExecId(record: Record<string, unknown>): string | undefined {
  if (record.id === undefined) return undefined
  return validExecId(record.id)
}

/** Cancels a command when either the caller's request or an explicit cancel aborts it. */
function combineSignals(first: AbortSignal, second: AbortSignal): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any([first, second])
  const controller = new AbortController()
  if (first.aborted || second.aborted) {
    controller.abort()
    return controller.signal
  }
  const abort = () => controller.abort()
  first.addEventListener("abort", abort, { once: true })
  second.addEventListener("abort", abort, { once: true })
  return controller.signal
}

export function createHostHandler(options: HostHandlerOptions): (request: Request) => Promise<Response> {
  const fallbackWorkspace = options.defaultWorkspace
  const protectedRoots = options.protectedRoots.map(canonicalizeProtectedRoot)
  // Running commands by caller-chosen id, so an explicit cancel can stop one even when its fetch is gone.
  const runningExecs = new Map<string, AbortController>()

  const computerSettings = (): ComputerSettings => readComputerSettings(options.dataDir, fallbackWorkspace)

  const requireComputer = (): ComputerSettings => {
    const settings = computerSettings()
    if (!settings.enabled) throw new HostRequestError("computer_disabled", COMPUTER_OFF_MESSAGE)
    return settings
  }

  const hostInfo = (): HostInfo => {
    let user = ""
    try {
      user = userInfo().username
    } catch {
      user = process.env.USER ?? process.env.USERNAME ?? ""
    }
    return {
      version: options.version,
      platform: process.platform as HostPlatform,
      arch: process.arch,
      hostname: hostname(),
      user,
      shell: hostShell(),
      selfUpdate: options.selfUpdate ?? false,
      computer: computerSettings(),
      update: options.updater.status(),
    }
  }

  const route = async (request: Request): Promise<Response> => {
    const pathname = new URL(request.url).pathname
    const method = request.method.toUpperCase()

    switch (pathname) {
      case HOST_API.info: {
        if (method !== "GET") return methodNotAllowed()
        return json(200, { ok: true, ...hostInfo() })
      }
      case HOST_API.settings: {
        if (method === "GET") return json(200, { ok: true, ...computerSettings() })
        if (method === "PUT") {
          const patch = await readJson(request)
          const settings = updateComputerSettings(options.dataDir, patch, fallbackWorkspace, protectedRoots)
          return json(200, { ok: true, ...settings })
        }
        return methodNotAllowed()
      }
      case HOST_API.exec: {
        if (method !== "POST") return methodNotAllowed()
        const settings = requireComputer()
        const body = objectBody(await readJson(request))
        if (typeof body.command !== "string") throw new HostRequestError("invalid_request", "command must be a string")
        const id = optionalExecId(body)
        const requestBody: ExecRequest = {
          command: body.command,
          cwd: optionalString(body, "cwd"),
          timeoutMs: optionalNumber(body, "timeoutMs"),
          ...(id !== undefined ? { id } : {}),
        }
        if (id !== undefined && runningExecs.has(id)) {
          throw new HostRequestError("invalid_request", "a command with this id is running")
        }
        const controller = id === undefined ? undefined : new AbortController()
        try {
          if (id !== undefined && controller !== undefined) runningExecs.set(id, controller)
          const signal =
            controller === undefined ? request.signal : combineSignals(controller.signal, request.signal)
          const result = await runCommand(requestBody, {
            workspace: settings.workspace,
            protectedRoots,
            signal,
          })
          return json(200, { ok: true, ...result })
        } finally {
          if (id !== undefined && controller !== undefined && runningExecs.get(id) === controller) {
            runningExecs.delete(id)
          }
        }
      }
      case HOST_API.cancel: {
        if (method !== "POST") return methodNotAllowed()
        // Stopping a command is always allowed, also right after the owner switched computer access off.
        const body = objectBody(await readJson(request))
        const id = validExecId(body.id)
        const controller = runningExecs.get(id)
        if (controller === undefined) return json(200, { ok: true, cancelled: false })
        controller.abort()
        return json(200, { ok: true, cancelled: true })
      }
      case HOST_API.resolve: {
        if (method !== "POST") return methodNotAllowed()
        const settings = requireComputer()
        const body = objectBody(await readJson(request))
        const result = resolveTarget(settings.workspace, { path: optionalString(body, "path") }, protectedRoots)
        return json(200, { ok: true, ...result })
      }
      case HOST_API.read: {
        if (method !== "POST") return methodNotAllowed()
        const settings = requireComputer()
        const body = objectBody(await readJson(request))
        if (typeof body.path !== "string") throw new HostRequestError("invalid_request", "path must be a string")
        const requestBody: ReadRequest = {
          path: body.path,
          offset: optionalNumber(body, "offset"),
          length: optionalNumber(body, "length"),
          exact: optionalBoolean(body, "exact"),
        }
        const result = read(settings.workspace, requestBody, protectedRoots)
        return json(200, { ok: true, ...result })
      }
      case HOST_API.write: {
        if (method !== "POST") return methodNotAllowed()
        const settings = requireComputer()
        const body = objectBody(await readJson(request))
        if (typeof body.path !== "string") throw new HostRequestError("invalid_request", "path must be a string")
        if (typeof body.content !== "string") throw new HostRequestError("invalid_request", "content must be a string")
        const encoding = body.encoding
        if (encoding !== undefined && encoding !== "utf8" && encoding !== "base64") {
          throw new HostRequestError("invalid_request", 'encoding must be "utf8" or "base64"')
        }
        const append = body.append
        if (append !== undefined && typeof append !== "boolean") {
          throw new HostRequestError("invalid_request", "append must be true or false")
        }
        const requestBody: WriteRequest = {
          path: body.path,
          content: body.content,
          encoding,
          append,
          exact: optionalBoolean(body, "exact"),
        }
        const result = write(settings.workspace, requestBody, protectedRoots)
        return json(200, { ok: true, ...result })
      }
      case HOST_API.list: {
        if (method !== "POST") return methodNotAllowed()
        const settings = requireComputer()
        const body = objectBody(await readJson(request))
        const requestBody: ListRequest = {
          path: optionalString(body, "path"),
          exact: optionalBoolean(body, "exact"),
        }
        const result = list(settings.workspace, requestBody, protectedRoots)
        return json(200, { ok: true, ...result })
      }
      case HOST_API.devices: {
        if (method !== "GET") return methodNotAllowed()
        const devices: DeviceInfo[] = readDevices(options.dataDir).map(
          ({ id, name, fingerprint, addedAt, lastSeenAt }) => ({ id, name, fingerprint, addedAt, lastSeenAt }),
        )
        return json(200, { ok: true, devices })
      }
      case HOST_API.update: {
        if (method === "GET") return json(200, { ok: true, ...options.updater.status() })
        if (method === "POST") {
          try {
            const status = options.updater.start()
            return json(202, { ok: true, ...status })
          } catch (error) {
            if (error instanceof UpdateRefused) throw new HostRequestError(error.code, error.message)
            throw error
          }
        }
        return methodNotAllowed()
      }
      default:
        break
    }

    if (pathname.startsWith("/devices/")) {
      const rawId = pathname.slice("/devices/".length)
      if (rawId !== "" && !rawId.includes("/")) {
        if (method !== "DELETE") return methodNotAllowed()
        let id: string
        try {
          id = decodeURIComponent(rawId)
        } catch {
          throw new HostRequestError("invalid_request", "invalid device id")
        }
        const removed = removeDevice(options.dataDir, id)
        if (removed) options.onDeviceRemoved?.(id)
        return json(200, { ok: true, removed })
      }
    }

    throw new HostRequestError("not_found", `not found: ${pathname}`)
  }

  return async (request: Request): Promise<Response> => {
    try {
      return await route(request)
    } catch (error) {
      if (error instanceof HostRequestError) return failure(error.code, error.message)
      const message = error instanceof Error ? error.message : String(error)
      return failure("failed", message)
    }
  }
}
