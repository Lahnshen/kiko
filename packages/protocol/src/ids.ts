import * as Schema from "effect/Schema"

/**
 * Canonical Crockford Base32 alphabet for monotonic ULIDs (no I, L, O, U).
 * Format: `<prefix>_<26-char Crockford Base32 ULID>`
 *   - 10 chars: 48-bit millisecond UTC timestamp (lexicographically sortable)
 *   - 16 chars: 80-bit cryptographic randomness (monotonic within the same millisecond)
 */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const ULID_BODY_PATTERN = "[0-9A-HJKMNP-TV-Z]{26}"

let lastTimestamp = -1
const lastRandom = new Uint8Array(10)

function encodeTime(ms: number): string {
  let value = Math.max(0, Math.floor(ms))
  const chars = Array.from<string>({ length: 10 })
  for (let i = 9; i >= 0; i--) {
    chars[i] = CROCKFORD[value % 32]!
    value = Math.floor(value / 32)
  }
  return chars.join("")
}

function encodeRandom80(bytes: Uint8Array): string {
  // 80 bits -> 16 base32 chars (5 bits each)
  const chars = Array.from<string>({ length: 16 })
  let buffer = 0
  let bits = 0
  let out = 0
  for (let i = 0; i < 10; i++) {
    buffer = (buffer << 8) | bytes[i]!
    bits += 8
    while (bits >= 5) {
      bits -= 5
      chars[out++] = CROCKFORD[(buffer >>> bits) & 31]!
    }
  }
  return chars.join("")
}

function incrementRandom80(bytes: Uint8Array): void {
  for (let i = 9; i >= 0; i--) {
    if (bytes[i]! < 255) {
      bytes[i] = bytes[i]! + 1
      return
    }
    bytes[i] = 0
  }
}

/** Generate a monotonic 26-char Crockford Base32 ULID using Web Crypto. */
function generateUlid(now = Date.now()): string {
  const ts = Math.max(0, Math.floor(now), lastTimestamp)
  if (ts === lastTimestamp) {
    incrementRandom80(lastRandom)
  } else {
    lastTimestamp = ts
    crypto.getRandomValues(lastRandom)
  }
  return `${encodeTime(ts)}${encodeRandom80(lastRandom)}`
}

/** All canonical Kiko entity ID prefixes. */
const ID_PREFIXES = {
  chat: "chat",
  agent: "agent",
  routine: "rtn",
  run: "run",
  file: "file",
  visual: "vis",
  hook: "hook",
  connector: "conn",
  plugin: "plg",
  skill: "skl",
  pipeline: "pipe",
} as const

export type IdKind = keyof typeof ID_PREFIXES
export type IdPrefix = (typeof ID_PREFIXES)[IdKind]

/** Create an Effect 4.2 Schema for a strictly prefixed ULID (`<prefix>_<26-char ULID>`). */
function prefixedIdSchema<const P extends string>(prefix: P) {
  const regex = new RegExp(`^${prefix}_${ULID_BODY_PATTERN}$`)
  return Schema.String.check(
    Schema.isPattern(regex, {
      title: `${prefix}_id`,
      description: `A prefixed ULID starting with "${prefix}_"`,
    }),
  )
}

/** Branded Effect Schemas for every canonical Kiko entity ID. */
export const ChatId = prefixedIdSchema(ID_PREFIXES.chat).pipe(Schema.brand("ChatId"))
export type ChatId = typeof ChatId.Type

export const AgentId = prefixedIdSchema(ID_PREFIXES.agent).pipe(Schema.brand("AgentId"))
export type AgentId = typeof AgentId.Type

export const RoutineId = prefixedIdSchema(ID_PREFIXES.routine).pipe(Schema.brand("RoutineId"))
export type RoutineId = typeof RoutineId.Type

export const RunId = prefixedIdSchema(ID_PREFIXES.run).pipe(Schema.brand("RunId"))
export type RunId = typeof RunId.Type

export const FileId = prefixedIdSchema(ID_PREFIXES.file).pipe(Schema.brand("FileId"))
export type FileId = typeof FileId.Type

export const VisualId = prefixedIdSchema(ID_PREFIXES.visual).pipe(Schema.brand("VisualId"))
export type VisualId = typeof VisualId.Type

export const HookId = prefixedIdSchema(ID_PREFIXES.hook).pipe(Schema.brand("HookId"))
export type HookId = typeof HookId.Type

export const ConnectorId = prefixedIdSchema(ID_PREFIXES.connector).pipe(Schema.brand("ConnectorId"))
export type ConnectorId = typeof ConnectorId.Type

export const PluginId = prefixedIdSchema(ID_PREFIXES.plugin).pipe(Schema.brand("PluginId"))
export type PluginId = typeof PluginId.Type

