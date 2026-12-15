import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as SemVer from "effect/SemVer"
import * as SemVerRange from "effect/SemVerRange"

/** Host API version for @tock/kernel + @tock/sdk. Minor bumps are additive; major bumps are breaking. */
export const TOCK_PACKAGE_API_VERSION = "1.0.0" as const

export const PACKAGE_LIMITS = {
  maxArchiveCompressedBytes: 5 * 1024 * 1024,
  maxArchiveUnpackedBytes: 12 * 1024 * 1024,
  maxEntryBytes: 1024 * 1024,
  maxArchiveEntries: 500,
  maxCompressionRatio: 100,
  maxBundleDepth: 4,
  maxPromptContextChars: 4_000,
  maxStateBytes: 256 * 1024,
  maxHookFuel: 300_000,
  maxActionFuel: 2_000_000,
  maxLoopFuel: 4_000_000,
  maxHookMemoryBytes: 16 << 20,
  maxActionMemoryBytes: 32 << 20,
  circuitBreakerConsecutiveFailures: 3,
  circuitBreakerOpenMs: 5 * 60_000,
} as const

/** Canonical package id: `@scope/name` or `name` (lowercase alphanumeric, dots, hyphens, underscores). */
const PACKAGE_ID_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,63}$/

export const PackageId = Schema.String.check(
  Schema.isPattern(PACKAGE_ID_RE, {
    title: "PackageId",
    description: "Lowercase package identifier such as @tock/memory or @alex/tock-pomodoro",
  }),
)
export type PackageId = typeof PackageId.Type

export const isPackageId = (value: string): value is PackageId => PACKAGE_ID_RE.test(value)

export const SemVerString = Schema.String.check(
  Schema.makeFilter((value) => Result.isSuccess(SemVer.parse(value)), {
    title: "SemVerString",
    description: "Strict semantic version string (e.g. 1.2.3)",
  }),
)
export type SemVerString = typeof SemVerString.Type

export const SemVerRangeString = Schema.String.check(
  Schema.makeFilter((value) => Result.isSuccess(SemVerRange.parse(value)), {
    title: "SemVerRangeString",
    description: "npm-style semantic version range (e.g. ^1.0.0)",
  }),
)
export type SemVerRangeString = typeof SemVerRangeString.Type

/** Checks whether a package's declared `apiVersion` range is compatible with the host API version. */
export const isApiVersionCompatible = (
  range: string,
  hostVersion: string = TOCK_PACKAGE_API_VERSION,
): boolean => {
  const parsedRange = SemVerRange.parse(range)
  const parsedHost = SemVer.parse(hostVersion)
  if (Result.isFailure(parsedRange) || Result.isFailure(parsedHost)) return false
  return SemVerRange.matches(parsedRange.success, parsedHost.success)
}

/** Parses `name@range` include specifiers used by Bundle manifests (e.g. `@scope/pkg@^1.0.0`). */
export const parsePackageIncludeSpec = (
  raw: string,
): Option.Option<{ readonly id: PackageId; readonly range: string }> => {
  const trimmed = raw.trim()
  if (!trimmed) return Option.none()
  const splitAt = trimmed.startsWith("@")
    ? trimmed.indexOf("@", trimmed.indexOf("/") + 1)
    : trimmed.indexOf("@")
  const id = (splitAt > 0 ? trimmed.slice(0, splitAt) : trimmed).trim()
  const range = (splitAt > 0 ? trimmed.slice(splitAt + 1) : "*").trim() || "*"
  if (!isPackageId(id)) return Option.none()
  if (Result.isFailure(SemVerRange.parse(range))) return Option.none()
  return Option.some({ id, range })
}

export const PackageKind = Schema.Literals(["in_box", "package", "bundle", "skin"])
export type PackageKind = typeof PackageKind.Type

export const PackageSource = Schema.Literals(["builtin", "marketplace", "npm", "github", "upload", "local"])
export type PackageSource = typeof PackageSource.Type

export const PackageTrust = Schema.Literals(["declarative", "sandboxed", "native"])
export type PackageTrust = typeof PackageTrust.Type

