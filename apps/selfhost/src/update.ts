import { execFile as nodeExecFile } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { open } from "node:fs/promises"
import { delimiter, dirname, join } from "node:path"
import { isOlderVersion, type UpdateStatus } from "@kiko/protocol/host"

/**
 * Updates this installation from the app it is linked to, started from the web app.
 * It stages the new version in `<kikoHome>/app.next`, marks it ready, and asks the runner to exit with
 * `RESTART_EXIT_CODE`; the `bin/kiko start` wrapper (install.sh / install.ps1) then swaps it in and starts it.
 */

/** EX_TEMPFAIL: "start me again". Only the wrapper that set `KIKO_SUPERVISED=1` acts on it. */
export const RESTART_EXIT_CODE = 75

const ARCHIVE = "kiko-selfhost.tar.gz"
const CHECKSUM_TIMEOUT_MS = 30_000
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000
const EXTRACT_TIMEOUT_MS = 5 * 60_000
const NPM_TIMEOUT_MS = 15 * 60_000
const MAX_ARCHIVE_BYTES = 400 * 1024 * 1024
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024
const ERROR_TAIL_CHARS = 500
const RESTART_DELAY_MS = 750
/** The wrapper's rollback window is 60 s; after 120 s the previous versions can go. */
const HOUSEKEEPING_DELAY_MS = 120_000

type ExecFileOptions = {
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly timeout?: number
  readonly maxBuffer?: number
  readonly encoding?: "utf8"
}

type ExecFileCallback = (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void

type ExecFileOverride = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
  callback: ExecFileCallback,
) => void

export interface UpdaterOptions {
  /** The linked app's origin; the only place updates come from. */
  readonly app: string
  /** The running installation's folder (holds kiko-selfhost.mjs, package.json, node_modules). */
  readonly appDir: string
  /** `$KIKO_HOME` (holds app/, app.next/, node/, bin/). */
  readonly kikoHome: string
  /** True only when started by the wrapper (`KIKO_SUPERVISED=1`); otherwise every start() refuses. */
  readonly supervised: boolean
  /** The running version (bundle.json). */
  readonly version: string
  readonly log: (line: string) => void
  /** Called once, after the new version is staged: stop serving and exit with `RESTART_EXIT_CODE`. */
  readonly onRestart: () => void
  /** For tests. */
  readonly fetch?: typeof fetch
  /** @internal For tests only: replaces Node's execFile when running tar and npm. */
  readonly execFile?: ExecFileOverride
}

export type UpdateRefusal = "update_unavailable" | "update_in_progress"

export class UpdateRefused extends Error {
  override readonly name = "UpdateRefused"
  readonly code: UpdateRefusal
  constructor(code: UpdateRefusal, message: string) {
    super(message)
    this.code = code
  }
}

export interface Updater {
  readonly status: () => UpdateStatus
  /** Starts an update in the background and returns the status it starts in. Throws `UpdateRefused`. */
  readonly start: () => UpdateStatus
}

interface ProgramResult {
  readonly stdout: string
  readonly stderr: string
}

class ProgramError extends Error {
  readonly stderr: string
  constructor(message: string, stderr: string) {
    super(message)
    this.stderr = stderr
  }
}

const defaultExecFile: ExecFileOverride = (file, args, options, callback) => {
  nodeExecFile(file, [...args], options, (error, stdout, stderr) => {
    callback(error, stdout, stderr)
  })
}

function runProgram(
  exec: ExecFileOverride,
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
): Promise<ProgramResult> {
  return new Promise((resolve, reject) => {
    exec(
      file,
      args,
      { maxBuffer: MAX_OUTPUT_BYTES, encoding: "utf8", ...options },
      (error, stdout, stderr) => {
        const out = typeof stdout === "string" ? stdout : stdout.toString("utf8")
        const err = typeof stderr === "string" ? stderr : stderr.toString("utf8")
        if (error !== null) {
          const detail = (err.trim() || error.message).slice(-ERROR_TAIL_CHARS)
          reject(new ProgramError(detail, err))
          return
        }
        resolve({ stdout: out, stderr: err })
      },
    )
  })
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.trim().slice(0, ERROR_TAIL_CHARS) || "the update failed"
}

