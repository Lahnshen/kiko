export const ARTIFACT_RUNTIME_VERSION = "1"

export const ARTIFACT_LIMITS = {
  maxFiles: 64,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
  maxTitleLength: 140,
  maxDescriptionLength: 500,
  maxStateValueBytes: 128 * 1024,
  maxRecordValueBytes: 128 * 1024,
  maxRecordsPerQuery: 200,
  maxDatasetSnapshotBytes: 1024 * 1024,
  maxEventWindow: 200,
} as const

export const PINNED_RUNTIME_IMPORTS = [
  "preact",
  "preact/hooks",
  "preact/compat",
  "@preact/signals",
  "htm",
  "@ui-sdk/web",
  "motion/mini",
  "@tock/runtime",
  "@tock/artifacts",
  "@tock/ui",
  "@tock/charts",
  "@tock/icons",
  "@tanstack/table-core",
  "@tanstack/virtual-core",
  "minisearch",
  "sortablejs",
  "marked",
  "dompurify",
  "katex",
  "sugar-high",
  "d3-dsv",
  "@dagrejs/dagre",
  "dayjs",
  "rrule",
  "three",
  "jszip",
  "qrcode",
  "valibot",
] as const

export type PinnedRuntimeImport = (typeof PINNED_RUNTIME_IMPORTS)[number]

export const UI_SDK_WEB_SUBPATHS = [
  "accordion",
  "alert-dialog",
  "autocomplete",
  "avatar",
  "button",
  "calendar",
  "carousel",
  "checkbox",
  "collapsible",
  "color-picker",
  "combobox",
  "command",
  "date-input",
  "date-picker",
  "dialog",
  "drawer",
  "field",
  "file-input",
  "hover-card",
  "image-cropper",
  "input",
  "label",
  "listbox",
  "menu",
  "menubar",
  "meter",
  "navigation-menu",
  "number-input",
  "otp-input",
  "overlays",
  "pagination",
  "password-input",
  "popover",
  "preferences",
  "progress",
  "radio",
  "rating",
  "resizable",
  "scroll-area",
  "segmented-control",
  "select",
  "separator",
  "slider",
  "switch",
  "tabs",
  "textarea",
  "time-input",
  "timeline",
  "toast",
  "toggle",
  "token-input",
  "toolbar",
  "tooltip",
  "tree",
  "trigger-menu",
  "waterfall",
] as const

export const UI_SDK_SUBPATH_SET: ReadonlySet<string> = new Set(UI_SDK_WEB_SUBPATHS)

export function isPinnedRuntimeImport(specifier: string): boolean {
  if ((PINNED_RUNTIME_IMPORTS as readonly string[]).includes(specifier)) return true
  if (specifier.startsWith("@ui-sdk/web/")) {
    const sub = specifier.slice("@ui-sdk/web/".length)
    return UI_SDK_SUBPATH_SET.has(sub)
  }
  return false
}

export type ArtifactLifecycle = "active" | "archived" | "deleted"
export type ArtifactLayoutHint = "inline" | "split" | "full" | "auto"
export type ArtifactRefreshMode = "frozen" | "live" | "follow_releases"
export type ArtifactStateScope = "personal" | "shared" | "draft"
export type ArtifactThemeMode = "lighter" | "moss"
export type ArtifactSurfaceMode = "transparent" | "standalone"

export interface ArtifactPermissions {
  readonly stateScopes: readonly ArtifactStateScope[]
  readonly datasets: readonly string[]
  readonly actions: readonly string[]
  readonly filesPick?: boolean
  readonly export?: boolean
  readonly navigate?: boolean
}

export interface ArtifactDatasetSlotSpec {
  readonly slot: string
  readonly description?: string
  readonly fields?: readonly string[]
}

export interface ArtifactActionSpec {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: Readonly<Record<string, unknown>>
  readonly readOnly?: boolean
  readonly requiresApproval?: boolean
}

export interface ArtifactAllowedMcpSpec {
  readonly server: string
  readonly tools?: readonly string[]
}