export const PackageScope = Schema.String.check(
  Schema.isPattern(/^(?:global|channel:[a-zA-Z0-9._:-]{1,128})$/),
)
export type PackageScope = typeof PackageScope.Type

export const ExclusiveSlotName = Schema.Literals([
  "agent.loop",
  "chat.transcript",
  "chat.message",
  "chat.composer",
  "chrome.sidebar",
  "theme.tokens",
  "icons.pack",
  "fonts.pack",
])
export type ExclusiveSlotName = typeof ExclusiveSlotName.Type

export const AdditiveSlotName = Schema.Literals([
  "chrome.overlay",
  "sidebar.nav",
  "rightPanel.tab",
  "message.blockRenderer",
  "tool.callView",
  "composer.action",
  "settings.section",
  "commandPalette.action",
])
export type AdditiveSlotName = typeof AdditiveSlotName.Type

export const HookEventName = Schema.Literals([
  "beforeTurn",
  "afterTurn",
  "beforeTool",
  "afterTool",
  "beforeCompact",
  "onMessage",
])
export type HookEventName = typeof HookEventName.Type

export const HookWhenMatcher = Schema.Struct({
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
  channels: Schema.optionalKey(Schema.Array(Schema.String)),
  pathGlob: Schema.optionalKey(Schema.String),
})
export type HookWhenMatcher = typeof HookWhenMatcher.Type

export const PackageHookDecl = Schema.Struct({
  id: Schema.String,
  event: HookEventName,
  export: Schema.String,
  when: Schema.optionalKey(HookWhenMatcher),
  priority: Schema.optionalKey(Schema.Int),
})
export type PackageHookDecl = typeof PackageHookDecl.Type

export const PackageToolDecl = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)),
  description: Schema.String,
  export: Schema.optionalKey(Schema.String),
  readOnly: Schema.optionalKey(Schema.Boolean),
  parameters: Schema.Record(Schema.String, Schema.Unknown),
})
export type PackageToolDecl = typeof PackageToolDecl.Type

export const PackagePromptContextDecl = Schema.Struct({
  export: Schema.String,
  maxChars: Schema.optionalKey(Schema.Int),
})
export type PackagePromptContextDecl = typeof PackagePromptContextDecl.Type

export const PackageAgentLoopDecl = Schema.Struct({
  export: Schema.String,
  supportsStreaming: Schema.optionalKey(Schema.Boolean),
})
export type PackageAgentLoopDecl = typeof PackageAgentLoopDecl.Type

export const PackagePermissions = Schema.Struct({
  storage: Schema.optionalKey(Schema.Literals(["none", "own"])),
  alarms: Schema.optionalKey(Schema.Boolean),
  notify: Schema.optionalKey(Schema.Boolean),
  fetch: Schema.optionalKey(Schema.Array(Schema.String)),
  connect: Schema.optionalKey(Schema.Array(Schema.String)),
  vault: Schema.optionalKey(Schema.Array(Schema.String)),
  actors: Schema.optionalKey(Schema.Boolean),
  llm: Schema.optionalKey(Schema.Boolean),
  mcp: Schema.optionalKey(Schema.Array(Schema.String)),
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
  webhooks: Schema.optionalKey(Schema.Boolean),
})
export type PackagePermissions = typeof PackagePermissions.Type

export const EMPTY_PERMISSIONS: PackagePermissions = {
  storage: "none",
  alarms: false,
  notify: false,
  fetch: [],
  connect: [],
  vault: [],
  actors: false,
  llm: false,
  mcp: [],
  tools: [],
  webhooks: false,
}

export const AdditiveSlotDecl = Schema.Struct({
  slot: AdditiveSlotName,
  id: Schema.String,
  export: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
})
export type AdditiveSlotDecl = typeof AdditiveSlotDecl.Type

export const ExclusiveSlotDecl = Schema.Struct({
  slot: ExclusiveSlotName,
  export: Schema.optionalKey(Schema.String),
})
export type ExclusiveSlotDecl = typeof ExclusiveSlotDecl.Type

export const PackageEntries = Schema.Struct({
  ui: Schema.optionalKey(Schema.String),
  server: Schema.optionalKey(Schema.String),
  css: Schema.optionalKey(Schema.String),
})
export type PackageEntries = typeof PackageEntries.Type