export const SkillId = prefixedIdSchema(ID_PREFIXES.skill).pipe(Schema.brand("SkillId"))
export type SkillId = typeof SkillId.Type

export const PipelineId = prefixedIdSchema(ID_PREFIXES.pipeline).pipe(Schema.brand("PipelineId"))
export type PipelineId = typeof PipelineId.Type

/** Generate a prefixed ULID for any Kiko entity kind. */
function makePrefixedId<const P extends string>(prefix: P, now?: number): `${P}_${string}` {
  return `${prefix}_${generateUlid(now)}`
}

export const newChatId = (now?: number): ChatId => makePrefixedId(ID_PREFIXES.chat, now) as ChatId
export const newAgentId = (now?: number): AgentId => makePrefixedId(ID_PREFIXES.agent, now) as AgentId
export const newRoutineId = (now?: number): RoutineId => makePrefixedId(ID_PREFIXES.routine, now) as RoutineId
export const newRunId = (now?: number): RunId => makePrefixedId(ID_PREFIXES.run, now) as RunId
export const newFileId = (now?: number): FileId => makePrefixedId(ID_PREFIXES.file, now) as FileId
export const newVisualId = (now?: number): VisualId => makePrefixedId(ID_PREFIXES.visual, now) as VisualId
export const newHookId = (now?: number): HookId => makePrefixedId(ID_PREFIXES.hook, now) as HookId
export const newConnectorId = (now?: number): ConnectorId => makePrefixedId(ID_PREFIXES.connector, now) as ConnectorId
export const newPluginId = (now?: number): PluginId => makePrefixedId(ID_PREFIXES.plugin, now) as PluginId
export const newSkillId = (now?: number): SkillId => makePrefixedId(ID_PREFIXES.skill, now) as SkillId
export const newPipelineId = (now?: number): PipelineId => makePrefixedId(ID_PREFIXES.pipeline, now) as PipelineId

/** Check if an arbitrary string is a valid prefixed ULID for the given prefix. */
export function isPrefixedId<const P extends string>(value: unknown, prefix: P): value is `${P}_${string}` {
  if (typeof value !== "string") return false
  return new RegExp(`^${prefix}_${ULID_BODY_PATTERN}$`).test(value)
}

/** Extract the prefix from a prefixed ULID, or null if not prefixed. */
export function parseIdPrefix(value: string): string | null {
  const idx = value.indexOf("_")
  if (idx <= 0) return null
  const prefix = value.slice(0, idx)
  const body = value.slice(idx + 1)
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(body)) return null
  return prefix
}

/** Canonical URL route builders (single source of truth across frontend & server). */
export const KIKO_ROUTES = {
  chat: (chatId: string) => `/c/${encodeURIComponent(chatId)}`,
  agent: (chatId: string, agentId: string) =>
    `/c/${encodeURIComponent(chatId)}?agent=${encodeURIComponent(agentId)}`,
  routines: () => "/routines",
  routine: (routineId: string) => `/routines/${encodeURIComponent(routineId)}`,
  routineRun: (routineId: string, runId: string) =>
    `/routines/${encodeURIComponent(routineId)}/runs/${encodeURIComponent(runId)}`,
  explore: () => "/explore",
  exploreCategory: (slug: string) => `/explore/category/${encodeURIComponent(slug)}`,
  explorePlugins: () => "/explore/plugins",
  exploreConnector: (connectorId: string) => `/explore/connectors/${encodeURIComponent(connectorId)}`,
  explorePlugin: (pluginId: string) => `/explore/plugins/${encodeURIComponent(pluginId)}`,
  exploreSkill: (skillId: string) => `/explore/skills/${encodeURIComponent(skillId)}`,
  exploreRoutine: (routineId: string) => `/explore/routines/${encodeURIComponent(routineId)}`,
} as const

/** Canonical API v1 path builders (all backend HTTP paths in one place). */
export const KIKO_API = {
  health: () => "/api/v1/health",
  auth: () => "/api/v1/auth",
  wsTicket: () => "/api/v1/auth/ws-ticket",
  ws: () => "/ws",
  files: () => "/api/v1/files",
  file: (fileId: string) => `/api/v1/files/${encodeURIComponent(fileId)}`,
  workspaceFile: (path: string) => `/api/v1/workspace/raw?path=${encodeURIComponent(path)}`,
  visual: (visualId: string) => `/api/v1/visuals/${encodeURIComponent(visualId)}`,
  hook: (hookId: string) => `/api/v1/hooks/${encodeURIComponent(hookId)}`,
  backupExport: () => "/api/v1/backup/export",
  backupImport: () => "/api/v1/backup/import",
  vitals: () => "/api/v1/vitals",
  sharedVisual: (token: string) => `/p/${encodeURIComponent(token)}`,
} as const
