import { invalidateQueries, useBackendMutation, useBackendQuery } from "./query-atoms"
import type {
  PluginAgentSpec,
  PluginCommandSpec,
  PluginHookSpec,
  RoutineTriggerKind,
  ThinkingLevel,
  ThreadRow,
  WorkspaceFolderEntry,
} from "@kiko/protocol"
export type { PluginAgentSpec, PluginCommandSpec, PluginHookSpec, RoutineTriggerKind }
import { callBackend } from "~/backend/calls"
import { setSkillListCache, type SkillInfo } from "./skills"
import { syncWorkspaceTreeMetadata } from "~/components/files/fileContentCache"
import { pushAppToast, setThreadModelOverride } from "./app-store"
import type {
  WorkspaceFile,
  WorkspacePathEntry,
} from "./workspace-source"
import { fileKindFromName, formatFileSize } from "./workspace-tree"
import * as Predicate from "effect/Predicate"

interface ServerFile {
  readonly id: string
  readonly name: string
  readonly mime?: string
  readonly size?: number
  readonly sessionId?: string | null
  readonly createdAt?: number
}


function toWorkspaceFile(raw: ServerFile): WorkspaceFile {
  return {
    id: raw.id,
    kind: fileKindFromName(raw.name, raw.mime),
    name: raw.name,
    meta: formatFileSize(raw.size),
    sessionId: raw.sessionId ?? null,
    size: raw.size ?? 0,
    mime: raw.mime,
    updatedAt: raw.createdAt ?? 0,
  }
}

export type CatalogSourceKind =
  | "mcp-registry"
  | "github-marketplace"
  | "github-skills"
  | "manifest-url"
  | "composio-toolkits"

export interface CatalogSourceRecord {
  readonly id: string
  readonly kind: CatalogSourceKind
  readonly label: string
  readonly url: string
  readonly enabled: boolean
  readonly etag: string | null
  readonly fetchedAt: number | null
  readonly lastError: string | null
  readonly commitSha?: string | null
  readonly autoSync?: boolean
  readonly warningCount?: number
  readonly itemCount?: number
}

export type CatalogItemKind = "connector" | "plugin" | "skill"

export interface CatalogConnectorSpec {
  readonly name: string
  readonly url: string
  readonly authMode: "headers" | "oauth" | "sse" | "none"
  readonly description: string
  readonly tools: readonly string[]
  readonly capabilities: readonly string[]
  readonly verified: boolean
  readonly host: string
  readonly logoUrl?: string
}

export interface CatalogSkillSpec {
  readonly name: string
  readonly description: string
  readonly path: string
  readonly bodyMd?: string
  readonly files?: Readonly<Record<string, string>>
}

export interface CatalogItem {
  readonly id: string
  readonly slug: string
  readonly kind: CatalogItemKind
  readonly name: string
  readonly description: string
  readonly longDescription?: string
  readonly publisher: string
  readonly verified: boolean
  readonly official: boolean
  readonly beta?: boolean
  readonly categories: readonly string[]
  readonly sourceId: string
  readonly sourceLabel: string
  readonly repoUrl?: string
  readonly docsUrl?: string
  readonly websiteUrl?: string
  readonly supportUrl?: string
  readonly privacyUrl?: string
  readonly connectorUrl?: string
  readonly authMode?: "headers" | "oauth" | "sse" | "none"
  readonly authSchemes?: readonly string[]
  readonly logoUrl?: string
  readonly toolCount?: number
  readonly tools?: readonly string[]
  readonly capabilities?: readonly string[]
  readonly tryPrompts?: readonly string[]
  readonly version?: string
  readonly listedAt?: string | number
  readonly connectors?: readonly CatalogConnectorSpec[]
  readonly skills?: readonly CatalogSkillSpec[]
  readonly files?: Readonly<Record<string, string>>
  readonly installed?: boolean
  readonly connected?: boolean
  readonly enabled?: boolean
}

export interface ManagedHubSpec {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly docsUrl: string
  readonly urlPlaceholder: string
  readonly authMode: "headers" | "oauth"
  readonly endpointUrl?: string
  readonly keyHeader?: string
  readonly keyPrefix?: string
  readonly keyLabel?: string
  readonly logoUrl?: string
  readonly connected?: boolean
}

export interface CatalogExploreParams {
  readonly query?: string
  readonly kind?: "all" | "connector" | "plugin" | "skill"
  readonly category?: string
  readonly forceRefresh?: boolean
}

export interface CatalogExploreResponse {
  readonly items: readonly CatalogItem[]
  readonly categories: readonly string[]
  readonly sources: readonly CatalogSourceRecord[]
  readonly managedHubs: readonly ManagedHubSpec[]
  readonly fetchedAt: number
}

