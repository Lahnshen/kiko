import * as Schema from "effect/Schema"

export const SlateSurface = Schema.Literals(["document", "product"])
export type SlateSurface = typeof SlateSurface.Type

export const SlateVisibility = Schema.Literals(["private", "public"])
export type SlateVisibility = typeof SlateVisibility.Type

export const SlateLifecycle = Schema.Literals(["active", "archived"])
export type SlateLifecycle = typeof SlateLifecycle.Type

export const SlateSecretBinding = Schema.Struct({
  host: Schema.String,
  header: Schema.String,
  prefix: Schema.optionalKey(Schema.String),
})
export type SlateSecretBinding = typeof SlateSecretBinding.Type

export const SlateServerConfig = Schema.Struct({
  hosts: Schema.Array(Schema.String),
  secrets: Schema.optionalKey(Schema.Record(Schema.String, SlateSecretBinding)),
  mcpServers: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type SlateServerConfig = typeof SlateServerConfig.Type

export const SlateEventSpec = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
})
export type SlateEventSpec = typeof SlateEventSpec.Type

export const SlateToolSpec = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  readOnly: Schema.optionalKey(Schema.Boolean),
  inputSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
})
export type SlateToolSpec = typeof SlateToolSpec.Type

export const SlatePromptSpec = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
})
export type SlatePromptSpec = typeof SlatePromptSpec.Type

export const SlateViewSpec = Schema.Struct({
  uri: Schema.String,
  name: Schema.String,
  description: Schema.String,
  mimeType: Schema.optionalKey(Schema.String),
})
export type SlateViewSpec = typeof SlateViewSpec.Type

export const SlateCronSpec = Schema.Struct({
  name: Schema.String,
  schedule: Schema.String,
})
export type SlateCronSpec = typeof SlateCronSpec.Type

export const SlateWebhookSpec = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  secretName: Schema.optionalKey(Schema.String),
})
export type SlateWebhookSpec = typeof SlateWebhookSpec.Type

export const SlateServerMetadata = Schema.Struct({
  config: SlateServerConfig,
  migrations: Schema.Array(Schema.String),
  events: Schema.Array(SlateEventSpec),
  tools: Schema.Array(SlateToolSpec),
  prompts: Schema.Array(SlatePromptSpec),
  cron: Schema.Array(SlateCronSpec),
  webhooks: Schema.optionalKey(Schema.Array(SlateWebhookSpec)),
  views: Schema.optionalKey(Schema.Array(SlateViewSpec)),
  hasFetch: Schema.Boolean,
})
export type SlateServerMetadata = typeof SlateServerMetadata.Type

export const SlateApp = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  title: Schema.String,
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  surface: SlateSurface,
  visibility: SlateVisibility,
  lifecycle: SlateLifecycle,
  activeVersionId: Schema.String,
  versionNumber: Schema.Int,
  sourceThreadId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  hasServer: Schema.Boolean,
  pinnedVersionId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  hasShareLink: Schema.optionalKey(Schema.Boolean),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  lastActiveAt: Schema.Number,
  archivedAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
})
export type SlateApp = typeof SlateApp.Type

export const SlateVersionSummary = Schema.Struct({
  id: Schema.String,
  appId: Schema.String,
  versionNumber: Schema.Int,
  createdAt: Schema.Number,
})
export type SlateVersionSummary = typeof SlateVersionSummary.Type

export const SlateVersionDetail = Schema.Struct({
  id: Schema.String,
  appId: Schema.String,
  versionNumber: Schema.Int,
  createdAt: Schema.Number,
  sourceFiles: Schema.Record(Schema.String, Schema.String),
  compiledFiles: Schema.Record(Schema.String, Schema.String),
  serverMeta: Schema.NullOr(SlateServerMetadata),
})
export type SlateVersionDetail = typeof SlateVersionDetail.Type

export const SlateValidationIssue = Schema.Struct({
  severity: Schema.Literals(["error", "warn"]),
  rule: Schema.String,
  path: Schema.String,
  line: Schema.optionalKey(Schema.Number),
  column: Schema.optionalKey(Schema.Number),
  message: Schema.String,
  fix: Schema.optionalKey(Schema.String),
})
export type SlateValidationIssue = typeof SlateValidationIssue.Type

export const SlateValidationResult = Schema.Struct({
  ok: Schema.Boolean,
  issues: Schema.Array(SlateValidationIssue),
})
export type SlateValidationResult = typeof SlateValidationResult.Type