export interface ArtifactMcpGrantRecord {
  readonly id: string
  readonly artifactId: string
  readonly server: string
  readonly tools: readonly string[] | null
  readonly grantedBy: string
  readonly grantedAt: number
  readonly revokedAt: number | null
}

export interface ArtifactErrorRecord {
  readonly id: string
  readonly artifactId: string
  readonly revisionId: string
  readonly revisionNumber: number
  readonly message: string
  readonly stack: string | null
  readonly phase: "load" | "render" | "runtime"
  readonly source: string
  readonly selfHealQueued: boolean
  readonly createdAt: number
}

export type ArtifactPublicationMode = "view" | "submit"
export interface ArtifactCronTriggerSpec {
  readonly key: string
  readonly schedule: string
  readonly timezone?: string
  readonly action: string
  readonly input?: Readonly<Record<string, unknown>>
  readonly enabled?: boolean
}

export interface ArtifactWebhookTriggerSpec {
  readonly key: string
  readonly action: string
  readonly description?: string
  readonly filterScript?: string
  readonly enabled?: boolean
}

export interface ArtifactTriggersSpec {
  readonly crons?: readonly ArtifactCronTriggerSpec[]
  readonly webhooks?: readonly ArtifactWebhookTriggerSpec[]
}

export interface ArtifactRequirementsSpec {
  readonly mcpServers?: readonly string[]
  readonly secrets?: readonly string[]
}

export interface ArtifactManifest {
  readonly entry: string
  readonly serverEntry?: string
  readonly slug?: string
  readonly runtimeVersion: string
  readonly title: string
  readonly description?: string
  readonly layout?: ArtifactLayoutHint
  readonly datasets?: readonly ArtifactDatasetSlotSpec[]
  readonly actions?: readonly ArtifactActionSpec[]
  readonly allowedMcp?: readonly ArtifactAllowedMcpSpec[]
  readonly triggers?: ArtifactTriggersSpec
  readonly requirements?: ArtifactRequirementsSpec
  readonly permissions: ArtifactPermissions
}

export interface ArtifactMissingRequirements {
  readonly mcpServers: readonly string[]
  readonly secrets: readonly string[]
}

export interface ArtifactBundleSchemaMigration {
  readonly version: number
  readonly sqlHash: string
  readonly appliedAt: number
}

export interface ArtifactBundleManifest {
  readonly format: "tockapp.v1"
  readonly version: 1
  readonly exportedAt: string
  readonly title: string
  readonly description: string
  readonly entry: string
  readonly layout: ArtifactLayoutHint
  readonly runtimeVersion: string
  readonly manifest: ArtifactManifest
  readonly triggers: ArtifactTriggersSpec
  readonly requirements: {
    readonly mcpServers: readonly string[]
    readonly secrets: readonly string[]
  }
  readonly schemaMigrations?: {
    readonly statements: readonly string[]
    readonly history: readonly ArtifactBundleSchemaMigration[]
  }
}

export interface ArtifactRecordItem {
  readonly id: string
  readonly collection: string
  readonly data: unknown
  readonly sortKey: string | null
  readonly version: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly receiptId?: string
}

export interface ArtifactDbQueryOptions {
  readonly limit?: number
  readonly offset?: number
  readonly order?: "asc" | "desc"
  readonly prefix?: string
  readonly filter?: Readonly<Record<string, unknown>>
}

export type ArtifactFileMap = Readonly<Record<string, string>>

export type ArtifactPatchOp =
  | { readonly kind: "create"; readonly path: string; readonly content: string }
  | { readonly kind: "replace"; readonly path: string; readonly content: string }
  | {
      readonly kind: "patch"
      readonly path: string
      readonly find: string
      readonly replace: string
      readonly all?: boolean
    }
  | { readonly kind: "delete"; readonly path: string }
  | { readonly kind: "rename"; readonly from: string; readonly to: string }