export interface PluginRecord {
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly version: string
  readonly sourceId: string | null
  readonly repoUrl: string
  readonly commitSha: string | null
  readonly files: Readonly<Record<string, string>>
  readonly filePaths?: readonly string[]
  readonly connectors: readonly CatalogConnectorSpec[]
  readonly skills: readonly CatalogSkillSpec[]
  readonly commands?: readonly PluginCommandSpec[]
  readonly agents?: readonly PluginAgentSpec[]
  readonly hooks?: readonly PluginHookSpec[]
  readonly categories?: readonly string[]
  readonly author?: string
  readonly license?: string
  readonly keywords?: readonly string[]
  readonly homepage?: string
  readonly repository?: string
  readonly logoUrl?: string
  readonly enabled: boolean
  readonly installedAt: number
  readonly updatedAt: number
}

export interface InspectedPluginRecord {
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly version: string
  readonly author?: string
  readonly license?: string
  readonly keywords?: readonly string[]
  readonly homepage?: string
  readonly repository?: string
  readonly categories?: readonly string[]
  readonly commitSha: string | null
  readonly filePaths: readonly string[]
  readonly connectors: readonly CatalogConnectorSpec[]
  readonly skills: readonly CatalogSkillSpec[]
  readonly commands: readonly PluginCommandSpec[]
  readonly agents: readonly PluginAgentSpec[]
  readonly hooks: readonly PluginHookSpec[]
  readonly files: Readonly<Record<string, string>>
}

export interface McpServerView {
  readonly id: string
  readonly name: string
  readonly url: string
  readonly authMode: "headers" | "oauth" | "sse"
  readonly enabled: boolean
  readonly updatedAt: number
  readonly toolCount: number | null
  readonly checkedAt: number | null
  readonly lastError: string | null
  readonly lastFailureKind?: "auth" | "rate_limited" | "unreachable" | "tool" | null
  readonly allowTools?: readonly string[] | null
  readonly denyTools?: readonly string[] | null
  readonly headerNames: readonly string[]
  readonly connectionState?: string
  readonly authUrl?: string
}

export interface McpToolInfo {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: Record<string, unknown>
  readonly readOnly?: boolean
}

export interface SkillDetailRecord {
  readonly name: string
  readonly description: string
  readonly source: string
  readonly commitSha: string | null
  readonly bodyMd: string
  readonly filesJson: string
  readonly enabled: boolean
  readonly updatedAt: number
  readonly channels?: readonly string[] | null
}

export interface RoutineView {
  readonly id: string
  readonly name: string
  readonly description?: string | null
  readonly triggerKind?: RoutineTriggerKind | null
  readonly schedule: string
  readonly scheduleType: "cron" | "interval" | "delayed" | "daily" | "rrule"
  readonly prompt: string
  readonly checkScript: string | null
  readonly quietIfUnchanged: boolean
  readonly lastHash: string | null
  readonly enabled: boolean
  readonly schedulerJobId: string | null
  readonly lastRunAt: number | null
  readonly nextRunAt: number | null
  readonly updatedAt: number
  readonly channelId?: string | null
  readonly watchKind?: "script" | "url" | "mcp" | null
  readonly watchTarget?: string | null
  readonly autoDeleteOnMatch?: boolean
  readonly surfaceId?: string | null
  readonly runCount?: number
  readonly lastRunStatus?: "running" | "done" | "skipped" | "failed" | null
  readonly lastRunError?: string | null
  readonly hasActiveRun?: boolean
}

export interface RoutineRunRecord {
  readonly id: string
  readonly routineId: string
  readonly status: "running" | "done" | "skipped" | "failed"
  readonly startedAt: number
  readonly endedAt: number | null
  readonly changed: boolean
  readonly wokeModel: boolean
  readonly error: string | null
  readonly summary: string | null
  readonly sessionId: string | null
  readonly threadId?: string | null
  readonly operationId: string | null
}

export interface RoutineUpsertInput {
  readonly id?: string
  readonly name: string
  readonly description?: string | null
  readonly triggerKind?: RoutineTriggerKind | null
  readonly schedule: string
  readonly scheduleType: "cron" | "interval" | "delayed" | "daily" | "rrule"
  readonly prompt: string
  readonly checkScript: string | null
  readonly quietIfUnchanged: boolean
  readonly enabled: boolean
  readonly channelId?: string | null
  readonly watchKind?: "script" | "url" | "mcp" | null
  readonly watchTarget?: string | null
  readonly autoDeleteOnMatch?: boolean
  readonly surfaceId?: string | null
}

function callDynamicRpc<T>(tag: string, payload: Record<string, unknown>): Promise<T> {
  return (callBackend as (t: string, p: Record<string, unknown>) => Promise<unknown>)(
    tag,
    payload,
  ) as Promise<T>
}

/**
 * Canonical TanStack Query keys — first segment ALWAYS matches `SyncDomain`
 * so `live-sync.ts` invalidates the exact right queries on `domain.changed`.
 */
export interface ModelListEntry {
  readonly provider: string
  readonly id: string
  readonly name: string
  readonly reasoning: boolean
  readonly thinkingLevels: readonly string[]
  readonly contextWindow: number
  readonly cost: {
    readonly input: number
    readonly output: number
  }
}