const appBase = (app: string): string => app.replace(/\/+$/, "")

/** The first whitespace-separated 64-hex token of the checksum file. */
function parseChecksum(text: string): string | undefined {
  return text
    .split(/\s+/)
    .find((token) => /^[0-9a-fA-F]{64}$/.test(token))
    ?.toLowerCase()
}

function readTargetVersion(bundlePath: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(bundlePath, "utf8"))
  } catch {
    throw new Error("the update's bundle.json is not valid JSON")
  }
  const version =
    typeof parsed === "object" && parsed !== null && "version" in parsed
      ? (parsed as { version?: unknown }).version
      : undefined
  if (typeof version !== "string" || version.length === 0) throw new Error("the update has no version")
  return version
}

export function createUpdater(options: UpdaterOptions): Updater {
  let current: UpdateStatus = { state: "idle", at: Date.now() }
  const exec = options.execFile ?? defaultExecFile
  const doFetch = options.fetch ?? fetch
  const base = appBase(options.app)
  const nextDir = join(options.kikoHome, "app.next")
  const updateDir = join(options.kikoHome, "update.tmp")
  const log = (line: string) => {
    try {
      options.log(line)
    } catch {
      // A broken log sink must not turn a staged update into a failure.
    }
  }

  if (options.supervised) {
    const housekeeping = setTimeout(() => {
      for (const oldDir of ["app.old", "app.failed"]) {
        try {
          rmSync(join(options.kikoHome, oldDir), { recursive: true, force: true })
        } catch {
          // Leftovers are harmless; a later update or install can remove them.
        }
      }
    }, HOUSEKEEPING_DELAY_MS)
    housekeeping.unref()
  }

  async function downloadArchive(archivePath: string, expected: string): Promise<void> {
    const response = await doFetch(`${base}/selfhost/${ARCHIVE}`, {
      redirect: "error",
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    })
    if (!response.ok || response.body === null) {
      throw new Error(`could not download the update (HTTP ${response.status})`)
    }
    rmSync(updateDir, { recursive: true, force: true })
    mkdirSync(updateDir, { recursive: true })
    const hash = createHash("sha256")
    let size = 0
    const file = await open(archivePath, "w")
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        const buffer = Buffer.from(chunk)
        size += buffer.length
        if (size > MAX_ARCHIVE_BYTES) throw new Error("the update is larger than 400 MiB")
        hash.update(buffer)
        let offset = 0
        while (offset < buffer.length) {
          const { bytesWritten } = await file.write(buffer, offset, buffer.length - offset)
          offset += bytesWritten
        }
      }
    } finally {
      await file.close()
    }
    if (hash.digest("hex") !== expected) throw new Error("the download did not match its checksum")
  }

  async function installModules(): Promise<void> {
    const currentModules = join(options.appDir, "node_modules")
    let reuse = false
    if (existsSync(currentModules)) {
      try {
        reuse = readFileSync(join(options.appDir, "package.json")).equals(readFileSync(join(nextDir, "package.json")))
      } catch {
        reuse = false
      }
    }
    if (reuse) {
      writeFileSync(join(nextDir, ".reuse-modules"), "")
      return
    }
    const nodeDir = dirname(process.execPath)
    const npmCandidates = [
      join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
      join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    ]
    const npmCli = npmCandidates.find((candidate) => existsSync(candidate))
    if (npmCli === undefined) throw new Error("npm was not found next to Node")
    try {
      await runProgram(
        exec,
        process.execPath,
        [npmCli, "install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"],
        {
          cwd: nextDir,
          env: { ...process.env, PATH: `${nodeDir}${delimiter}${process.env.PATH ?? ""}` },
          timeout: NPM_TIMEOUT_MS,
        },
      )
    } catch (error) {
      const stderr = error instanceof ProgramError ? error.stderr.trim() : ""
      throw new Error(stderr ? stderr.slice(-ERROR_TAIL_CHARS) : errorMessage(error))
    }
  }

  async function performUpdate(): Promise<void> {
    let targetVersion: string | undefined
    try {
      // 1. The expected digest, from the linked app only.
      const checksumResponse = await doFetch(`${base}/selfhost/${ARCHIVE}.sha256`, {
        redirect: "error",
        signal: AbortSignal.timeout(CHECKSUM_TIMEOUT_MS),
      })
      if (!checksumResponse.ok) throw new Error("app.kiko.works sent no checksum")
      const expected = parseChecksum(await checksumResponse.text())
      if (expected === undefined) throw new Error("app.kiko.works sent no checksum")

      // 2. The archive, hashed and size-checked as it streams to disk.
      const archivePath = join(updateDir, ARCHIVE)
      await downloadArchive(archivePath, expected)

      // 3. Unpack beside the running version.
      current = { state: "installing", at: Date.now() }
      rmSync(nextDir, { recursive: true, force: true })
      mkdirSync(nextDir, { recursive: true })
      const tarExecutable =
        process.platform === "win32" ? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\tar.exe` : "tar"
      try {
        await runProgram(
          exec,
          tarExecutable,
          ["-xzf", archivePath, "-C", nextDir, "--strip-components=1", "--no-same-owner"],
          { timeout: EXTRACT_TIMEOUT_MS },
        )
      } catch (error) {
        const detail = error instanceof ProgramError ? error.message : errorMessage(error)
        throw new Error(`could not unpack the update: ${detail}`)
      }

      // 4. It must be a Kiko bundle; remember which release it is.
      if (!existsSync(join(nextDir, "kiko-selfhost.mjs")) || !existsSync(join(nextDir, "bundle.json"))) {
        throw new Error("the update is not a Kiko bundle")
      }
      targetVersion = readTargetVersion(join(nextDir, "bundle.json"))
      if (targetVersion === options.version) throw new Error(`Kiko is already on ${options.version}.`)
      if (!isOlderVersion(options.version, targetVersion)) {
        throw new Error(
          `The update on offer (${targetVersion}) is not newer than the running version (${options.version}).`,
        )
      }
      current = { state: "installing", targetVersion, at: Date.now() }

      // 5. Keep node_modules when the dependencies did not change; otherwise install them with the running Node.
      await installModules()

      // 6. Mark it ready; the wrapper swaps it in after this process exits.
      writeFileSync(join(nextDir, ".ready"), targetVersion)
      current = { state: "restarting", targetVersion, at: Date.now() }
      log(`Update to ${targetVersion} staged; restarting.`)
      setTimeout(() => {
        try {
          options.onRestart()
        } catch (error) {
          log(`Restart failed: ${errorMessage(error)}`)
        }
      }, RESTART_DELAY_MS)
    } catch (error) {
      try {
        rmSync(nextDir, { recursive: true, force: true })
      } catch {
        // Nothing more we can do about a half-extracted folder.
      }
      const message = errorMessage(error)
      current = {
        state: "failed",
        ...(targetVersion !== undefined ? { targetVersion } : {}),
        error: message,
        at: Date.now(),
      }
      log(`Update failed: ${message}`)
    } finally {
      try {
        rmSync(updateDir, { recursive: true, force: true })
      } catch {
        // A leftover download is cleaned up by the next update.
      }
    }
  }

  return {
    status: () => ({ ...current }),
    start: () => {
      if (!options.supervised) {
        throw new UpdateRefused(
          "update_unavailable",
          "This server was not installed by the setup command, so it cannot update itself. Update it the way it was installed.",
        )
      }
      if (current.state === "downloading" || current.state === "installing" || current.state === "restarting") {
        throw new UpdateRefused("update_in_progress", "An update is already running.")
      }
      current = { state: "downloading", at: Date.now() }
      void performUpdate().catch((error) => {
        // performUpdate handles its own failures; this guards against an unhandled rejection.
        const message = errorMessage(error)
        current = { state: "failed", error: message, at: Date.now() }
        log(`Update failed: ${message}`)
      })
      return { ...current }
    },
  }
}