export type ArtifactValidationCode =
  | "syntax_error"
  | "unsupported_syntax"
  | "disallowed_import"
  | "unknown_export"
  | "unresolved_relative_import"
  | "circular_import"
  | "missing_entry"
  | "missing_default_export"
  | "invalid_path"
  | "budget_exceeded"
  | "invalid_manifest"
  | "undeclared_dataset"
  | "undeclared_action"
  | "invalid_permission"

export interface ArtifactValidationIssue {
  readonly code: ArtifactValidationCode
  readonly message: string
  readonly path?: string
  readonly line?: number
  readonly column?: number
  readonly specifier?: string
  readonly suggestion?: string
}

export type ArtifactValidationResult =
  | {
      readonly ok: true
      readonly imports: readonly string[]
      readonly totalBytes: number
      readonly fileCount: number
    }
  | {
      readonly ok: false
      readonly issues: readonly ArtifactValidationIssue[]
    }

export interface ArtifactProvenance {
  readonly kind: "prompt" | "visual_promotion" | "html_promotion" | "workspace" | "fork" | "bundle_import"
  readonly sourceId?: string
  readonly sourceThreadId?: string
  readonly note?: string
}

export interface ArtifactRecord {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly sourceThreadId: string | null
  readonly provenance: ArtifactProvenance | null
  readonly draftRevisionId: string | null
  readonly activeRevisionId: string | null
  readonly revisionNumber: number
  readonly lifecycle: ArtifactLifecycle
  readonly runtimeVersion: string
  readonly layout: ArtifactLayoutHint
  readonly createdAt: number
  readonly updatedAt: number
}

export interface ArtifactRevisionSummary {
  readonly id: string
  readonly artifactId: string
  readonly revisionNumber: number
  readonly parentRevisionId: string | null
  readonly manifestDigest: string
  readonly entry: string
  readonly runtimeVersion: string
  readonly author: string
  readonly reason: string
  readonly fileCount: number
  readonly totalBytes: number
  readonly createdAt: number
}

export interface ArtifactRevisionDetail extends ArtifactRevisionSummary {
  readonly manifest: ArtifactManifest
  readonly files: ArtifactFileMap
}

export interface ArtifactStateEntry {
  readonly artifactId: string
  readonly scope: ArtifactStateScope
  readonly principal: string
  readonly version: number
  readonly value: unknown
  readonly updatedAt: number
}

export type ArtifactStatePatchResult =
  | {
      readonly ok: true
      readonly version: number
      readonly value: unknown
      readonly updatedAt: number
      readonly eventSeq?: number
    }
  | {
      readonly ok: false
      readonly error: "state_value_too_large"
    }
  | {
      readonly ok: false
      readonly conflict: true
      readonly currentVersion: number
      readonly currentValue: unknown
    }

export interface ArtifactDatasetRecord {
  readonly id: string
  readonly artifactId: string
  readonly slot: string
  readonly schemaVersion: number
  readonly sequence: number
  readonly snapshot: unknown
  readonly cursor: string | null
  readonly lastCheckedAt: number | null
  readonly lastSuccessAt: number | null
  readonly lastError: string | null
  readonly freshnessMs: number | null
  readonly updatedAt: number
}

export type ArtifactBindingTrigger =
  | { readonly kind: "routine"; readonly routineId: string }
  | { readonly kind: "webhook"; readonly webhookId: string }
  | { readonly kind: "manual" }