export interface SettingsRecord {
  readonly maxSubagents?: number
  readonly model?: string | null
  readonly backgroundModel?: string | null
  readonly timezone?: string
  readonly proactiveHeartbeat?: boolean
  readonly quietHoursStart?: string | null
  readonly quietHoursEnd?: string | null
  readonly morningBriefTime?: string | null
  readonly memoryPaused?: boolean
  readonly updatedAt?: number
}

const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]

function parseThinkingLevel(value: string | undefined): ThinkingLevel | undefined {
  if (!value) return undefined
  return VALID_THINKING_LEVELS.find((level) => level === value)
}

function toModelListEntry(raw: unknown): ModelListEntry | null {
  if (!Predicate.isObject(raw)) return null
  if (typeof raw.provider !== "string" || typeof raw.id !== "string") return null
  const costRaw = Predicate.isObject(raw.cost) ? raw.cost : null
  return {
    provider: raw.provider,
    id: raw.id,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name : raw.id,
    reasoning: Boolean(raw.reasoning),
    thinkingLevels: Array.isArray(raw.thinkingLevels)
      ? raw.thinkingLevels.filter((v): v is string => typeof v === "string")
      : [],
    contextWindow: typeof raw.contextWindow === "number" ? raw.contextWindow : 0,
    cost: {
      input: costRaw && typeof costRaw.input === "number" ? costRaw.input : 0,
      output: costRaw && typeof costRaw.output === "number" ? costRaw.output : 0,
    },
  }
}

export const queryKeys = {
  files: ["files"] as const,
  models: ["models"] as const,
  settings: ["settings"] as const,
  workspaceFiles: ["workspace", "list"] as const,
  skills: ["skills"] as const,
  skillsDetail: ["skills", "detail"] as const,
  threadSearch: (query: string) => ["threads", "search", query] as const,
  subagents: (parentThreadId?: string, childThreadId?: string) =>
    ["subagents", parentThreadId ?? "", childThreadId ?? ""] as const,
  catalog: (params?: CatalogExploreParams) => ["catalog", params ?? {}] as const,
  catalogSources: ["catalog", "sources"] as const,
  plugins: ["plugins"] as const,
  mcp: ["mcp"] as const,
  mcpTools: (serverName: string) => ["mcp", "tools", serverName] as const,
  routines: ["schedules"] as const,
  routineRuns: (routineId?: string) => ["schedules", "runs", routineId ?? "all"] as const,
} as const

export function useModelsQuery() {
  return useBackendQuery({
    queryKey: queryKeys.models,
    persist: true,
    queryFn: async (): Promise<readonly ModelListEntry[]> => {
      const res = await callBackend("models.list", {})
      if (!Array.isArray(res)) return []
      const entries: ModelListEntry[] = []
      for (const item of res) {
        const parsed = toModelListEntry(item)
        if (parsed) entries.push(parsed)
      }
      return entries
    },
  })
}

export function useSettingsQuery() {
  return useBackendQuery({
    queryKey: queryKeys.settings,
    persist: true,
    queryFn: async (): Promise<SettingsRecord> => {
      const res = await callBackend("settings.get", {})
      if (!Predicate.isObject(res)) return {}
      return {
        ...(typeof res.maxSubagents === "number" ? { maxSubagents: res.maxSubagents } : {}),
        ...(typeof res.model === "string" || res.model === null ? { model: res.model } : {}),
        ...(typeof res.backgroundModel === "string" || res.backgroundModel === null
          ? { backgroundModel: res.backgroundModel }
          : {}),
        ...(typeof res.timezone === "string" ? { timezone: res.timezone } : {}),
        ...(typeof res.proactiveHeartbeat === "boolean"
          ? { proactiveHeartbeat: res.proactiveHeartbeat }
          : {}),
        ...(typeof res.quietHoursStart === "string" || res.quietHoursStart === null
          ? { quietHoursStart: res.quietHoursStart }
          : {}),
        ...(typeof res.quietHoursEnd === "string" || res.quietHoursEnd === null
          ? { quietHoursEnd: res.quietHoursEnd }
          : {}),
        ...(typeof res.morningBriefTime === "string" || res.morningBriefTime === null
          ? { morningBriefTime: res.morningBriefTime }
          : {}),
        ...(typeof res.memoryPaused === "boolean" ? { memoryPaused: res.memoryPaused } : {}),
        ...(typeof res.updatedAt === "number" ? { updatedAt: res.updatedAt } : {}),
      }
    },
  })
}