export const PackageBackendSpec = Schema.Struct({
  tools: Schema.optionalKey(Schema.Array(PackageToolDecl)),
  promptContext: Schema.optionalKey(Schema.NullOr(PackagePromptContextDecl)),
  hooks: Schema.optionalKey(Schema.Array(PackageHookDecl)),
  alarms: Schema.optionalKey(Schema.Array(Schema.String)),
  webhooks: Schema.optionalKey(Schema.Array(Schema.String)),
  agentLoop: Schema.optionalKey(Schema.NullOr(PackageAgentLoopDecl)),
})
export type PackageBackendSpec = typeof PackageBackendSpec.Type

export const PackageStateSpec = Schema.Struct({
  schemaVersion: Schema.Int,
  syncToClient: Schema.optionalKey(Schema.Boolean),
  default: Schema.optionalKey(Schema.Unknown),
})
export type PackageStateSpec = typeof PackageStateSpec.Type

export const BundlePatchSpec = Schema.Struct({
  disable: Schema.optionalKey(Schema.Array(PackageId)),
  enable: Schema.optionalKey(Schema.Array(PackageId)),
  exclusiveSlots: Schema.optionalKey(Schema.Record(Schema.String, PackageId)),
  config: Schema.optionalKey(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))),
})
export type BundlePatchSpec = typeof BundlePatchSpec.Type

export const TockManifestSection = Schema.Struct({
  apiVersion: SemVerRangeString,
  kind: Schema.optionalKey(Schema.Literals(["package", "bundle", "skin", "in_box"])),
  trust: Schema.optionalKey(PackageTrust),
  entries: Schema.optionalKey(PackageEntries),
  slots: Schema.optionalKey(
    Schema.Struct({
      additive: Schema.optionalKey(Schema.Array(AdditiveSlotDecl)),
      exclusive: Schema.optionalKey(Schema.Array(ExclusiveSlotDecl)),
    }),
  ),
  backend: Schema.optionalKey(PackageBackendSpec),
  state: Schema.optionalKey(PackageStateSpec),
  settingsSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  permissions: Schema.optionalKey(PackagePermissions),
  includes: Schema.optionalKey(Schema.Array(Schema.String)),
  patch: Schema.optionalKey(BundlePatchSpec),
})
export type TockManifestSection = typeof TockManifestSection.Type

/** Canonical root `package.json` manifest for any Tock package or bundle. */
export const PackageManifest = Schema.Struct({
  name: PackageId,
  version: SemVerString,
  description: Schema.optionalKey(Schema.String),
  license: Schema.optionalKey(Schema.String),
  author: Schema.optionalKey(Schema.Unknown),
  homepage: Schema.optionalKey(Schema.String),
  repository: Schema.optionalKey(Schema.Unknown),
  tock: TockManifestSection,
})
export type PackageManifest = typeof PackageManifest.Type

export const PackagePatchValue = Schema.Struct({
  disabled: Schema.optionalKey(Schema.Boolean),
  config: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  slotWinner: Schema.optionalKey(PackageId),
  order: Schema.optionalKey(Schema.Int),
})
export type PackagePatchValue = typeof PackagePatchValue.Type

export const PackagePatchRecord = Schema.Struct({
  scope: PackageScope,
  targetId: Schema.String,
  patch: PackagePatchValue,
  updatedAt: Schema.Number,
})
export type PackagePatchRecord = typeof PackagePatchRecord.Type

export const PackageRecord = Schema.Struct({
  id: PackageId,
  kind: PackageKind,
  source: PackageSource,
  sourceRef: Schema.NullOr(Schema.String),
  activeVersion: SemVerString,
  previousVersion: Schema.NullOr(SemVerString),
  trust: PackageTrust,
  enabled: Schema.Boolean,
  autoUpdate: Schema.Boolean,
  failureCount: Schema.Int,
  lastError: Schema.NullOr(Schema.String),
  manifest: PackageManifest,
  grantedPermissions: PackagePermissions,
  installedAt: Schema.Number,
  updatedAt: Schema.Number,
})
export type PackageRecord = typeof PackageRecord.Type