export interface ArtifactBindingRecord {
  readonly id: string
  readonly artifactId: string
  readonly datasetSlot: string
  readonly trigger: ArtifactBindingTrigger
  readonly selectedFields: readonly string[]
  readonly transformScript: string | null
  readonly enabled: boolean
  readonly pausedReason: string | null
  readonly failureCount: number
  readonly lastRunAt: number | null
  readonly lastSuccessAt: number | null
  readonly lastError: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

export interface ArtifactDatasetProjection {
  readonly slot: string
  readonly allowedFields: readonly string[]
}

export interface ArtifactPublicationRecord {
  readonly id: string
  readonly artifactId: string
  readonly revisionId: string
  readonly title: string
  readonly refreshMode: ArtifactRefreshMode
  readonly mode: ArtifactPublicationMode
  readonly submitCollections: readonly string[]
  readonly readCollections: readonly string[]
  readonly wakeAgent: boolean
  readonly projections: readonly ArtifactDatasetProjection[]
  readonly allowRemix: boolean
  readonly allowDownload: boolean
  readonly expiresAt: number | null
  readonly revokedAt: number | null
  readonly revocationEpoch: number
  readonly accessCount: number
  readonly lastAccessedAt: number | null
  readonly createdAt: number
}

export interface ArtifactPublicPayload {
  readonly publicationId: string
  readonly artifactId: string
  readonly revisionId: string
  readonly revisionNumber: number
  readonly title: string
  readonly refreshMode: ArtifactRefreshMode
  readonly mode: ArtifactPublicationMode
  readonly submitCollections: readonly string[]
  readonly readCollections: readonly string[]
  readonly manifest: ArtifactManifest
  readonly files: ArtifactFileMap
  readonly datasets: Readonly<Record<string, { readonly sequence: number; readonly snapshot: unknown; readonly updatedAt: number }>>
  readonly allowRemix: boolean
  readonly allowDownload: boolean
  readonly publishedAt: number
}

export interface ArtifactLibraryItem {
  readonly artifactId: string
  readonly pinned: boolean
  readonly pinOrder: number | null
  readonly lastOpenedAt: number | null
  readonly lastView: string | null
}

export interface ArtifactActionReceipt {
  readonly id: string
  readonly artifactId: string
  readonly actionName: string
  readonly requestId: string
  readonly status: "completed" | "rejected" | "pending_approval" | "failed"
  readonly result: unknown
  readonly error: string | null
  readonly durationMs?: number
  readonly logs?: readonly string[]
  readonly createdAt: number
}

export interface ArtifactRuntimeCatalog {
  readonly runtimeVersion: string
  readonly pinnedImports: readonly string[]
  readonly uiSdkVersion: string
  readonly uiSdkElements: readonly string[]
  readonly uiComponents: readonly string[]
  readonly chartComponents: readonly string[]
  readonly iconLibrary: {
    readonly importSpecifier: string
    readonly renderer: string
    readonly count: number
    readonly sampleIcons: readonly string[]
  }
  readonly typographyRules: {
    readonly ui: string
    readonly headings: string
    readonly mono: string
  }
  readonly motionExports: readonly string[]
  readonly yukiTokenHints: readonly string[]
  readonly layoutHelpers?: readonly string[]
  readonly uiSubExports?: Readonly<Record<string, readonly string[]>>
  readonly examples: Readonly<Record<string, string>>
}

const SAFE_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/

export function normalizeArtifactPath(raw: string): string | null {
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "")
  if (!trimmed || trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.includes("\0")) {
    return null
  }
  const parts = trimmed.split("/")
  for (const part of parts) {
    if (!part || part === "." || part === ".." || !SAFE_PATH_SEGMENT.test(part)) {
      return null
    }
  }
  return parts.join("/")
}

export function projectDatasetValue(value: unknown, allowedFields: readonly string[]): unknown {
  if (allowedFields.length === 0) return null
  const allow = new Set(allowedFields)
  if (allow.has("*")) return value
  const pickRecord = (item: unknown): unknown => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(item)) {
      if (allow.has(k)) out[k] = v
    }
    return out
  }
  if (Array.isArray(value)) {
    return value.map(pickRecord)
  }
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>
    if (Array.isArray(rec.items)) {
      const projected = pickRecord(rec) as Record<string, unknown>
      if (allow.has("items")) {
        projected.items = rec.items.map(pickRecord)
      } else {
        const mappedItems = rec.items.map(pickRecord)
        const hasProjectedItemFields = mappedItems.some(
          (entry) => entry !== null && typeof entry === "object" && Object.keys(entry as Record<string, unknown>).length > 0,
        )
        if (hasProjectedItemFields) {
          projected.items = mappedItems
        }
      }
      return projected
    }
    return pickRecord(rec)
  }
  return value
}