export function useSessionConfigureMutation() {
  return useBackendMutation({
    mutationFn: (input: {
      readonly sessionId: string
      readonly model?: string
      readonly thinkingLevel?: string
    }) => {
      const thinkingLevel = parseThinkingLevel(input.thinkingLevel)
      return callBackend("session.configure", {
        sessionId: input.sessionId,
        ...(input.model ? { model: input.model } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
      })
    },
    onSuccess: (_data, variables) => {
      // Persist the override only once the server accepted the configure, so a refused
      // model/thinking change cannot wedge the thread on a spec the server never took.
      const thinkingLevel = parseThinkingLevel(variables.thinkingLevel)
      if (variables.model || thinkingLevel) {
        setThreadModelOverride(variables.sessionId, {
          ...(variables.model ? { model: variables.model } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
        })
      }
      invalidateQueries(queryKeys.settings)
    },
  })
}

export function useStoredFilesQuery(enabled = true) {
  return useBackendQuery({
    queryKey: queryKeys.files,
    enabled,
    persist: true,
    queryFn: async (): Promise<readonly WorkspaceFile[]> => {
      const res = await callBackend("file.list", {})
      if (!Array.isArray(res)) return []
      return (res as ServerFile[])
        .filter((f) => Predicate.isObject(f) && typeof f.id === "string" && typeof f.name === "string")
        .map(toWorkspaceFile)
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    },
  })
}

export interface WorkspaceTreeData {
  readonly files: readonly WorkspacePathEntry[]
  readonly folders: readonly WorkspaceFolderEntry[]
}

export function useWorkspaceTreeDataQuery(enabled = true) {
  return useBackendQuery({
    queryKey: queryKeys.workspaceFiles,
    enabled,
    persist: true,
    queryFn: async (): Promise<WorkspaceTreeData> => {
      const res = await callBackend("workspace.list", {})
      const files: WorkspacePathEntry[] =
        res && Array.isArray(res.files)
          ? res.files
              .filter((entry) => Predicate.isObject(entry) && typeof entry.path === "string")
              .map((entry) => ({
                path: entry.path,
                size: typeof entry.size === "number" ? entry.size : 0,
                updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0,
              }))
          : []
      const folders: WorkspaceFolderEntry[] =
        res && Array.isArray(res.folders)
          ? res.folders
              .filter((entry) => Predicate.isObject(entry) && typeof entry.path === "string")
              .map((entry) => ({
                path: entry.path,
                createdAt: typeof entry.createdAt === "number" ? entry.createdAt : 0,
              }))
          : []
      syncWorkspaceTreeMetadata(files)
      return { files, folders }
    },
  })
}

export function useSkillsQuery(enabled = true) {
  return useBackendQuery({
    queryKey: queryKeys.skills,
    enabled,
    queryFn: async (): Promise<readonly SkillInfo[]> => {
      const res = await callBackend("skill.list", {})
      const skills = Array.isArray(res)
        ? res
            .filter((s): s is { name: string; description?: string } => Predicate.isObject(s) && typeof s.name === "string")
            .map((s) => ({ name: s.name, description: typeof s.description === "string" ? s.description : "" }))
        : []
      setSkillListCache(skills)
      return skills
    },
  })
}

export function useSessionSearchQuery(query: string, enabled: boolean) {
  const needle = query.trim().toLowerCase()
  return useBackendQuery({
    queryKey: queryKeys.threadSearch(needle),
    enabled: enabled && needle.length > 0,
    keepPrevious: true,
    queryFn: async (): Promise<readonly ThreadRow[]> => {
      const res = await callBackend("session.search", { query: needle, limit: 20 })
      return res.threads
    },
  })
}

export function useCatalogExploreQuery(params?: CatalogExploreParams, enabled = true) {
  return useBackendQuery({
    queryKey: queryKeys.catalog(params),
    enabled,
    keepPrevious: true,
    persist: true,
    queryFn: async (): Promise<CatalogExploreResponse> => {
      const res = await callDynamicRpc<CatalogExploreResponse>("catalog.explore", {
        ...(params?.query ? { query: params.query } : {}),
        ...(params?.kind ? { kind: params.kind } : {}),
        ...(params?.category ? { category: params.category } : {}),
        ...(params?.forceRefresh ? { forceRefresh: params.forceRefresh } : {}),
      })
      if (!Predicate.isObject(res)) {
        return { items: [], categories: [], sources: [], managedHubs: [], fetchedAt: 0 }
      }
      return {
        items: Array.isArray(res.items) ? (res.items as readonly CatalogItem[]) : [],
        categories: Array.isArray(res.categories) ? (res.categories as readonly string[]) : [],
        sources: Array.isArray(res.sources) ? (res.sources as readonly CatalogSourceRecord[]) : [],
        managedHubs: Array.isArray(res.managedHubs)
          ? (res.managedHubs as readonly ManagedHubSpec[])
          : [],
        fetchedAt: typeof res.fetchedAt === "number" ? res.fetchedAt : 0,
      }
    },
  })
}

export function useCatalogSourcesQuery() {
  return useBackendQuery({
    queryKey: queryKeys.catalogSources,
    queryFn: async (): Promise<readonly CatalogSourceRecord[]> => {
      const res = await callDynamicRpc<readonly CatalogSourceRecord[]>("catalog.sources.list", {})
      return Array.isArray(res) ? res : []
    },
  })
}

export function usePluginsQuery(enabled = true) {
  return useBackendQuery({
    queryKey: queryKeys.plugins,
    enabled,
    queryFn: async (): Promise<readonly PluginRecord[]> => {
      const res = await callDynamicRpc<readonly PluginRecord[]>("plugin.list", {})
      return Array.isArray(res) ? res : []
    },
  })
}

export function useMcpServersQuery(enabled = true) {
  return useBackendQuery({
    queryKey: queryKeys.mcp,
    enabled,
    queryFn: async (): Promise<readonly McpServerView[]> => {
      const res = await callBackend("mcp.list", {})
      return Array.isArray(res) ? (res as readonly McpServerView[]) : []
    },
  })
}

export interface CatalogToolItem {
  readonly name: string
  readonly slug?: string
  readonly description?: string
  readonly readOnly?: boolean
}

export function useCatalogToolsQuery(itemId: string, enabled = true) {
  return useBackendQuery({
    queryKey: ["catalog", "tools", itemId] as const,
    queryFn: async (): Promise<readonly CatalogToolItem[]> => {
      if (!itemId) return []
      const res = (await callBackend("catalog.tools", { itemId })) as {
        readonly tools?: readonly CatalogToolItem[]
      }
      return Array.isArray(res?.tools) ? res.tools : []
    },
    enabled: Boolean(itemId) && enabled,
  })
}

export function useCatalogInspectPluginQuery(
  slug: string,
  repoUrl: string | null | undefined,
  enabled: boolean,
) {
  const trimmedRepoUrl = repoUrl?.trim() ?? ""
  return useBackendQuery({
    queryKey: ["catalog", "inspectPlugin", slug, trimmedRepoUrl] as const,
    queryFn: async (): Promise<InspectedPluginRecord | null> => {
      if (!slug || !trimmedRepoUrl) return null
      return await callDynamicRpc<InspectedPluginRecord>("catalog.inspectPlugin", {
        slug,
        repoUrl: trimmedRepoUrl,
      })
    },
    enabled: enabled && Boolean(slug) && Boolean(trimmedRepoUrl),
  })
}

export function useMcpToolsQuery(serverName: string, enabled = true) {
  return useBackendQuery({
    queryKey: queryKeys.mcpTools(serverName),
    enabled: enabled && serverName.trim().length > 0,
    queryFn: async (): Promise<readonly McpToolInfo[]> => {
      const res = await callBackend("mcp.tools", { serverName })
      if (Predicate.isObject(res) && Array.isArray(res.tools)) {
        return res.tools as readonly McpToolInfo[]
      }
      return Array.isArray(res) ? (res as readonly McpToolInfo[]) : []
    },
  })
}

export function useSkillsDetailQuery() {
  return useBackendQuery({
    queryKey: queryKeys.skillsDetail,
    queryFn: async (): Promise<readonly SkillDetailRecord[]> => {
      const res = await callBackend("skill.list", {})
      if (!Array.isArray(res)) return []
      return (res as readonly unknown[])
        .filter((s): s is Record<string, unknown> => Predicate.isObject(s) && typeof s.name === "string")
        .map((s) => ({
          name: s.name as string,
          description: typeof s.description === "string" ? s.description : "",
          source: typeof s.source === "string" ? s.source : "local",
          commitSha: typeof s.commitSha === "string" ? s.commitSha : null,
          bodyMd: typeof s.bodyMd === "string" ? s.bodyMd : "",
          filesJson: typeof s.filesJson === "string" ? s.filesJson : "{}",
          enabled: typeof s.enabled === "boolean" ? s.enabled : true,
          updatedAt: typeof s.updatedAt === "number" ? s.updatedAt : 0,
          channels: Array.isArray(s.channels) ? (s.channels as readonly string[]) : null,
        }))
    },
  })
}

export function useRoutinesQuery() {
  return useBackendQuery({
    queryKey: queryKeys.routines,
    queryFn: async (): Promise<readonly RoutineView[]> => {
      const res = await callBackend("routine.list", {})
      if (!Array.isArray(res)) return []
      return (res as readonly unknown[])
        .filter((r): r is Record<string, unknown> => Predicate.isObject(r) && typeof r.id === "string")
        .map((r) => ({
          ...(r as unknown as RoutineView),
          nextRunAt: typeof r.nextRunAt === "number" ? r.nextRunAt : null,
        }))
    },
  })
}

export function useRoutineRunsQuery(routineId?: string) {
  return useBackendQuery({
    queryKey: queryKeys.routineRuns(routineId),
    queryFn: async (): Promise<readonly RoutineRunRecord[]> => {
      const res = await callBackend("routine.runs", routineId ? { routineId } : {})
      return Array.isArray(res) ? (res as readonly RoutineRunRecord[]) : []
    },
  })
}

export function useCatalogRefreshMutation() {
  return useBackendMutation({
    mutationFn: (input?: { readonly sourceId?: string }) =>
      callDynamicRpc<unknown>("catalog.refresh", input?.sourceId ? { sourceId: input.sourceId } : {}),
    onSuccess: () => {
      invalidateQueries(["catalog"])
    },
  })
}

export function useCatalogSourceAddMutation() {
  return useBackendMutation({
    mutationFn: (input: {
      readonly kind: CatalogSourceKind
      readonly label: string
      readonly url: string
    }) => callDynamicRpc<CatalogSourceRecord>("catalog.sources.add", input),
    onSuccess: () => {
      invalidateQueries(["catalog"])
    },
  })
}

export function useCatalogSourceToggleMutation() {
  return useBackendMutation({
    mutationFn: (input: {
      readonly id: string
      readonly enabled?: boolean
      readonly autoSync?: boolean
    }) =>
      callDynamicRpc<CatalogSourceRecord>("catalog.sources.toggle", {
        id: input.id,
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.autoSync !== undefined ? { autoSync: input.autoSync } : {}),
      }),
    onSuccess: () => {
      invalidateQueries(["catalog"])
    },
  })
}

export function useCatalogSourceRemoveMutation() {
  return useBackendMutation({
    mutationFn: (input: { readonly id: string; readonly uninstallPlugins?: boolean }) =>
      callDynamicRpc<{ readonly deleted: boolean }>("catalog.sources.remove", {
        id: input.id,
        ...(input.uninstallPlugins !== undefined
          ? { uninstallPlugins: input.uninstallPlugins }
          : {}),
      }),
    onSuccess: () => {
      invalidateQueries(["catalog"])
      invalidateQueries(queryKeys.plugins)
      invalidateQueries(queryKeys.skills)
    },
  })
}

export function usePluginInstallMutation() {
  return useBackendMutation({
    mutationFn: (input: {
      readonly slug: string
      readonly repoUrl: string
      readonly sourceId?: string
    }) =>
      callDynamicRpc<PluginRecord>("plugin.install", {
        slug: input.slug,
        repoUrl: input.repoUrl,
        ...(input.sourceId ? { sourceId: input.sourceId } : {}),
      }),
    onSuccess: () => {
      invalidateQueries(queryKeys.plugins)
      invalidateQueries(queryKeys.skills)
      invalidateQueries(["catalog"])
    },
  })
}

export function usePluginToggleMutation() {
  return useBackendMutation({
    mutationFn: (input: { readonly slug: string; readonly enabled: boolean }) =>
      callDynamicRpc<PluginRecord>("plugin.toggle", input),
    onSuccess: () => {
      invalidateQueries(queryKeys.plugins)
      invalidateQueries(queryKeys.skills)
      invalidateQueries(["catalog"])
    },
  })
}

export function usePluginUninstallMutation() {
  return useBackendMutation({
    mutationFn: (input: { readonly slug: string }) =>
      callDynamicRpc<{ readonly deleted: boolean }>("plugin.uninstall", input),
    onSuccess: () => {
      invalidateQueries(queryKeys.plugins)
      invalidateQueries(queryKeys.skills)
      invalidateQueries(["catalog"])
    },
  })
}

export function usePluginRefreshMutation() {
  return useBackendMutation({
    mutationFn: (input: { readonly slug: string }) =>
      callDynamicRpc<PluginRecord>("plugin.refresh", input),
    onSuccess: () => {
      invalidateQueries(queryKeys.plugins)
      invalidateQueries(queryKeys.skills)
      invalidateQueries(["catalog"])
    },
  })
}

export interface PluginReadFileResult {
  readonly path: string
  readonly content: string
}

export function readCatalogRepoFile(
  repoUrl: string,
  path: string,
): Promise<PluginReadFileResult> {
  return callDynamicRpc<PluginReadFileResult>("catalog.readRepoFile", {
    repoUrl,
    path,
  })
}

export interface PluginUploadResult {
  readonly kind: "plugin" | "skill"
  readonly slug: string
  readonly name: string
}

export function usePluginUploadMutation() {
  return useBackendMutation({
    mutationFn: (input: {
      readonly filename: string
      readonly contentBase64: string
    }): Promise<PluginUploadResult> => callBackend("plugin.upload", input),
    onSuccess: () => {
      invalidateQueries(queryKeys.plugins)
      invalidateQueries(queryKeys.skills)
      invalidateQueries(["catalog"])
    },
  })
}

export function useMcpConnectOAuthMutation() {
  return useBackendMutation({
    mutationFn: async (input: {
      readonly name: string
      readonly url: string
      readonly callbackHost?: string
    }): Promise<{
      readonly id: string
      readonly state: string
      readonly authUrl?: string
      readonly clientId?: string
    }> => {
      const callbackHost =
        input.callbackHost ?? (typeof window !== "undefined" ? window.location.origin : "")
      const res = await callBackend("mcp.connectOAuth", {
        name: input.name,
        url: input.url,
        callbackHost,
      })
      return res as {
        readonly id: string
        readonly state: string
        readonly authUrl?: string
        readonly clientId?: string
      }
    },
    onSuccess: () => {
      invalidateQueries(queryKeys.mcp)
      invalidateQueries(["catalog"])
    },
  })
}

export interface ComposioConnectedAccount {
  readonly id: string
  readonly label?: string
  readonly status?: string
}

export interface ComposioToolkitResult {
  readonly hubConnected: boolean
  readonly connected: boolean
  readonly status: string
  readonly redirectUrl?: string
  readonly accountId?: string
  readonly accounts?: readonly ComposioConnectedAccount[]
  readonly manageUrl?: string
  readonly message?: string
}

export function useComposioToolkitMutation() {
  return useBackendMutation({
    mutationFn: async (input: {
      readonly slug: string
      readonly action?: "status" | "connect" | "reconnect" | "disconnect"
    }, signal?: AbortSignal): Promise<ComposioToolkitResult> => {
      const res = await callBackend(
        "mcp.composioToolkit",
        { slug: input.slug, action: input.action ?? "connect" },
        { signal },
      )
      return res as ComposioToolkitResult
    },
    onSuccess: () => {
      invalidateQueries(["catalog"])
    },
  })
}

export function useMcpUpsertMutation() {
  return useBackendMutation({
    mutationFn: async (input: {
      readonly name: string
      readonly url: string
      readonly headers?: Record<string, string>
      readonly authMode?: "headers" | "oauth" | "sse"
      readonly allowTools?: readonly string[] | null
      readonly denyTools?: readonly string[] | null
      readonly verify?: boolean
    }): Promise<McpServerView> => {
      const res = await callBackend("mcp.upsert", input)
      return res as McpServerView
    },
    onSuccess: () => {
      invalidateQueries(queryKeys.mcp)
      invalidateQueries(["catalog"])
    },
  })
}

export function useMcpEnableMutation() {
  return useBackendMutation({
    mutationFn: async (input: {
      readonly idOrName: string
      readonly enabled: boolean
    }): Promise<McpServerView> => {
      const res = await callBackend("mcp.enable", input)
      return res as McpServerView
    },
    onSuccess: () => {
      invalidateQueries(queryKeys.mcp)
      invalidateQueries(["catalog"])
    },
  })
}

export function useMcpDeleteMutation() {
  return useBackendMutation({
    mutationFn: (input: { readonly idOrName: string }) => callBackend("mcp.delete", input),
    onSuccess: () => {
      invalidateQueries(queryKeys.mcp)
      invalidateQueries(["catalog"])
    },
  })
}

export function useMcpReconnectMutation() {
  return useBackendMutation({
    mutationFn: async (input: {
      readonly idOrName: string
      readonly callbackHost?: string
    }): Promise<McpServerView> => {
      const callbackHost =
        input.callbackHost ?? (typeof window !== "undefined" ? window.location.origin : undefined)
      const res = await callBackend("mcp.reconnect", {
        idOrName: input.idOrName,
        ...(callbackHost ? { callbackHost } : {}),
      })
      return res as McpServerView
    },
    onSuccess: () => {
      invalidateQueries(queryKeys.mcp)
      invalidateQueries(["catalog"])
    },
  })
}

export function useVaultSetMutation() {
  return useBackendMutation({
    mutationFn: (input: {
      readonly name: string
      readonly value: string
      readonly description?: string
      readonly scopes?: string
      readonly origin?: string
    }) => callBackend("vault.set", input),
  })
}

export function useSkillImportMutation() {
  return useBackendMutation({
    mutationFn: (input: { readonly source: string }) => callBackend("skill.import", input),
    onSuccess: () => {
      invalidateQueries(queryKeys.skills)
      invalidateQueries(["catalog"])
    },
  })
}

export function useSkillDeleteMutation() {
  return useBackendMutation({
    mutationFn: (input: { readonly name: string }) => callBackend("skill.delete", input),
    onSuccess: () => {
      invalidateQueries(queryKeys.skills)
      invalidateQueries(["catalog"])
    },
  })
}

export function useRoutineUpsertMutation() {
  return useBackendMutation({
    mutationFn: async (input: { readonly routine: RoutineUpsertInput }): Promise<RoutineView> => {
      const res = await callBackend("routine.upsert", input)
      return res as RoutineView
    },
    onSuccess: () => {
      invalidateQueries(queryKeys.routines)
    },
  })
}

export function useRoutineDeleteMutation() {
  return useBackendMutation({
    mutationFn: (input: { readonly routineId: string }) => callBackend("routine.delete", input),
    onSuccess: () => {
      invalidateQueries(queryKeys.routines)
    },
  })
}

export function useRoutineRunNowMutation() {
  return useBackendMutation({
    mutationFn: (input: { readonly routineId: string }) =>
      callDynamicRpc<{ readonly started: boolean; readonly routineId: string }>(
        "routine.runNow",
        input,
      ),
    onSuccess: () => {
      invalidateQueries(queryKeys.routines)
    },
  })
}

export function useRoutineStopRunMutation() {
  return useBackendMutation({
    mutationFn: (input: { readonly routineId: string; readonly runId?: string }) =>
      callDynamicRpc<{ readonly stopped: boolean }>("routine.stopRun", {
        routineId: input.routineId,
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
      }),
    onSuccess: (_data, input) => {
      invalidateQueries(["routines"])
      invalidateQueries(["routine-runs", input.routineId])
      invalidateQueries(queryKeys.routines)
      invalidateQueries(queryKeys.routineRuns(input.routineId))
      invalidateQueries(queryKeys.routineRuns())
    },
  })
}

export interface PiProviderModelView {
  readonly id: string
  readonly spec: string
  readonly name: string
  readonly reasoning: boolean
  readonly contextWindow: number
  readonly input: readonly string[]
}

export interface PiProviderView {
  readonly id: string
  readonly name: string
  readonly baseUrl: string | null
  readonly supportsApiKey: boolean
  readonly supportsOAuth: boolean
  readonly configured: boolean
  readonly authType: "api_key" | "oauth" | null
  readonly authSource: string | null
  readonly modelCount: number
  readonly models: readonly PiProviderModelView[]
}

export interface ProviderOAuthFlowSnapshot {
  readonly flowId: string
  readonly providerId: string
  readonly status: "starting" | "awaiting_auth" | "awaiting_input" | "completed" | "failed"
  readonly authUrl: string | null
  readonly instructions: string | null
  readonly deviceCode: {
    readonly userCode: string
    readonly verificationUri: string
    readonly expiresInSeconds?: number
  } | null
  readonly prompt: {
    readonly type: "text" | "secret" | "select" | "manual_code"
    readonly message: string
    readonly placeholder?: string
    readonly options?: ReadonlyArray<{ readonly id: string; readonly label: string; readonly description?: string }>
  } | null
  readonly progress: string | null
  readonly error: string | null
}

const providersQueryKey = ["providers"] as const

export function useProvidersQuery(enabled = true) {
  return useBackendQuery({
    queryKey: providersQueryKey,
    queryFn: async () => (await callBackend("providers.list", {})) as readonly PiProviderView[],
    enabled,
    persist: true,
  })
}

export function useProviderSetApiKeyMutation() {
  return useBackendMutation({
    mutationFn: async (input: { readonly providerId: string; readonly apiKey: string }) =>
      (await callBackend("providers.setApiKey", input)) as {
        readonly providerId: string
        readonly modelCount: number
      },
    onSuccess: () => {
      invalidateQueries(providersQueryKey)
      invalidateQueries(["models"])
    },
  })
}

export function useProviderOAuthStartMutation() {
  return useBackendMutation({
    mutationFn: async (providerId: string) =>
      (await callBackend("providers.oauthStart", { providerId })) as ProviderOAuthFlowSnapshot,
  })
}

export function useProviderOAuthSubmitMutation() {
  return useBackendMutation({
    mutationFn: async (input: { readonly flowId: string; readonly value: string }) =>
      (await callBackend("providers.oauthSubmit", input)) as ProviderOAuthFlowSnapshot,
    onSuccess: (res) => {
      if (res.status === "completed") {
        invalidateQueries(providersQueryKey)
        invalidateQueries(["models"])
      }
    },
  })
}

export function useProviderOAuthStatusMutation() {
  return useBackendMutation({
    mutationFn: async (flowId: string) =>
      (await callBackend("providers.oauthStatus", { flowId })) as ProviderOAuthFlowSnapshot,
    onSuccess: (res) => {
      if (res.status === "completed") {
        invalidateQueries(providersQueryKey)
        invalidateQueries(["models"])
      }
    },
  })
}

export function useProviderDisconnectMutation() {
  return useBackendMutation({
    mutationFn: async (providerId: string) =>
      (await callBackend("providers.disconnect", { providerId })) as {
        readonly providerId: string
        readonly disconnected: true
      },
    onSuccess: () => {
      invalidateQueries(providersQueryKey)
      invalidateQueries(["models"])
    },
  })
}

export function useSettingsUpdateMutation() {
  return useBackendMutation({
    mutationFn: (patch: {
      readonly maxSubagents?: number
      readonly model?: string | null
      readonly backgroundModel?: string | null
      readonly timezone?: string
      readonly proactiveHeartbeat?: boolean
      readonly quietHoursStart?: string | null
      readonly quietHoursEnd?: string | null
      readonly morningBriefTime?: string | null
      readonly memoryPaused?: boolean
    }) => callBackend("settings.update", { patch }),
    onSuccess: () => {
      invalidateQueries(queryKeys.settings)
      invalidateQueries(queryKeys.models)
    },
    onError: (err) => {
      pushAppToast({
        type: "error",
        title: "Couldn’t update settings",
        description: err instanceof Error ? err.message : String(err),
      })
    },
  })
}