export const PackageStateSnapshot = Schema.Struct({
  packageId: PackageId,
  scope: PackageScope,
  version: Schema.Int,
  value: Schema.Unknown,
  updatedAt: Schema.Number,
})
export type PackageStateSnapshot = typeof PackageStateSnapshot.Type

export const PackageActorRecord = Schema.Struct({
  actorId: Schema.String,
  packageId: PackageId,
  label: Schema.String,
  status: Schema.Literals(["active", "paused", "archived"]),
  createdAt: Schema.Number,
})
export type PackageActorRecord = typeof PackageActorRecord.Type

export const PermissionDiff = Schema.Struct({
  added: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
  escalated: Schema.Boolean,
})
export type PermissionDiff = typeof PermissionDiff.Type

export const PackageValidationIssue = Schema.Struct({
  stage: Schema.Literals(["manifest", "static", "sandbox", "permissions"]),
  code: Schema.String,
  message: Schema.String,
  path: Schema.optionalKey(Schema.String),
})
export type PackageValidationIssue = typeof PackageValidationIssue.Type

export const PackageValidationReport = Schema.Struct({
  ok: Schema.Boolean,
  issues: Schema.Array(PackageValidationIssue),
  exports: Schema.Array(Schema.String),
  imports: Schema.Array(Schema.String),
  permissionDiff: PermissionDiff,
})
export type PackageValidationReport = typeof PackageValidationReport.Type

export const ResolvedPackageEntry = Schema.Struct({
  id: PackageId,
  kind: PackageKind,
  version: SemVerString,
  enabled: Schema.Boolean,
  degraded: Schema.Boolean,
  order: Schema.Int,
  config: Schema.Record(Schema.String, Schema.Unknown),
  manifest: PackageManifest,
  grantedPermissions: PackagePermissions,
})
export type ResolvedPackageEntry = typeof ResolvedPackageEntry.Type

export const ResolvedProfile = Schema.Struct({
  scope: PackageScope,
  epoch: Schema.Int,
  packages: Schema.Array(ResolvedPackageEntry),
  exclusiveSlots: Schema.Record(Schema.String, PackageId),
  disabledIds: Schema.Array(PackageId),
})
export type ResolvedProfile = typeof ResolvedProfile.Type

export const PackageUpdateCandidate = Schema.Struct({
  id: PackageId,
  currentVersion: SemVerString,
  latestVersion: SemVerString,
  sha256: Schema.NullOr(Schema.String),
  apiCompatible: Schema.Boolean,
  permissionDiff: PermissionDiff,
})
export type PackageUpdateCandidate = typeof PackageUpdateCandidate.Type

/** Normalizes permissions into a flat sorted capability list for deterministic diffing. */
export function flattenPermissions(perms: PackagePermissions | undefined): readonly string[] {
  if (!perms) return []
  const out: string[] = []
  if (perms.storage === "own") out.push("storage:own")
  if (perms.alarms) out.push("alarms")
  if (perms.notify) out.push("notify")
  if (perms.actors) out.push("actors")
  if (perms.llm) out.push("llm")
  if (perms.webhooks) out.push("webhooks")
  for (const host of perms.fetch ?? []) out.push(`fetch:${host}`)
  for (const target of perms.connect ?? []) out.push(`connect:${target}`)
  for (const key of perms.vault ?? []) out.push(`vault:${key}`)
  for (const server of perms.mcp ?? []) out.push(`mcp:${server}`)
  for (const tool of perms.tools ?? []) out.push(`tools:${tool}`)
  return [...new Set(out)].sort()
}

/** Computes added/removed capabilities between previously granted and requested permissions. */
export function diffPermissions(
  previous: PackagePermissions | undefined,
  next: PackagePermissions | undefined,
): PermissionDiff {
  const prevSet = new Set(flattenPermissions(previous))
  const nextList = flattenPermissions(next)
  const nextSet = new Set(nextList)
  const added = nextList.filter((cap) => !prevSet.has(cap))
  const removed = [...prevSet].filter((cap) => !nextSet.has(cap))
  return { added, removed, escalated: added.length > 0 }
}