export const SlateErrorRecord = Schema.Struct({
  id: Schema.String,
  appId: Schema.String,
  versionId: Schema.String,
  phase: Schema.Literals(["load", "render", "runtime", "server"]),
  message: Schema.String,
  stack: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: Schema.Number,
})
export type SlateErrorRecord = typeof SlateErrorRecord.Type

export const SlateHealthAudit = Schema.Struct({
  ok: Schema.Boolean,
  appId: Schema.String,
  versionId: Schema.String,
  viewport: Schema.Struct({
    width: Schema.Number,
    height: Schema.Number,
  }),
  errors: Schema.Array(Schema.String),
  warnings: Schema.Array(Schema.String),
  failedRequests: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      method: Schema.optionalKey(Schema.String),
      status: Schema.optionalKey(Schema.NullOr(Schema.Number)),
      error: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
  layoutIssues: Schema.Array(
    Schema.Struct({
      selector: Schema.String,
      message: Schema.String,
      severity: Schema.Literals(["error", "warn"]),
    }),
  ),
  a11ySummary: Schema.Struct({
    violations: Schema.Number,
    incomplete: Schema.Number,
    passes: Schema.Number,
  }),
})
export type SlateHealthAudit = typeof SlateHealthAudit.Type

export const SlateDelegatedTokenClaims = Schema.Struct({
  sub: Schema.String,
  actor: Schema.String,
  appId: Schema.String,
  scope: Schema.Literals(["read", "write"]),
  iat: Schema.Number,
  exp: Schema.Number,
})
export type SlateDelegatedTokenClaims = typeof SlateDelegatedTokenClaims.Type

export const SLATE_RUNTIME_VERSION = "2" as const

export const SLATE_LIMITS = {
  maxFiles: 32,
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
  maxSlugLen: 48,
  delegatedTokenTtlSeconds: 300,
  cronIdlePauseDays: 14,
  archiveIdleDays: 60,
} as const

const SLATE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/
const SLATE_PATH_CONTROL = /[\u0000-\u001f\u007f]/

const RESERVED_SLATE_SLUGS: ReadonlySet<string> = new Set([
  "www",
  "api",
  "app",
  "auth",
  "admin",
  "mcp",
  "static",
  "assets",
  "cdn",
  "mail",
])

export const SLATE_SHORT_ID_LEN = 6 as const
const SLATE_SHORT_ID_MOD = 36 ** SLATE_SHORT_ID_LEN

export const normalizeSlateSlug = (raw: string): string | null => {
  const slug = raw.trim().toLowerCase()
  if (slug.length === 0 || slug.length > SLATE_LIMITS.maxSlugLen) return null
  if (!SLATE_SLUG_PATTERN.test(slug)) return null
  if (RESERVED_SLATE_SLUGS.has(slug)) return null
  return slug
}

/** Derives a 6-char lowercase [a-z0-9] short ID from a UUID or >=12-char hex seed (~2.17B values). */
export const slateShortIdFromHex = (hex: string): string | null => {
  const cleaned = hex.replace(/[^0-9a-f]/gi, "")
  if (cleaned.length < 12) return null
  const value = Number.parseInt(cleaned.slice(0, 12), 16) % SLATE_SHORT_ID_MOD
  return value.toString(36).padStart(SLATE_SHORT_ID_LEN, "0")
}

/** Builds a DNS-safe, multi-tenant collision-resistant hybrid `<name>-<shortId>` slug. */
export const buildHybridSlateSlug = (nameOrTitle: string, shortId: string): string => {
  const suffix = shortId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, SLATE_SHORT_ID_LEN)
  const ascii = nameOrTitle
    .normalize("NFKD")
    .replace(/[^\x00-\x7f]/g, "")
    .toLowerCase()
  const maxStem = SLATE_LIMITS.maxSlugLen - (suffix.length > 0 ? suffix.length + 1 : 0)
  const rawStem = ascii
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, Math.max(1, maxStem))
    .replace(/-+$/g, "")
  const stem = rawStem.length >= 2 ? rawStem : "slate-app"
  const candidate = suffix.length > 0 ? `${stem}-${suffix}` : stem
  return normalizeSlateSlug(candidate) ?? `slate-app-${suffix || "app"}`
}

export const normalizeSlatePath = (raw: string): string | null => {
  const path = raw.trim()
  if (path.length === 0) return null
  if (path.startsWith("/") || path.endsWith("/")) return null
  if (path.includes("\\") || path.includes("..") || SLATE_PATH_CONTROL.test(path)) return null
  const segments = path.split("/")
  if (segments.some((segment) => segment.length === 0 || segment === ".")) return null
  return path
}
