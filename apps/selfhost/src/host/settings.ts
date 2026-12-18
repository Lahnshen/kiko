import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import type { ComputerMode, ComputerSettings } from "@kiko/protocol/host"
import { HostRequestError } from "./errors.ts"
import { assertNotProtected, expandHome } from "./files.ts"

/** Where commands run and relative paths resolve when the settings name no folder. */
export function defaultWorkspace(env: Readonly<Record<string, string | undefined>>): string {
  return env.KIKO_WORKSPACE?.trim() || join(homedir(), "Kiko")
}

interface StoredComputerSettings {
  readonly v: 1
  readonly enabled: boolean
  readonly mode: ComputerMode
  readonly background: boolean
  /** Null means the default workspace (the fallback given to the settings functions). */
  readonly workspace: string | null
}

/** A missing file keeps access on; a file that exists but cannot be read as a valid shape keeps it off. */
const DEFAULTS: StoredComputerSettings = { v: 1, enabled: true, mode: "ask", background: false, workspace: null }
const SAFE_DEFAULTS: StoredComputerSettings = { v: 1, enabled: false, mode: "ask", background: false, workspace: null }
const MAX_WORKSPACE_LENGTH = 1024

const settingsPath = (dataDir: string) => join(dataDir, "host.json")

function isMode(value: unknown): value is ComputerMode {
  return value === "ask" || value === "auto"
}

/** Reads the stored form; a corrupt or wrongly shaped file means access stays off until the owner saves again. */
function readStored(dataDir: string): StoredComputerSettings {
  let text: string
  try {
    text = readFileSync(settingsPath(dataDir), "utf8")
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? DEFAULTS : SAFE_DEFAULTS
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return SAFE_DEFAULTS
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return SAFE_DEFAULTS
  const record = parsed as Record<string, unknown>
  if (typeof record.enabled !== "boolean") return SAFE_DEFAULTS
  if (!isMode(record.mode)) return SAFE_DEFAULTS
  if (record.background !== undefined && typeof record.background !== "boolean") return SAFE_DEFAULTS
  let workspace: string | null = null
  if (record.workspace !== undefined && record.workspace !== null && record.workspace !== "") {
    if (typeof record.workspace !== "string" || !isAbsolute(record.workspace)) return SAFE_DEFAULTS
    workspace = record.workspace
  }
  return {
    v: 1,
    enabled: record.enabled,
    mode: record.mode,
    background: typeof record.background === "boolean" ? record.background : false,
    workspace,
  }
}

/** The computer settings, with the default workspace filled in. */
export function readComputerSettings(dataDir: string, fallbackWorkspace: string): ComputerSettings {
  const stored = readStored(dataDir)
  return {
    enabled: stored.enabled,
    mode: stored.mode,
    background: stored.background,
    workspace: stored.workspace ?? fallbackWorkspace,
  }
}

function writeStored(dataDir: string, stored: StoredComputerSettings): void {
  mkdirSync(dataDir, { recursive: true })
  const target = settingsPath(dataDir)
  const tmp = `${target}.tmp`
  writeFileSync(tmp, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, target)
}

function parseWorkspace(raw: unknown): string | null {
  if (typeof raw !== "string") throw new HostRequestError("invalid_request", "workspace must be a string")
  if (raw.length > MAX_WORKSPACE_LENGTH) {
    throw new HostRequestError("invalid_request", `workspace must be at most ${MAX_WORKSPACE_LENGTH} characters`)
  }
  if (raw === "") return null
  const expanded = expandHome(raw)
  if (!isAbsolute(expanded)) {
    throw new HostRequestError("invalid_request", "workspace must be an absolute path or start with ~")
  }
  return resolve(expanded)
}

/** Validates a patch, merges it with the stored settings and writes them back. */
export function updateComputerSettings(
  dataDir: string,
  patch: unknown,
  fallbackWorkspace: string,
  protectedRoots: readonly string[] = [],
): ComputerSettings {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
    throw new HostRequestError("invalid_request", "settings must be a JSON object")
  }
  const record = patch as Record<string, unknown>
  const stored = readStored(dataDir)

  let enabled = stored.enabled
  if (Object.hasOwn(record, "enabled")) {
    if (typeof record.enabled !== "boolean") throw new HostRequestError("invalid_request", "enabled must be true or false")
    enabled = record.enabled
  }

  let mode = stored.mode
  if (Object.hasOwn(record, "mode")) {
    if (!isMode(record.mode)) throw new HostRequestError("invalid_request", 'mode must be "ask" or "auto"')
    mode = record.mode
  }

  let background = stored.background
  if (Object.hasOwn(record, "background")) {
    if (typeof record.background !== "boolean") {
      throw new HostRequestError("invalid_request", "background must be true or false")
    }
    background = record.background
  }
  // Background use only exists in "auto" mode: going back to asking turns it off, so a later switch starts from off.
  if (mode === "ask") background = false

  let workspace = stored.workspace
  if (Object.hasOwn(record, "workspace")) {
    workspace = parseWorkspace(record.workspace)
    if (workspace !== null) assertNotProtected(workspace, protectedRoots)
  }

  const next: StoredComputerSettings = { v: 1, enabled, mode, background, workspace }
  writeStored(dataDir, next)
  return { enabled, mode, background, workspace: workspace ?? fallbackWorkspace }
}
