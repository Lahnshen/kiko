import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { statSync } from "node:fs"
import { userInfo } from "node:os"
import { basename } from "node:path"
import {
  EXEC_DEFAULT_TIMEOUT_MS,
  EXEC_MAX_TIMEOUT_MS,
  EXEC_OUTPUT_LIMIT_BYTES,
  type ExecRequest,
  type ExecResult,
} from "@kiko/protocol/host"
import { HostRequestError } from "./errors.ts"
import { assertNotProtected, ensureWorkspace, resolvePath } from "./files.ts"

/** Environment variables a command never sees: secrets of the runner and the backend. */
export const SCRUBBED_ENV = [
  "KIKO_ACCESS_KEY",
  "VAULT_MASTER_KEY",
  "KIKO_RELAY_KEY",
  "KIKO_SUPERVISED",
  "KIKO_PAIR",
  "OPENCODE_API_KEY",
  "GITHUB_TOKEN",
  "COMPOSIO_API_KEY",
  "VAPID_PRIVATE_KEY",
  "WEBHOOK_EDGE_SECRET",
  "WEBHOOK_SECRETS_JSON",
] as const

const MAX_COMMAND_LENGTH = 100_000
const MAX_CONCURRENT_COMMANDS = 8
const KILL_GRACE_MS = 3_000
const KILL_FALLBACK_MS = 1_000
const CLOSE_GRACE_MS = 250
const MIN_TIMEOUT_MS = 1_000
const WINDOWS_ENCODED_COMMAND_LIMIT = 30_000

let activeCommands = 0

/** The PowerShell script for one command: sets UTF-8 output and keeps native exit codes and failures. */
export function windowsCommandScript(command: string): string {
  return (
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false\n$global:LASTEXITCODE = 0\n" +
    command +
    "\n$kikoOk = $?\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nif (-not $kikoOk) { exit 1 }\nexit 0\n"
  )
}

/** Encodes a PowerShell script the way `-EncodedCommand` expects: base64 of UTF-16LE. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64")
}

/** Refuses a command whose encoded PowerShell script is longer than Windows accepts on one command line. */
export function assertWindowsCommandFits(command: string): void {
  if (encodePowerShell(windowsCommandScript(command)).length > WINDOWS_ENCODED_COMMAND_LIMIT) {
    throw new HostRequestError(
      "invalid_request",
      "This command is too long to run on Windows in one go. Save it as a script file and run that.",
    )
  }
}

/** True when a shell path is present and is not a nologin or false stub. */
export function isUsableShell(shell: string | null | undefined): shell is string {
  if (typeof shell !== "string" || shell.trim() === "") return false
  const name = basename(shell)
  return name !== "nologin" && name !== "false"
}

/** Picks the account shell, then $SHELL, skipping nologin and false stubs, else /bin/sh. */
export function chooseShell(
  accountShell: string | null | undefined,
  envShell: string | null | undefined,
): string {
  if (isUsableShell(accountShell)) return accountShell
  if (isUsableShell(envShell)) return envShell
  return "/bin/sh"
}

/** What commands run in: the user's login shell, or PowerShell on Windows. */
export function hostShell(): string {
  if (process.platform === "win32") return "powershell.exe"
  let shell: string | null = null
  try {
    shell = userInfo().shell
  } catch {
    shell = null
  }
  return chooseShell(shell, process.env.SHELL)
}

function commandEnv(): Record<string, string> {
  const windows = process.platform === "win32"
  const scrubFor = (name: string) => (windows ? name.toUpperCase() : name)
  const scrubbed = new Set<string>(SCRUBBED_ENV.map(scrubFor))
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (scrubbed.has(scrubFor(name))) continue
    env[name] = value
  }
  env.NO_COLOR = "1"
  env.PAGER = "cat"
  env.GIT_PAGER = "cat"
  env.GIT_TERMINAL_PROMPT = "0"
  return env
}

interface OutputCollector {
  push(chunk: Buffer): void
  finish(): { text: string; truncated: boolean }
}

/** Keeps the first and last half of a stream's bytes once it grows past the limit. */
function createOutputCollector(): OutputCollector {
  const half = Math.floor(EXEC_OUTPUT_LIMIT_BYTES / 2)
  const headParts: Buffer[] = []
  let headLength = 0
  let tailParts: Buffer[] = []
  let tailLength = 0
  let total = 0

  const pushTail = (part: Buffer) => {
    if (part.length === 0) return
    if (part.length >= half) {
      tailParts = [Buffer.from(part.subarray(part.length - half))]
      tailLength = half
      return
    }
    tailParts.push(part)
    tailLength += part.length
    while (tailLength > half) {
      const excess = tailLength - half
      const first = tailParts[0]!
      if (first.length <= excess) {
        tailParts.shift()
        tailLength -= first.length
      } else {
        tailParts[0] = first.subarray(excess)
        tailLength -= excess
      }
    }
  }

  return {
    push(chunk: Buffer) {
      total += chunk.length
      let offset = 0
      if (headLength < half) {
        const take = Math.min(half - headLength, chunk.length)
        headParts.push(chunk.subarray(0, take))
        headLength += take
        offset = take
      }
      if (offset < chunk.length) pushTail(chunk.subarray(offset))
    },
    finish() {
      const head = Buffer.concat(headParts, headLength)
      if (total <= EXEC_OUTPUT_LIMIT_BYTES) {
        const full = Buffer.concat([head, ...tailParts], headLength + tailLength)
        return { text: full.toString("utf8"), truncated: false }
      }
      const omitted = total - headLength - tailLength
      const marker = Buffer.from(`\n… [${omitted} bytes omitted] …\n`, "utf8")
      const kept = Buffer.concat([head, marker, ...tailParts])
      return { text: kept.toString("utf8"), truncated: true }
    },
  }
}

function killCommandTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
    return
  }
  try {
    // A negative pid signals the whole process group (the shell and everything it started).
    process.kill(-child.pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // The process is already gone.
    }
  }
}

function spawnCommand(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<ExecResult> {
  const startedAt = Date.now()
  return new Promise<ExecResult>((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new HostRequestError("failed", "cancelled"))
      return
    }
    let settled = false
    let timedOut = false
    let aborted = false
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let closeTimer: ReturnType<typeof setTimeout> | undefined
    let killFallbackTimer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined

    const settle = (action: () => void) => {
      if (settled) return
      settled = true
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      if (closeTimer !== undefined) clearTimeout(closeTimer)
      if (killFallbackTimer !== undefined) clearTimeout(killFallbackTimer)
      if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort)
      action()
    }

    const stdoutCollector = createOutputCollector()
    const stderrCollector = createOutputCollector()
    let child: ChildProcess | null = null

    const destroyPipes = () => {
      child?.stdout?.destroy()
      child?.stderr?.destroy()
    }

    const finish = (code: number | null, terminationSignal: NodeJS.Signals | null) => {
      settle(() => {
        const stdout = stdoutCollector.finish()
        const stderr = stderrCollector.finish()
        resolvePromise({
          exitCode: timedOut || aborted || terminationSignal !== null ? null : code,
          signal: terminationSignal ?? (aborted ? "SIGTERM" : null),
          timedOut,
          stdout: stdout.text,
          stderr: stderr.text,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
          durationMs: Date.now() - startedAt,
          cwd,
        })
      })
    }

    const windows = process.platform === "win32"
    child = (() => {
      try {
        if (windows) {
          return spawn(
            "powershell.exe",
            [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-EncodedCommand",
              encodePowerShell(windowsCommandScript(command)),
            ],
            { cwd, env: commandEnv(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
          )
        }
        return spawn(hostShell(), ["-lc", command], {
          cwd,
          env: commandEnv(),
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        })
      } catch (error) {
        settle(() => rejectPromise(new HostRequestError("failed", error instanceof Error ? error.message : String(error))))
        return null
      }
    })()
    if (child === null) return

    const terminate = () => {
      if (settled) return
      killCommandTree(child!, "SIGTERM")
      killTimer = setTimeout(() => {
        killTimer = undefined
        if (settled) return
        killCommandTree(child!, "SIGKILL")
        killFallbackTimer = setTimeout(() => {
          killFallbackTimer = undefined
          if (settled) return
          destroyPipes()
          finish(null, null)
        }, KILL_FALLBACK_MS)
      }, KILL_GRACE_MS)
    }

    onAbort = () => {
      if (settled || aborted) return
      aborted = true
      terminate()
    }
    if (signal !== undefined) {
      signal.addEventListener("abort", onAbort, { once: true })
      if (signal.aborted) onAbort()
    }

    child.stdout?.on("data", (chunk: Buffer) => stdoutCollector.push(chunk))
    child.stderr?.on("data", (chunk: Buffer) => stderrCollector.push(chunk))

    child.on("error", (error) => {
      destroyPipes()
      settle(() => rejectPromise(new HostRequestError("failed", error.message)))
    })

    // Settle on exit: a detached grandchild can keep the pipes open forever, so wait briefly for remaining output
    // and then close them ourselves instead of waiting for "close".
    child.on("exit", (code, terminationSignal) => {
      if (settled) return
      closeTimer = setTimeout(() => {
        closeTimer = undefined
        if (settled) return
        destroyPipes()
        finish(code, terminationSignal)
      }, CLOSE_GRACE_MS)
    })

    timeoutTimer = setTimeout(() => {
      if (settled || timedOut || aborted) return
      timedOut = true
      terminate()
    }, timeoutMs)

    child.on("close", (code, terminationSignal) => {
      finish(code, terminationSignal)
    })
  })
}

/** Runs one shell command in the workspace and resolves when it ends. */
export async function runCommand(
  request: ExecRequest,
  context: { workspace: string; protectedRoots?: readonly string[]; signal?: AbortSignal },
): Promise<ExecResult> {
  if (typeof request.command !== "string" || request.command.trim() === "") {
    throw new HostRequestError("invalid_request", "command must be a non-empty string")
  }
  if (request.command.length > MAX_COMMAND_LENGTH) {
    throw new HostRequestError("invalid_request", `command must be at most ${MAX_COMMAND_LENGTH} characters`)
  }
  if (process.platform === "win32") assertWindowsCommandFits(request.command)
  let timeoutMs = EXEC_DEFAULT_TIMEOUT_MS
  if (request.timeoutMs !== undefined) {
    if (typeof request.timeoutMs !== "number" || !Number.isFinite(request.timeoutMs)) {
      throw new HostRequestError("invalid_request", "timeoutMs must be a number")
    }
    timeoutMs = Math.min(EXEC_MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(request.timeoutMs)))
  }

  if (context.signal?.aborted) throw new HostRequestError("failed", "cancelled")

  const cwd = resolvePath(context.workspace, request.cwd ?? context.workspace)
  assertNotProtected(cwd, context.protectedRoots ?? [])
  ensureWorkspace(context.workspace)
  let isFolder = false
  try {
    isFolder = statSync(cwd).isDirectory()
  } catch {
    isFolder = false
  }
  if (!isFolder) throw new HostRequestError("invalid_request", `no such folder: ${cwd}`)

  if (activeCommands >= MAX_CONCURRENT_COMMANDS) {
    throw new HostRequestError("failed", "too many commands are running")
  }
  activeCommands++
  try {
    return await spawnCommand(request.command, cwd, timeoutMs, context.signal)
  } finally {
    activeCommands--
  }
}
